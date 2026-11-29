// Minimal glTF 2.0 / GLB inspection: header validation, dependencies, texture maps.
import fs from 'node:fs';

export interface GltfJson {
  asset?: { version?: string; generator?: string; extras?: Record<string, unknown> };
  extensionsUsed?: string[];
  extensionsRequired?: string[];
  buffers?: { uri?: string; byteLength: number }[];
  bufferViews?: { buffer: number; byteOffset?: number; byteLength: number }[];
  images?: { uri?: string; bufferView?: number; mimeType?: string; name?: string }[];
  textures?: { source?: number; extensions?: Record<string, { source?: number }> }[];
  materials?: Array<Record<string, unknown> & { name?: string }>;
}

export interface GlbLayout {
  json: GltfJson;
  binOffset: number;
  binLength: number;
  declaredLength: number;
}

const layoutCache = new Map<string, { mtime: number; layout: GlbLayout | null }>();

/** Parse the GLB header and JSON chunk without reading the binary payload. */
export function readGlbLayout(file: string): GlbLayout | null {
  const st = fs.statSync(file);
  const c = layoutCache.get(file);
  if (c && c.mtime === st.mtimeMs) return c.layout;
  let layout: GlbLayout | null = null;
  try {
    layout = parseGlbHeader(file, st.size);
  } catch {
    layout = null;
  }
  layoutCache.set(file, { mtime: st.mtimeMs, layout });
  return layout;
}

export function parseGlbHeader(file: string, fileSize: number): GlbLayout {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(20);
    if (fs.readSync(fd, head, 0, 20, 0) < 20) throw new Error('File is too short to be a GLB');
    if (head.toString('latin1', 0, 4) !== 'glTF') throw new Error('Missing GLB magic header');
    const version = head.readUInt32LE(4);
    if (version !== 2) throw new Error(`Unsupported GLB container version ${version}`);
    const declaredLength = head.readUInt32LE(8);
    if (declaredLength !== fileSize) {
      throw new Error(`Incomplete GLB: header declares ${declaredLength} bytes but file has ${fileSize}`);
    }
    const jsonLen = head.readUInt32LE(12);
    if (head.toString('latin1', 16, 20) !== 'JSON') throw new Error('First GLB chunk is not JSON');
    if (20 + jsonLen > fileSize) throw new Error('GLB JSON chunk exceeds file size');
    const jb = Buffer.alloc(jsonLen);
    fs.readSync(fd, jb, 0, jsonLen, 20);
    const json = JSON.parse(jb.toString('utf8').replace(/\0+$/, '').trimEnd()) as GltfJson;
    let binOffset = 0;
    let binLength = 0;
    const next = 20 + jsonLen;
    if (next + 8 <= fileSize) {
      const ch = Buffer.alloc(8);
      fs.readSync(fd, ch, 0, 8, next);
      binLength = ch.readUInt32LE(0);
      if (ch.toString('latin1', 4, 8) === 'BIN\0') {
        binOffset = next + 8;
        if (binOffset + binLength > fileSize) throw new Error('GLB binary chunk exceeds file size');
      }
    }
    if (!json.asset?.version?.startsWith('2')) throw new Error('glTF asset.version is not 2.x');
    return { json, binOffset, binLength, declaredLength };
  } finally {
    fs.closeSync(fd);
  }
}

export function parseGltfText(text: string): GltfJson {
  const json = JSON.parse(text) as GltfJson;
  if (!json.asset?.version?.startsWith('2')) throw new Error('glTF asset.version is not 2.x');
  return json;
}

export function isDataUri(uri: string): boolean {
  return /^data:/i.test(uri);
}

/** External files referenced by a .gltf (buffers and images), as decoded relative paths. */
export function gltfDependencies(json: GltfJson): string[] {
  const out = new Set<string>();
  for (const b of json.buffers ?? []) if (b.uri && !isDataUri(b.uri)) out.add(decodeUri(b.uri));
  for (const i of json.images ?? []) if (i.uri && !isDataUri(i.uri)) out.add(decodeUri(i.uri));
  return [...out];
}

export function decodeUri(uri: string): string {
  try {
    return decodeURIComponent(uri).replace(/\\/g, '/');
  } catch {
    return uri.replace(/\\/g, '/');
  }
}

const SLOT_LABELS: Record<string, string> = {
  baseColorTexture: 'Base color',
  metallicRoughnessTexture: 'Metallic / roughness',
  normalTexture: 'Normal',
  occlusionTexture: 'Ambient occlusion',
  emissiveTexture: 'Emissive',
  clearcoatTexture: 'Clearcoat',
  clearcoatRoughnessTexture: 'Clearcoat roughness',
  clearcoatNormalTexture: 'Clearcoat normal',
  sheenColorTexture: 'Sheen color',
  sheenRoughnessTexture: 'Sheen roughness',
  specularTexture: 'Specular',
  specularColorTexture: 'Specular color',
  transmissionTexture: 'Transmission',
  diffuseTexture: 'Diffuse',
  specularGlossinessTexture: 'Specular / glossiness',
};

export interface ImageUse {
  imageIndex: number;
  slot: string;
  slotLabel: string;
  material: string;
}

/** Walk materials and report which image each texture slot uses (accurate labels where known). */
export function imageUses(json: GltfJson): ImageUse[] {
  const uses: ImageUse[] = [];
  const texSource = (ti: number): number | undefined => {
    const t = json.textures?.[ti];
    if (!t) return undefined;
    if (t.source !== undefined) return t.source;
    for (const ext of Object.values(t.extensions ?? {})) if (ext?.source !== undefined) return ext.source;
    return undefined;
  };
  const visit = (obj: unknown, material: string) => {
    if (!obj || typeof obj !== 'object') return;
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (v && typeof v === 'object' && 'index' in (v as object) && /Texture$/.test(k)) {
        const src = texSource((v as { index: number }).index);
        if (src !== undefined) uses.push({ imageIndex: src, slot: k, slotLabel: SLOT_LABELS[k] ?? k.replace(/Texture$/, ''), material });
      } else if (v && typeof v === 'object') {
        visit(v, material);
      }
    }
  };
  (json.materials ?? []).forEach((m, i) => visit(m, m.name || `Material ${i + 1}`));
  return uses;
}

export function mimeForImage(nameOrMime: string): string {
  const s = nameOrMime.toLowerCase();
  if (s.includes('png')) return 'image/png';
  if (s.includes('webp')) return 'image/webp';
  if (s.includes('jpeg') || s.includes('jpg')) return 'image/jpeg';
  if (s.includes('ktx2')) return 'image/ktx2';
  return 'application/octet-stream';
}

export function extForMime(mime: string): string {
  return { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/ktx2': '.ktx2' }[mime] ?? '.bin';
}

/** Credits declared inside a glTF file (e.g. Sketchfab exports). Shown as data, never as clearance. */
export function declaredCredits(json: GltfJson): { author?: string; license?: string; source?: string; title?: string } | null {
  const ex = json.asset?.extras;
  if (!ex || typeof ex !== 'object') return null;
  const pick = (k: string) => (typeof ex[k] === 'string' ? (ex[k] as string) : undefined);
  const r = { author: pick('author'), license: pick('license'), source: pick('source'), title: pick('title') };
  return r.author || r.license || r.source ? r : null;
}