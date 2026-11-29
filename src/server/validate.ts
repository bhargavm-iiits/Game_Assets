// Format validation by content signature. Never trusts the file extension alone.
import fs from 'node:fs';
import path from 'node:path';
import { parseGlbHeader, parseGltfText, gltfDependencies, type GltfJson } from './gltf.ts';

export interface ValidationResult {
  ok: boolean;
  reason?: string;
  gltf?: GltfJson;
  /** Relative paths of external files this model references (glTF buffers/images, OBJ mtl/maps). */
  dependencies?: string[];
}

export const PARTIAL_EXTENSIONS = ['.node-download', '.part', '.crdownload', '.download', '.tmp', '.partial', '.!ut'];

export function isPartialName(name: string): boolean {
  const lower = name.toLowerCase();
  return PARTIAL_EXTENSIONS.some((e) => lower.endsWith(e)) || /\.resumed-\d+/.test(lower);
}

function readHead(file: string, n: number): Buffer {
  const fd = fs.openSync(file, 'r');
  try {
    const b = Buffer.alloc(n);
    const read = fs.readSync(fd, b, 0, n, 0);
    return b.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

export function isLfsPointer(head: Buffer): boolean {
  return head.toString('latin1', 0, 40).startsWith('version https://git-lfs.github.com/spec/');
}

function validateObj(file: string): ValidationResult {
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.alloc(1024 * 1024);
  const dependencies = new Set<string>();
  let pending = '';
  let vertices = false;
  let faces = false;
  const scan = (text: string) => {
    vertices ||= /^v[\t ]+-?[\d.]/m.test(text);
    faces ||= /^f[\t ]+/m.test(text);
    for (const match of text.matchAll(/^mtllib[\t ]+([^\r\n]+)$/gm)) {
      dependencies.add(match[1].trim().replace(/\\/g, '/'));
    }
  };
  try {
    let length: number;
    while ((length = fs.readSync(fd, buffer)) > 0) {
      const text = pending + buffer.toString('latin1', 0, length);
      const end = text.lastIndexOf('\n');
      if (end !== -1) scan(text.slice(0, end + 1));
      pending = text.slice(end + 1);
      if (pending.length > buffer.length) return { ok: false, reason: 'OBJ has an excessively long line' };
    }
    scan(pending);
  } finally {
    fs.closeSync(fd);
  }
  if (!vertices) return { ok: false, reason: 'OBJ has no vertex data' };
  if (!faces) return { ok: false, reason: 'OBJ has no faces' };
  return { ok: true, dependencies: [...dependencies] };
}

export function validateModel(file: string, format: string): ValidationResult {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return { ok: false, reason: 'File not found' };
  }
  if (size === 0) return { ok: false, reason: 'Empty file (0 bytes)' };
  const head = readHead(file, 1024);
  if (isLfsPointer(head)) return { ok: false, reason: 'Git LFS pointer text, not the real model content' };
  try {
    switch (format) {
      case 'glb': {
        const layout = parseGlbHeader(file, size);
        return { ok: true, gltf: layout.json, dependencies: [] };
      }
      case 'gltf': {
        const json = parseGltfText(fs.readFileSync(file, 'utf8'));
        return { ok: true, gltf: json, dependencies: gltfDependencies(json) };
      }
      case 'obj':
        return validateObj(file);
      case 'stl': {
        const ascii = head.toString('latin1', 0, 5) === 'solid' && /facet/.test(fs.readFileSync(file, 'latin1').slice(0, 4096));
        if (ascii) return { ok: true, dependencies: [] };
        if (size < 84) return { ok: false, reason: 'STL is too short' };
        const tri = head.readUInt32LE(80);
        if (84 + tri * 50 !== size) return { ok: false, reason: `Incomplete binary STL: expected ${84 + tri * 50} bytes, found ${size}` };
        if (tri === 0) return { ok: false, reason: 'STL has no triangles' };
        return { ok: true, dependencies: [] };
      }
      case 'fbx': {
        if (head.toString('latin1', 0, 18) === 'Kaydara FBX Binary') {
          if (size < 160) return { ok: false, reason: 'FBX binary file is truncated' };
          return { ok: true, dependencies: [] };
        }
        if (/FBXHeaderExtension/.test(head.toString('latin1'))) return { ok: true, dependencies: [] };
        return { ok: false, reason: 'Not an FBX file (missing FBX signature)' };
      }
      case 'usdz': {
        if (head.readUInt32LE(0) !== 0x04034b50) return { ok: false, reason: 'Not a USDZ archive (missing ZIP signature)' };
        return { ok: true, dependencies: [] };
      }
      default:
        return { ok: false, reason: `Unsupported format ${format}` };
    }
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
}

/** Maps referenced by an MTL file (map_Kd, map_Bump, bump, norm, ...). */
export function mtlDependencies(file: string): string[] {
  const text = fs.readFileSync(file, 'latin1');
  const out = new Set<string>();
  for (const m of text.matchAll(/^\s*(map_\w+|bump|disp|decal|norm|refl)\s+(.+?)\s*$/gim)) {
    // last token is the filename (options like -bm 1.0 may precede it)
    const parts = m[2].split(/\s+/);
    const fname = parts[parts.length - 1];
    if (fname) out.add(fname.replace(/\\/g, '/'));
  }
  return [...out];
}

export function mtlMapLabels(file: string): { name: string; label: string; material: string }[] {
  const text = fs.readFileSync(file, 'latin1');
  const labels: Record<string, string> = {
    map_kd: 'Base color (diffuse)', map_ks: 'Specular', map_ka: 'Ambient', map_bump: 'Bump / normal', bump: 'Bump / normal',
    norm: 'Normal', map_d: 'Opacity', map_ns: 'Glossiness', disp: 'Displacement', map_pr: 'Roughness', map_pm: 'Metallic',
  };
  const out: { name: string; label: string; material: string }[] = [];
  let material = 'Material';
  for (const line of text.split(/\r?\n/)) {
    const nm = /^\s*newmtl\s+(.+?)\s*$/.exec(line);
    if (nm) material = nm[1];
    const mm = /^\s*(map_\w+|bump|disp|norm)\s+(.+?)\s*$/i.exec(line);
    if (mm) {
      const parts = mm[2].split(/\s+/);
      out.push({ name: parts[parts.length - 1].replace(/\\/g, '/'), label: labels[mm[1].toLowerCase()] ?? mm[1], material });
    }
  }
  return out;
}

export function safeRelative(p: string): string | null {
  const norm = path.posix.normalize(p.replace(/\\/g, '/'));
  if (norm.startsWith('../') || norm === '..' || path.posix.isAbsolute(norm) || /^[a-z]:/i.test(norm)) return null;
  return norm;
}
