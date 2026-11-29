// In-browser format converter driven by `npm run convert` (headless Chromium).
// Loads a source model with the same loaders as the viewer, writes GLB / OBJ+MTL / FBX with textures,
// uploads each file to the local converter endpoint, then re-loads every output to verify it.
import * as THREE from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { loadModel } from './viewer.ts';
import { writeFbx, type FbxMaterial, type FbxMesh, type FbxTexture } from '../shared/fbx-writer.ts';

interface Job {
  modelUrl: string;
  format: string;
  base: string;
  targets: string[];
  uploadUrl: string; // POST <uploadUrl><format>/<file>
}
interface Stats { meshes: number; tris: number; textures: number }
interface Output { ok: boolean; files?: string[]; stats?: Stats; error?: string }

type TexMap = THREE.Texture & { image: CanvasImageSource & { width: number; height: number } };

function stats(root: THREE.Object3D): Stats {
  let meshes = 0;
  let tris = 0;
  const tex = new Set<THREE.Texture>();
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh || !m.geometry?.attributes?.position) return;
    meshes++;
    const g = m.geometry;
    tris += Math.floor((g.index ? g.index.count : g.attributes.position.count) / 3);
    for (const mat of Array.isArray(m.material) ? m.material : [m.material]) {
      for (const k of ['map', 'normalMap', 'emissiveMap'] as const) {
        const t = (mat as THREE.MeshStandardMaterial)[k];
        if (t) tex.add(t);
      }
    }
  });
  return { meshes, tris, textures: tex.size };
}

async function upload(job: Job, fmt: string, name: string, data: Blob | Uint8Array): Promise<void> {
  const body = data instanceof Blob ? data : new Blob([data as BlobPart]);
  const r = await fetch(`${job.uploadUrl}${fmt}/${encodeURIComponent(name)}`, { method: 'POST', body });
  if (!r.ok) throw new Error(`upload ${name} failed: HTTP ${r.status}`);
}

/** Encode a texture image to PNG (or JPEG when the source was JPEG and opaque). */
async function encodeImage(t: TexMap, preferJpeg: boolean): Promise<{ bytes: Uint8Array; ext: string } | null> {
  const img = t.image;
  if (!img || !img.width || !img.height) return null;
  const c = new OffscreenCanvas(img.width, img.height);
  const ctx = c.getContext('2d')!;
  ctx.drawImage(img, 0, 0);
  const type = preferJpeg ? 'image/jpeg' : 'image/png';
  const blob = await c.convertToBlob({ type, quality: 0.92 });
  return { bytes: new Uint8Array(await blob.arrayBuffer()), ext: preferJpeg ? '.jpg' : '.png' };
}

function cleanName(s: string, fallback: string): string {
  return (s || fallback).replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || fallback;
}

interface Collected {
  meshes: { name: string; pos: Float32Array; nor: Float32Array; uv: Float32Array | null; idx: Uint32Array; triMat: Int32Array; mats: THREE.Material[] }[];
  materials: THREE.Material[];
}

