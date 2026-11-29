// Deterministic fixture collection for tests. Generates real, valid model files (and some deliberately broken ones).
//   node tests/fixtures/make-fixtures.ts <outDir>
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

// ---------- PNG ----------
function crc32(buf: Buffer): number {
  return zlib.crc32(buf);
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
}
export function makePng(w: number, h: number, pixel: (x: number, y: number) => [number, number, number]): Buffer {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const [r, g, b] = pixel(x, y);
      const o = y * (w * 3 + 1) + 1 + x * 3;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
export const CHECKER = makePng(64, 64, (x, y) => (((x >> 3) + (y >> 3)) % 2 ? [176, 98, 52] : [242, 214, 160]));

// ---------- geometry ----------
interface Mesh {
  pos: number[];
  nor: number[];
  uv: number[];
  idx: number[];
}
function box(sx = 1, sy = 1, sz = 1): Mesh {
  const m: Mesh = { pos: [], nor: [], uv: [], idx: [] };
  const faces: [number[], number[], number[]][] = [
    [[1, 0, 0], [0, 0, -1], [0, 1, 0]],
    [[-1, 0, 0], [0, 0, 1], [0, 1, 0]],
    [[0, 1, 0], [1, 0, 0], [0, 0, -1]],
    [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
    [[0, 0, 1], [1, 0, 0], [0, 1, 0]],
    [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
  ];
  for (const [n, u, v] of faces) {
    const base = m.pos.length / 3;
    for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      m.pos.push(((n[0] + a * u[0] + b * v[0]) * sx) / 2, ((n[1] + a * u[1] + b * v[1]) * sy) / 2, ((n[2] + a * u[2] + b * v[2]) * sz) / 2);
      m.nor.push(...n);
      m.uv.push((a + 1) / 2, 1 - (b + 1) / 2);
    }
    m.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return m;
}
function grid(n: number, size: number): Mesh {
  const m: Mesh = { pos: [], nor: [], uv: [], idx: [] };
  for (let j = 0; j <= n; j++)
    for (let i = 0; i <= n; i++) {
      const x = (i / n - 0.5) * size;
      const z = (j / n - 0.5) * size;
      const y = Math.sin(i * 0.15) * Math.cos(j * 0.11) * size * 0.05;
      m.pos.push(x, y, z);
      m.nor.push(0, 1, 0);
      m.uv.push(i / n, j / n);
    }
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      const a = j * (n + 1) + i;
      m.idx.push(a, a + n + 1, a + 1, a + 1, a + n + 1, a + n + 2);
    }
  return m;
}

function align4(b: Buffer, pad = 0): Buffer {
  const r = b.length % 4;
  return r ? Buffer.concat([b, Buffer.alloc(4 - r, pad)]) : b;
}

interface BuildOpts {
  mesh: Mesh;
  name: string;
  texture?: Buffer;
  external?: { bin: string; image?: string };
  requiredExtension?: string;
  color?: [number, number, number];
  /** Structurally valid container whose mesh data cannot be decoded (browser preview fails). */
  brokenMesh?: boolean;
}

/** Returns { json, bin } for a single-mesh glTF scene. */
function buildGltf(o: BuildOpts): { json: Record<string, unknown>; bin: Buffer } {
  const f32 = (a: number[]) => Buffer.from(new Float32Array(a).buffer);
  const idxBuf = o.mesh.pos.length / 3 > 65535 ? Buffer.from(new Uint32Array(o.mesh.idx).buffer) : Buffer.from(new Uint16Array(o.mesh.idx).buffer);
  const parts = [f32(o.mesh.pos), f32(o.mesh.nor), f32(o.mesh.uv), align4(idxBuf)];
  const views: Record<string, number>[] = [];
  let offset = 0;
  for (const [i, p] of parts.entries()) {
    views.push({ buffer: 0, byteOffset: offset, byteLength: i === 3 ? idxBuf.length : p.length, target: i === 3 ? 34963 : 34962 });
    offset += p.length;
  }
  let bin = Buffer.concat(parts);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < o.mesh.pos.length; i += 3)
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], o.mesh.pos[i + k]);
      max[k] = Math.max(max[k], o.mesh.pos[i + k]);
    }
  const count = o.mesh.pos.length / 3;
  const json: Record<string, unknown> = {
    asset: { version: '2.0', generator: 'Formroom fixtures' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: o.name }],
    meshes: [{ name: o.name, primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material: 0 }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count, type: 'VEC3', min, max },
      { bufferView: 1, componentType: 5126, count, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count, type: 'VEC2' },
      { bufferView: 3, componentType: idxBuf.length / o.mesh.idx.length === 4 ? 5125 : 5123, count: o.mesh.idx.length, type: 'SCALAR' },
    ],
    bufferViews: views,
    materials: [
      o.texture
        ? { name: `${o.name} material`, pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 0.8 } }
        : { name: `${o.name} material`, pbrMetallicRoughness: { baseColorFactor: [...(o.color ?? [0.55, 0.65, 0.4]).map((c) => c), 1], metallicFactor: 0, roughnessFactor: 0.8 } },
    ],
  };
  if (o.texture) {
    json.samplers = [{ magFilter: 9729, minFilter: 9987 }];
    json.textures = [{ sampler: 0, source: 0 }];
    if (o.external?.image) {
      json.images = [{ uri: o.external.image, mimeType: 'image/png', name: 'checker_basecolor' }];
    } else {
      views.push({ buffer: 0, byteOffset: bin.length, byteLength: o.texture.length });
      json.images = [{ bufferView: views.length - 1, mimeType: 'image/png', name: 'checker_basecolor' }];
      bin = Buffer.concat([bin, align4(o.texture)]);
    }
  }
  if (o.brokenMesh) (json.accessors as { bufferView: number }[])[0].bufferView = 42;
  if (o.requiredExtension) {
    json.extensionsUsed = [o.requiredExtension];
    json.extensionsRequired = [o.requiredExtension];
  }
  json.buffers = [{ byteLength: bin.length, ...(o.external ? { uri: o.external.bin } : {}) }];
  return { json, bin };
}

