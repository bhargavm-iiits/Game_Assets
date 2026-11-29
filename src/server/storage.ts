// Storage adapter. Keys are allowlisted strings recorded in the catalog; nothing else is ever served.
//   src:<collectionId>:<models|images>:<relative path>  read-only file inside a configured source root
//   store:<relative path>                               file inside the app-owned store (data/store)
//   glb:<fileId>:<imageIndex>                          an image embedded in a catalogued GLB (read by byte range)
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Config } from './config.ts';
import type { Db } from './db.ts';
import { getFile } from './db.ts';
import { readGlbLayout } from './gltf.ts';

export interface StoredObject {
  size: number;
  open(range?: { start: number; end: number }): Readable;
}

export class Storage {
  cfg: Config;
  db: Db;
  constructor(cfg: Config, db: Db) {
    this.cfg = cfg;
    this.db = db;
  }

  /** Resolve a plain file key to an absolute path, enforcing that it stays inside its root. */
  resolvePath(key: string): string | null {
    if (key.startsWith('store:')) {
      const rel = key.slice(6);
      return inside(this.cfg.storeDir, rel);
    }
    if (key.startsWith('src:')) {
      const [, collectionId, which, ...rest] = key.split(':');
      const root = this.cfg.sources.find((s) => s.id === collectionId);
      if (!root) return null;
      const base = which === 'images' ? root.imagesRoot : root.modelsRoot;
      if (!base) return null;
      return inside(base, rest.join(':'));
    }
    return null;
  }

  stat(key: string): StoredObject | null {
    if (key.startsWith('glb:')) {
      const [, fileId, idx] = key.split(':');
      const f = getFile(this.db, fileId);
      if (!f) return null;
      const p = this.resolvePath(f.store_key);
      if (!p || !fs.existsSync(p)) return null;
      const layout = readGlbLayout(p);
      const img = layout?.json.images?.[Number(idx)];
      if (!layout || !img || img.bufferView === undefined) return null;
      const bv = layout.json.bufferViews?.[img.bufferView];
      if (!bv) return null;
      const offset = layout.binOffset + (bv.byteOffset ?? 0);
      const size = bv.byteLength;
      return {
        size,
        open: (range) => {
          const start = offset + (range?.start ?? 0);
          const end = offset + (range?.end ?? size - 1);
          return fs.createReadStream(p, { start, end });
        },
      };
    }
    const p = this.resolvePath(key);
    if (!p) return null;
    let st: fs.Stats;
    try {
      st = fs.statSync(p);
    } catch {
      return null;
    }
    if (!st.isFile()) return null;
    return {
      size: st.size,
      open: (range) => fs.createReadStream(p, range ? { start: range.start, end: range.end } : undefined),
    };
  }

  async readAll(key: string): Promise<Buffer> {
    const o = this.stat(key);
    if (!o) throw new Error(`Missing stored object ${key}`);
    const chunks: Buffer[] = [];
    for await (const c of o.open()) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }

  storePath(rel: string): string {
    const p = inside(this.cfg.storeDir, rel);
    if (!p) throw new Error('Invalid store path');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    return p;
  }
}

function inside(base: string, rel: string): string | null {
  const abs = path.resolve(base, rel);
  const b = path.resolve(base);
  if (abs !== b && !abs.startsWith(b + path.sep)) return null;
  return abs;
}