function collect(root: THREE.Object3D, glTFConvention: boolean): Collected {
  root.updateMatrixWorld(true);
  const out: Collected = { meshes: [], materials: [] };
  const normalMatrix = new THREE.Matrix3();
  const v = new THREE.Vector3();
  let k = 0;
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh || !m.geometry?.attributes?.position) return;
    let g = m.geometry as THREE.BufferGeometry;
    if (!g.attributes.normal) {
      g = g.clone();
      g.computeVertexNormals();
    }
    const p = g.attributes.position;
    const nAttr = g.attributes.normal;
    const uvAttr = g.attributes.uv;
    const count = p.count;
    const pos = new Float32Array(count * 3);
    const nor = new Float32Array(count * 3);
    normalMatrix.getNormalMatrix(m.matrixWorld);
    for (let i = 0; i < count; i++) {
      v.fromBufferAttribute(p, i).applyMatrix4(m.matrixWorld);
      pos.set([v.x, v.y, v.z], i * 3);
      v.fromBufferAttribute(nAttr, i).applyMatrix3(normalMatrix).normalize();
      nor.set([v.x, v.y, v.z], i * 3);
    }
    let uv: Float32Array | null = null;
    if (uvAttr) {
      uv = new Float32Array(count * 2);
      for (let i = 0; i < count; i++) {
        uv[i * 2] = uvAttr.getX(i);
        uv[i * 2 + 1] = glTFConvention ? 1 - uvAttr.getY(i) : uvAttr.getY(i);
      }
    }
    const idx = g.index ? Uint32Array.from(g.index.array as ArrayLike<number>) : Uint32Array.from({ length: count }, (_, i) => i);
    const mats = Array.isArray(m.material) ? m.material : [m.material];
    const triMat = new Int32Array(idx.length / 3);
    if (Array.isArray(m.material) && g.groups.length) {
      for (const grp of g.groups) for (let t = grp.start / 3; t < (grp.start + grp.count) / 3 && t < triMat.length; t++) triMat[t] = grp.materialIndex ?? 0;
    }
    for (const mat of mats) if (!out.materials.includes(mat)) out.materials.push(mat);
    out.meshes.push({ name: cleanName(m.name, `mesh_${++k}`), pos, nor, uv, idx, triMat, mats });
  });
  return out;
}

async function materialTextures(materials: THREE.Material[]): Promise<Map<THREE.Texture, FbxTexture>> {
  const out = new Map<THREE.Texture, FbxTexture>();
  const used = new Set<string>();
  for (const mat of materials) {
    for (const k of ['map', 'normalMap', 'emissiveMap'] as const) {
      const t = (mat as THREE.MeshStandardMaterial)[k] as TexMap | null;
      if (!t || out.has(t)) continue;
      const opaque = !(mat.transparent || mat.alphaTest > 0);
      const jpeg = k === 'map' && opaque && /jpe?g/i.test(String(t.userData?.mimeType ?? t.name ?? ''));
      const e = await encodeImage(t, jpeg);
      if (!e) continue;
      let name = cleanName(`${mat.name || 'material'}_${k}`, 'texture');
      while (used.has(name)) name += '_';
      used.add(name);
      out.set(t, { file: name + e.ext, bytes: e.bytes });
    }
  }
  return out;
}

function matName(m: THREE.Material, i: number, used: Set<string>): string {
  let n = cleanName(m.name, `material_${i + 1}`);
  while (used.has(n)) n += '_';
  used.add(n);
  return n;
}