export function makeGlb(o: Omit<BuildOpts, 'external'>): Buffer {
  const { json, bin } = buildGltf(o);
  const jb = align4(Buffer.from(JSON.stringify(json), 'utf8'), 0x20);
  const header = Buffer.alloc(12);
  header.write('glTF', 0, 'latin1');
  header.writeUInt32LE(2, 4);
  const jh = Buffer.alloc(8);
  jh.writeUInt32LE(jb.length, 0);
  jh.write('JSON', 4, 'latin1');
  const bh = Buffer.alloc(8);
  bh.writeUInt32LE(bin.length, 0);
  bh.write('BIN\0', 4, 'latin1');
  const total = 12 + 8 + jb.length + 8 + bin.length;
  header.writeUInt32LE(total, 8);
  return Buffer.concat([header, jh, jb, bh, bin]);
}

function makeStl(m: Mesh): Buffer {
  const tris = m.idx.length / 3;
  const b = Buffer.alloc(84 + tris * 50);
  b.write('Formroom fixture STL', 0, 'latin1');
  b.writeUInt32LE(tris, 80);
  for (let t = 0; t < tris; t++) {
    const o = 84 + t * 50;
    for (let v = 0; v < 3; v++) {
      const i = m.idx[t * 3 + v];
      for (let k = 0; k < 3; k++) b.writeFloatLE(m.pos[i * 3 + k], o + 12 + v * 12 + k * 4);
    }
  }
  return b;
}

function makeObj(m: Mesh, mtl: string): string {
  const lines = [`mtllib ${mtl}`, 'o Pot'];
  for (let i = 0; i < m.pos.length; i += 3) lines.push(`v ${m.pos[i]} ${m.pos[i + 1]} ${m.pos[i + 2]}`);
  for (let i = 0; i < m.uv.length; i += 2) lines.push(`vt ${m.uv[i]} ${m.uv[i + 1]}`);
  lines.push('usemtl clay');
  for (let i = 0; i < m.idx.length; i += 3) lines.push(`f ${m.idx[i] + 1}/${m.idx[i] + 1} ${m.idx[i + 1] + 1}/${m.idx[i + 1] + 1} ${m.idx[i + 2] + 1}/${m.idx[i + 2] + 1}`);
  return lines.join('\n') + '\n';
}