async function exportObj(job: Job, data: Collected, textures: Map<THREE.Texture, FbxTexture>): Promise<string[]> {
  const used = new Set<string>();
  const names = data.materials.map((m, i) => matName(m, i, used));
  const files: string[] = [];
  // MTL
  const mtl: string[] = ['# MyAssets export'];
  data.materials.forEach((m, i) => {
    const sm = m as THREE.MeshStandardMaterial;
    const c = sm.color ?? new THREE.Color(1, 1, 1);
    const e = sm.emissive ?? new THREE.Color(0, 0, 0);
    mtl.push('', `newmtl ${names[i]}`, `Kd ${c.r.toFixed(4)} ${c.g.toFixed(4)} ${c.b.toFixed(4)}`, 'Ks 0.0 0.0 0.0', `Ke ${e.r.toFixed(4)} ${e.g.toFixed(4)} ${e.b.toFixed(4)}`, `d ${(m.opacity ?? 1).toFixed(4)}`, 'illum 2');
    const map = sm.map ? textures.get(sm.map) : undefined;
    if (map) {
      mtl.push(`map_Kd ${map.file}`);
      if (m.transparent || m.alphaTest > 0) mtl.push(`map_d ${map.file}`);
    }
    const nm = sm.normalMap ? textures.get(sm.normalMap) : undefined;
    if (nm) mtl.push(`norm ${nm.file}`, `map_Bump -bm 1.0 ${nm.file}`);
    const em = sm.emissiveMap ? textures.get(sm.emissiveMap) : undefined;
    if (em) mtl.push(`map_Ke ${em.file}`);
  });
  // OBJ, streamed into blob parts.
  const parts: string[] = [];
  let chunk: string[] = [];
  const push = (s: string) => {
    chunk.push(s);
    if (chunk.length >= 20000) {
      parts.push(chunk.join('\n') + '\n');
      chunk = [];
    }
  };
  push('# MyAssets export');
  push(`mtllib ${job.base}.mtl`);
  let vOff = 1;
  for (const mesh of data.meshes) {
    push(`o ${mesh.name}`);
    const n = mesh.pos.length / 3;
    for (let i = 0; i < n; i++) push(`v ${mesh.pos[i * 3].toFixed(6)} ${mesh.pos[i * 3 + 1].toFixed(6)} ${mesh.pos[i * 3 + 2].toFixed(6)}`);
    if (mesh.uv) for (let i = 0; i < n; i++) push(`vt ${mesh.uv[i * 2].toFixed(6)} ${mesh.uv[i * 2 + 1].toFixed(6)}`);
    for (let i = 0; i < n; i++) push(`vn ${mesh.nor[i * 3].toFixed(5)} ${mesh.nor[i * 3 + 1].toFixed(5)} ${mesh.nor[i * 3 + 2].toFixed(5)}`);
    let current = -1;
    for (let t = 0; t < mesh.idx.length / 3; t++) {
      const mi = data.materials.indexOf(mesh.mats[mesh.triMat[t]] ?? mesh.mats[0]);
      if (mi !== current) {
        push(`usemtl ${names[mi]}`);
        current = mi;
      }
      const f = [0, 1, 2].map((c) => {
        const ix = mesh.idx[t * 3 + c] + vOff;
        return mesh.uv ? `${ix}/${ix}/${ix}` : `${ix}//${ix}`;
      });
      push(`f ${f.join(' ')}`);
    }
    vOff += n;
  }
  parts.push(chunk.join('\n') + '\n');
  await upload(job, 'obj', `${job.base}.obj`, new Blob(parts));
  await upload(job, 'obj', `${job.base}.mtl`, new Blob([mtl.join('\n') + '\n']));
  files.push(`${job.base}.obj`, `${job.base}.mtl`);
  for (const t of new Set(textures.values())) {
    await upload(job, 'obj', t.file, t.bytes);
    files.push(t.file);
  }
  return files;
}

async function exportFbx(job: Job, data: Collected, textures: Map<THREE.Texture, FbxTexture>): Promise<string[]> {
  const used = new Set<string>();
  const materials: FbxMaterial[] = data.materials.map((m, i) => {
    const sm = m as THREE.MeshStandardMaterial;
    const c = sm.color ?? new THREE.Color(1, 1, 1);
    const e = sm.emissive ?? new THREE.Color(0, 0, 0);
    return {
      name: matName(m, i, used),
      color: [c.r, c.g, c.b],
      emissive: [e.r, e.g, e.b],
      opacity: m.opacity ?? 1,
      diffuseMap: sm.map ? textures.get(sm.map) : undefined,
      normalMap: sm.normalMap ? textures.get(sm.normalMap) : undefined,
      emissiveMap: sm.emissiveMap ? textures.get(sm.emissiveMap) : undefined,
    };
  });
  const meshes: FbxMesh[] = data.meshes.map((mesh) => {
    const local = mesh.mats.map((mm) => data.materials.indexOf(mm));
    return { name: mesh.name, positions: mesh.pos, normals: mesh.nor, uvs: mesh.uv ?? undefined, indices: mesh.idx, triangleMaterial: mesh.triMat, materials: local };
  });
  const bytes = writeFbx(meshes, materials);
  await upload(job, 'fbx', `${job.base}.fbx`, bytes);
  return [`${job.base}.fbx`];
}

async function exportGlb(job: Job, root: THREE.Object3D): Promise<string[]> {
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    for (const mat of Array.isArray(m.material) ? m.material : [m.material]) {
      for (const k of ['map', 'normalMap', 'emissiveMap', 'roughnessMap', 'metalnessMap', 'aoMap'] as const) {
        const t = (mat as THREE.MeshStandardMaterial)[k];
        if (t && t.userData?.mimeType === 'image/webp') t.userData.mimeType = 'image/png';
      }
    }
  });
  const buf = (await new GLTFExporter().parseAsync(root, { binary: true, maxTextureSize: 8192 })) as ArrayBuffer;
  await upload(job, 'glb', `${job.base}.glb`, new Uint8Array(buf));
  return [`${job.base}.glb`];
}

async function fetchBuf(url: string): Promise<ArrayBuffer> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return r.arrayBuffer();
}

/** Re-load an uploaded output (served back by the converter endpoint) and measure it. */
async function verify(job: Job, fmt: string, files: string[]): Promise<Stats> {
  const base = `${job.uploadUrl}${fmt}/`;
  if (fmt === 'glb') {
    const loader = new GLTFLoader();
    const draco = new DRACOLoader();
    draco.setDecoderPath('/draco/');
    loader.setDRACOLoader(draco);
    const g = await loader.parseAsync(await fetchBuf(base + encodeURIComponent(files[0])), '');
    return stats(g.scene);
  }
  if (fmt === 'fbx') return stats(new FBXLoader().parse(await fetchBuf(base + encodeURIComponent(files[0])), ''));
  const text = new TextDecoder().decode(await fetchBuf(base + encodeURIComponent(files[0])));
  const obj = new OBJLoader().parse(text);
  // Every map the MTL references must exist and decode.
  const mtl = new TextDecoder().decode(await fetchBuf(base + encodeURIComponent(files[1])));
  const maps = new Set([...mtl.matchAll(/^(?:map_Kd|norm|map_Ke|map_d)\s+(.+)$/gm)].map((m) => m[1].trim()));
  for (const m of maps) await createImageBitmap(new Blob([await fetchBuf(base + encodeURIComponent(m))]));
  const s = stats(obj);
  return { ...s, textures: maps.size };
}

declare global {
  interface Window {
    formroomConvert: (job: Job) => Promise<{ source?: Stats; outputs: Record<string, Output>; error?: string }>;
  }
}

window.formroomConvert = async (job) => {
  const outputs: Record<string, Output> = {};
  let root: THREE.Object3D;
  try {
    root = await loadModel(job.modelUrl, job.format, () => {});
  } catch (e) {
    return { outputs, error: `could not load source: ${(e as Error).message}` };
  }
  // Maps whose image never loaded (e.g. the source references a file that does not exist) carry no data:
  // drop them so exporters don't fail, and so they are not counted as source textures.
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    for (const mat of Array.isArray(m.material) ? m.material : [m.material]) {
      const sm = mat as THREE.MeshStandardMaterial & Record<string, unknown>;
      for (const k of ['map', 'normalMap', 'emissiveMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'alphaMap', 'bumpMap', 'specularMap', 'lightMap']) {
        const t = sm[k] as THREE.Texture | null | undefined;
        const img = t?.image as { width?: number } | undefined;
        if (t && (!img || !img.width)) {
          sm[k] = null;
          mat.needsUpdate = true;
        }
      }
    }
  });
  const source = stats(root);
  if (source.tris === 0) return { source, outputs, error: 'source has no triangles' };
  const glTFConvention = job.format === 'glb' || job.format === 'gltf';
  const data = collect(root, glTFConvention);
  const textures = await materialTextures(data.materials);
  for (const fmt of job.targets) {
    try {
      const files = fmt === 'glb' ? await exportGlb(job, root) : fmt === 'obj' ? await exportObj(job, data, textures) : fmt === 'fbx' ? await exportFbx(job, data, textures) : [];
      if (!files.length) throw new Error(`no exporter for ${fmt}`);
      const s = await verify(job, fmt, files);
      const tol = Math.max(2, Math.round(source.tris * 0.01));
      let error: string | undefined;
      if (Math.abs(s.tris - source.tris) > tol) error = `geometry mismatch: ${s.tris} triangles vs ${source.tris} in source`;
      else if (source.textures > 0 && s.textures === 0) error = `textures lost (${source.textures} in source, 0 after export)`;
      outputs[fmt] = { ok: !error, files, stats: s, error };
    } catch (e) {
      outputs[fmt] = { ok: false, error: (e as Error).message };
    }
  }
  return { source, outputs };
};