export function writeFixtures(out: string): { modelsRoot: string; imagesRoot: string; configDir: string } {
  const models = path.join(out, 'models');
  const images = path.join(out, 'images');
  const configDir = path.join(out, 'config');
  fs.rmSync(out, { recursive: true, force: true });
  const w = (root: string, rel: string, data: Buffer | string) => {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, data);
  };
  // Valid textured model offered as GLB, glTF (external bin + image in the images root) and STL.
  w(models, 'crate/Demo_Crate.glb', makeGlb({ mesh: box(1, 1, 1), name: 'Demo Crate', texture: CHECKER }));
  const g = buildGltf({ mesh: box(1, 1, 1), name: 'Demo Crate', texture: CHECKER, external: { bin: 'Demo_Crate.bin', image: 'textures/demo_crate_basecolor.png' } });
  w(models, 'crate/Demo_Crate.gltf', JSON.stringify(g.json, null, 2));
  w(models, 'crate/Demo_Crate.bin', g.bin);
  w(images, 'crate/textures/demo_crate_basecolor.png', CHECKER);
  w(models, 'crate/Demo_Crate.stl', makeStl(box(1, 1, 1)));
  // A same-basename texture elsewhere that must NOT be picked up for the crate.
  w(images, 'other/textures/demo_crate_basecolor.png', makePng(8, 8, () => [255, 0, 255]));
  // Related corn models (no texture maps) + the maize plant with alias "corn".
  w(models, 'corn/maize_plant.glb', makeGlb({ mesh: box(0.2, 2, 0.2), name: 'Maize', color: [0.45, 0.7, 0.3] }));
  for (const [i, n] of ['corn_common_rust', 'corn_gray_leaf_spot', 'corn_northern_leaf_blight', 'corn_smut'].entries())
    w(models, `corn/${n}.glb`, makeGlb({ mesh: box(1, 0.05, 0.3 + i * 0.05), name: n, color: [0.6, 0.55 + i * 0.05, 0.25] }));
  // Unrelated models.
  w(models, 'garden/watering_can.glb', makeGlb({ mesh: box(0.8, 0.6, 0.4), name: 'Watering Can', color: [0.3, 0.45, 0.7] }));
  w(models, 'garden/analytics_pot.glb', makeGlb({ mesh: box(0.6, 0.5, 0.6), name: 'Analytics Pot', color: [0.7, 0.4, 0.3] }));
  w(models, 'garden/integrity_pail.glb', makeGlb({ mesh: box(0.5, 0.7, 0.5), name: 'Integrity Pail', color: [0.5, 0.5, 0.55] }));
  w(models, 'garden/large_terrain.glb', makeGlb({ mesh: grid(420, 10), name: 'Large Terrain', color: [0.4, 0.55, 0.35] }));
  // OBJ with MTL and a map.
  w(models, 'garden/clay_pot.obj', makeObj(box(0.5, 0.5, 0.5), 'clay_pot.mtl'));
  w(models, 'garden/clay_pot.mtl', 'newmtl clay\nKd 0.8 0.5 0.3\nmap_Kd clay_pot_diffuse.png\n');
  w(images, 'garden/clay_pot_diffuse.png', CHECKER);
  // Valid container that the browser cannot render (requires an unknown extension).
  w(models, 'garden/unrenderable_sprout.glb', makeGlb({ mesh: box(), name: 'Unrenderable Sprout', brokenMesh: true }));
  // Valid model without recorded rights: preview only, never downloadable.
  w(models, 'private/secret_seedling.glb', makeGlb({ mesh: box(0.3, 0.6, 0.3), name: 'Secret Seedling' }));
  // Things the importer must skip with exact reasons.
  const full = makeGlb({ mesh: box(), name: 'Partial Tree' });
  w(models, 'broken/partial_tree.glb', full.subarray(0, Math.floor(full.length / 2)));
  w(models, 'broken/lfs_bush.glb', 'version https://git-lfs.github.com/spec/v1\noid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393\nsize 12345\n');
  w(models, 'broken/greenhouse.blend', Buffer.from('BLENDER-v300 fixture'));
  w(models, 'broken/hedge.glb.part', full);
  w(models, 'broken/missing_maps.gltf', JSON.stringify({ asset: { version: '2.0' }, buffers: [{ uri: 'nowhere.bin', byteLength: 4 }] }));
  w(models, 'textures_only/lonely_leaf.png', CHECKER);
  w(models, 'Library/cached_copy.glb', makeGlb({ mesh: box(), name: 'Cache' }));

  const cleared = (credits: string) => ({ license: 'CC0-1.0 (fixture, generated by Formroom tests)', credits, redistributable: true });
  const keys = ['crate/Demo_Crate', 'corn/maize_plant', 'corn/corn_common_rust', 'corn/corn_gray_leaf_spot', 'corn/corn_northern_leaf_blight', 'corn/corn_smut', 'garden/watering_can', 'garden/analytics_pot', 'garden/integrity_pail', 'garden/large_terrain', 'garden/clay_pot', 'garden/unrenderable_sprout'];
  const rights = Object.fromEntries(keys.map((k) => [`fixtures:${k}`, cleared('Formroom test fixtures')]));
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'rights.json'), JSON.stringify({ assets: rights }, null, 2));
  fs.writeFileSync(
    path.join(configDir, 'catalog-overrides.json'),
    JSON.stringify({ assets: { 'fixtures:corn/maize_plant': { title: 'Maize plant', description: 'A 3D crop model for virtual plant treatment.', aliases: ['corn'] } } }, null, 2),
  );
  fs.copyFileSync(path.resolve(import.meta.dirname, '../../config/import-rules.json'), path.join(configDir, 'import-rules.json'));
  const formats = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../../config/formats.json'), 'utf8'));
  formats.offered = formats.formats.map((f: { id: string }) => f.id);
  fs.writeFileSync(path.join(configDir, 'formats.json'), JSON.stringify(formats, null, 2));
  fs.writeFileSync(
    path.join(configDir, 'landing.json'),
    JSON.stringify({
      specimens: [
        { slug: 'corn-common-rust', pathogen: 'Puccinia sorghi', host: 'Zea mays' },
        { slug: 'corn-smut', pathogen: 'Ustilago maydis', host: 'Zea mays' },
        { slug: 'corn-gray-leaf-spot', pathogen: 'Cercospora zeae-maydis', host: 'Zea mays' },
        { slug: 'not-in-this-catalog', pathogen: 'Nobody', host: 'Nothing' },
      ],
      crops: ['Corn', 'Tomato'],
    }, null, 2),
  );
  return { modelsRoot: models, imagesRoot: images, configDir };
}

export function fixtureSources(out: string): string {
  return `fixtures|Fixture Garden|${path.join(out, 'models')}|${path.join(out, 'images')}`;
}

if (import.meta.main) {
  const out = path.resolve(process.argv[2] ?? 'tests/.tmp/fixtures');
  writeFixtures(out);
  console.log(`fixtures written to ${out}`);
}