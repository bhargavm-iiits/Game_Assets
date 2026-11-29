// The processing pipeline shared by the importer and owner uploads:
// validate -> resolve dependencies -> texture maps -> preview -> verified packages.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline as streamPipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import yazl from 'yazl';
import type { Config } from './config.ts';
import { formatById } from './config.ts';
import type { Db, FileRow, FormatEntry, TextureEntry, VersionMeta, VersionRow } from './db.ts';
import { getAsset, getFiles, getVersion, newId, tx } from './db.ts';
import { Storage } from './storage.ts';
import { validateModel, mtlDependencies, mtlMapLabels, safeRelative } from './validate.ts';
import { imageUses, mimeForImage, extForMime, type GltfJson } from './gltf.ts';

export interface Ctx {
  cfg: Config;
  db: Db;
  storage: Storage;
}

export class ValidationError extends Error {}

const PREVIEW_ORDER = ['glb', 'gltf', 'obj', 'stl', 'fbx'];
const IMAGE_EXT = /\.(png|jpe?g|webp|ktx2|tga|bmp|tiff?|exr|hdr)$/i;

function now(): number {
  return Date.now();
}

function joinRel(dir: string, rel: string): string {
  return path.posix.normalize(path.posix.join(dir === '.' ? '' : dir, rel));
}

interface ValidatedFormat {
  entry: FormatEntry;
  model?: FileRow;
  gltf?: GltfJson;
  deps: FileRow[];
}

/** Test hook: meta rows fault:<versionId> or fault:any hold a count of injected recoverable failures. */
function consumeFault(ctx: Ctx, versionId: string): void {
  for (const key of [`fault:${versionId}`, 'fault:any']) {
    const row = ctx.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
    const n = row ? Number(row.value) : 0;
    if (n > 0) {
      ctx.db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(String(n - 1), key);
      throw new Error('Injected recoverable processing failure (test hook)');
    }
  }
}

export async function processVersion(ctx: Ctx, versionId: string): Promise<VersionRow> {
  const { db, cfg, storage } = ctx;
  const version = getVersion(db, versionId);
  if (!version) throw new ValidationError(`Unknown version ${versionId}`);
  const asset = getAsset(db, version.asset_id);
  if (!asset) throw new ValidationError('Version has no asset');
  db.prepare("UPDATE versions SET status = 'processing', error = NULL, updated_at = ? WHERE id = ?").run(now(), versionId);
  consumeFault(ctx, versionId);
  const meta = JSON.parse(version.meta) as VersionMeta;
  let files = getFiles(db, versionId);
  const byName = new Map(files.map((f) => [f.name.toLowerCase(), f]));
  const models = files.filter((f) => f.role === 'model');
  if (models.length === 0) throw new ValidationError('No model file was provided. Choose a GLB, glTF, FBX, OBJ, USDZ or STL file.');

  const validated = new Map<string, ValidatedFormat>();
  const issues: string[] = [];
  for (const m of models) {
    const fmt = m.format ?? '';
    if (validated.get(fmt)?.entry.available) continue;
    const p = storage.resolvePath(m.store_key);
    if (!p) {
      validated.set(fmt, { entry: { format: fmt, fileId: m.id, available: false, reason: 'File is outside the allowlisted store' }, deps: [] });
      continue;
    }
    const res = validateModel(p, fmt);
    if (!res.ok) {
      issues.push(`${m.name}: ${res.reason}`);
      validated.set(fmt, { entry: { format: fmt, fileId: m.id, available: false, reason: res.reason }, deps: [] });
      continue;
    }
    // Resolve external dependencies by explicit reference.
    const dir = path.posix.dirname(m.name);
    const deps: FileRow[] = [];
    const missing: string[] = [];
    const want = [...(res.dependencies ?? [])];
    while (want.length) {
      const rel = safeRelative(joinRel(dir, want.shift() as string));
      if (!rel) {
        missing.push('(path escapes the package)');
        continue;
      }
      let f = byName.get(rel.toLowerCase());
      if (!f && version.origin === 'upload') {
        // Uploaded companions arrive flat. Accept a file the owner attached only if exactly one has the referenced basename.
        const base = path.posix.basename(rel).toLowerCase();
        const matches = files.filter((x) => x.role !== 'model' && path.posix.basename(x.name).toLowerCase() === base);
        if (matches.length === 1) {
          db.prepare('UPDATE files SET name = ?, role = ? WHERE id = ?').run(rel, /\.bin$/i.test(rel) ? 'buffer' : /\.mtl$/i.test(rel) ? 'companion' : 'texture', matches[0].id);
          byName.delete(matches[0].name.toLowerCase());
          matches[0].name = rel;
          byName.set(rel.toLowerCase(), matches[0]);
          f = matches[0];
        } else if (matches.length > 1) {
          missing.push(`${rel} (ambiguous: ${matches.length} attached files share this name)`);
          continue;
        }
      }
      if (!f) {
        missing.push(rel);
        continue;
      }
      if (deps.includes(f)) continue;
      deps.push(f);
      if (fmt === 'obj' && /\.mtl$/i.test(f.name)) {
        const mp = storage.resolvePath(f.store_key);
        if (mp) for (const d of mtlDependencies(mp)) want.push(joinRel(path.posix.relative(dir, path.posix.dirname(f.name)) || '.', d));
      }
    }
    if (missing.length) {
      const reason = `Missing referenced file${missing.length > 1 ? 's' : ''}: ${missing.slice(0, 5).join(', ')}`;
      issues.push(`${m.name}: ${reason}`);
      validated.set(fmt, { entry: { format: fmt, fileId: m.id, available: false, reason }, deps });
      continue;
    }
    const derivedFrom = m.label?.startsWith('export:') ? m.label.slice(7) : undefined;
    validated.set(fmt, { entry: { format: fmt, fileId: m.id, available: true, size: m.size + deps.reduce((s, d) => s + d.size, 0), ...(derivedFrom ? { derivedFrom } : {}) }, model: m, gltf: res.gltf, deps });
  }

  const available = [...validated.values()].filter((v) => v.entry.available);
  if (available.length === 0) {
    throw new ValidationError(`No valid model file. ${issues.join(' | ')}`);
  }

  // Texture maps (from the richest source we can label accurately).
  const textures: TextureEntry[] = [];
  const glb = validated.get('glb');
  const gltf = validated.get('gltf');
  const obj = validated.get('obj');
  if (glb?.entry.available && glb.gltf && glb.model) {
    const uses = imageUses(glb.gltf);
    const images = glb.gltf.images ?? [];
    images.forEach((img, idx) => {
      if (img.bufferView === undefined) return;
      const mime = img.mimeType ?? 'application/octet-stream';
      const base = sanitizeName(img.name || `image_${idx}`);
      const name = `textures/${String(idx).padStart(2, '0')}_${base}${extForMime(mime)}`;
      const fileId = upsertFile(db, {
        version_id: versionId, role: 'texture', format: 'glb', name, store_key: `glb:${glb.model!.id}:${idx}`,
        size: glb.gltf!.bufferViews?.[img.bufferView]?.byteLength ?? 0, mime, label: null,
      });
      textures.push(textureEntry(fileId, name, mime, uses.filter((u) => u.imageIndex === idx)));
    });
  } else if (gltf?.entry.available && gltf.gltf) {
    const uses = imageUses(gltf.gltf);
    (gltf.gltf.images ?? []).forEach((img, idx) => {
      if (!img.uri) return;
      const f = gltf.deps.find((d) => d.name.toLowerCase().endsWith(decodeURIComponent(img.uri!).replace(/\\/g, '/').toLowerCase()));
      if (f) textures.push(textureEntry(f.id, f.name, f.mime, uses.filter((u) => u.imageIndex === idx)));
    });
  } else if (obj?.entry.available) {
    const mtl = obj.deps.find((d) => /\.mtl$/i.test(d.name));
    const mp = mtl ? storage.resolvePath(mtl.store_key) : null;
    const labels = mp ? mtlMapLabels(mp) : [];
    for (const d of obj.deps.filter((x) => IMAGE_EXT.test(x.name))) {
      const l = labels.filter((x) => d.name.toLowerCase().endsWith(x.name.toLowerCase()));
      textures.push({ fileId: d.id, name: d.name, mime: d.mime, slot: 'map', label: l.map((x) => x.label).join(', ') || 'Texture map', material: l.map((x) => x.material).join(', ') });
    }
  } else {
    for (const c of files.filter((f) => f.role === 'companion' && IMAGE_EXT.test(f.name))) {
      textures.push({ fileId: c.id, name: c.name, mime: c.mime, slot: 'unknown', label: 'Texture map (slot not recorded)', material: '' });
    }
  }

  // Preview: first previewable, valid format within the size budget.
  let previewFileId: string | null = null;
  for (const id of PREVIEW_ORDER) {
    const v = validated.get(id);
    if (v?.entry.available && v.model && v.model.size <= cfg.importRules.maxPreviewBytes) {
      previewFileId = v.model.id;
      break;
    }
  }

  files = getFiles(db, versionId);
  const formats: FormatEntry[] = [...validated.values()].map((v) => v.entry);

  // Packages are only produced for rights-cleared versions.
  if (meta.redistributable) {
    for (const v of available) if (cfg.offeredFormats.includes(v.entry.format)) await buildPackage(ctx, version, asset.slug, meta, v, files);
  } else {
    db.prepare('DELETE FROM packages WHERE version_id = ?').run(versionId);
  }

  const size = files.filter((f) => !f.store_key.startsWith('glb:')).reduce((s, f) => s + f.size, 0);
  const nextStatus = version.status === 'published' ? 'published' : 'ready';
  db.prepare(
    'UPDATE versions SET status = ?, formats = ?, textures = ?, issues = ?, preview_file_id = ?, size = ?, error = NULL, updated_at = ? WHERE id = ?',
  ).run(nextStatus, JSON.stringify(formats), JSON.stringify(textures), JSON.stringify(issues), previewFileId, size, now(), versionId);
  return getVersion(db, versionId)!;
}

function textureEntry(fileId: string, name: string, mime: string, uses: { slotLabel: string; material: string; slot: string }[]): TextureEntry {
  const slots = [...new Set(uses.map((u) => u.slotLabel))];
  const mats = [...new Set(uses.map((u) => u.material))];
  return {
    fileId,
    name,
    mime,
    slot: uses[0]?.slot ?? 'unused',
    label: slots.length ? slots.join(', ') : 'Unassigned image',
    material: mats.join(', '),
  };
}

function sanitizeName(s: string): string {
  return s.replace(/[^\w.\- ]+/g, '_').replace(/\s+/g, '_').slice(0, 80) || 'image';
}

export function upsertFile(db: Db, f: Omit<FileRow, 'id'>): string {
  const existing = db.prepare('SELECT id FROM files WHERE version_id = ? AND name = ?').get(f.version_id, f.name) as { id: string } | undefined;
  if (existing) {
    db.prepare('UPDATE files SET role = ?, format = ?, store_key = ?, size = ?, mime = ?, label = ? WHERE id = ?').run(f.role, f.format, f.store_key, f.size, f.mime, f.label, existing.id);
    return existing.id;
  }
  const id = newId('f');
  db.prepare('INSERT INTO files (id, version_id, role, format, name, store_key, size, mime, label) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    id, f.version_id, f.role, f.format, f.name, f.store_key, f.size, f.mime, f.label,
  );
  return id;
}

export function creditsText(meta: VersionMeta, format: string, cfg: Config, derivedFrom?: string): string {
  const def = formatById(cfg, format);
  return [
    ...(derivedFrom ? [`Converted from the original ${derivedFrom.toUpperCase()} by MyAssets; geometry and textures were verified by re-loading the converted file.`, ''] : []),
    `${meta.title}`,
    `Collection: ${meta.collection}`,
    `License: ${meta.license || 'Not recorded'}`,
    `Credits: ${meta.credits || 'Not recorded'}`,
    '',
    `Format: ${def?.label ?? format}. ${def?.note ?? ''}`,
    '',
    'Keep this file with the model. Attribution is required wherever the license asks for it.',
    'Packaged by MyAssets.',
    '',
  ].join('\n');
}

async function buildPackage(ctx: Ctx, version: VersionRow, slug: string, meta: VersionMeta, v: ValidatedFormat, files: FileRow[]): Promise<void> {
  const { db, storage, cfg } = ctx;
  const format = v.entry.format;
  const model = v.model!;
  const entries: { name: string; key: string | null; text?: string }[] = [{ name: model.name, key: model.store_key }];
  if (format === 'glb') {
    for (const t of files.filter((f) => f.role === 'texture' && f.store_key.startsWith(`glb:${model.id}:`))) entries.push({ name: t.name, key: t.store_key });
  } else if (format === 'gltf' || format === 'obj') {
    for (const d of v.deps) entries.push({ name: d.name, key: d.store_key });
  } else if (format === 'fbx' || format === 'usdz') {
    for (const c of files.filter((f) => f.role === 'companion' && IMAGE_EXT.test(f.name))) entries.push({ name: c.name, key: c.store_key });
  }
  const readme =
    format === 'stl'
      ? 'STL contains geometry only. Textures and materials are not part of the STL format, so none are included in this package.\n'
      : format === 'glb'
        ? 'The .glb file embeds its textures. The original texture maps are also provided in textures/ for editing.\n'
        : 'Keep the folder structure: the model references its companion files by relative path.\n';
  entries.push({ name: 'CREDITS.txt', key: null, text: creditsText(meta, format, cfg, v.entry.derivedFrom) });
  entries.push({ name: 'README.txt', key: null, text: readme });

  const filename = `${slug}-${format}.zip`;
  const rel = `packages/${version.id}/${filename}`;
  const finalPath = storage.storePath(rel);
  const tmpPath = `${finalPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const zip = new yazl.ZipFile();
  const root = `${slug}-${format}`;
  for (const e of entries) {
    const name = `${root}/${e.name}`;
    if (e.key === null) {
      zip.addBuffer(Buffer.from(e.text ?? '', 'utf8'), name, { mtime: new Date(0) });
    } else {
      const obj = storage.stat(e.key);
      if (!obj) throw new Error(`Package source missing: ${e.name}`);
      const compress = !/\.(glb|png|jpe?g|webp|zip|usdz|ktx2)$/i.test(e.name);
      zip.addReadStream(obj.open(), name, { mtime: new Date(0), compress, size: obj.size });
    }
  }
  zip.end();
  const hash = crypto.createHash('sha256');
  const out = fs.createWriteStream(tmpPath);
  zip.outputStream.on('data', (c: Buffer) => hash.update(c));
  await streamPipeline(zip.outputStream as unknown as Readable, out);
  fs.renameSync(tmpPath, finalPath);
  const size = fs.statSync(finalPath).size;
  db.prepare(
    `INSERT INTO packages (id, version_id, format, store_key, filename, size, sha256, entries, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(version_id, format) DO UPDATE SET store_key = excluded.store_key, filename = excluded.filename,
       size = excluded.size, sha256 = excluded.sha256, entries = excluded.entries, created_at = excluded.created_at`,
  ).run(newId('p'), version.id, format, `store:${rel}`, filename, size, hash.digest('hex'), JSON.stringify(entries.map((e) => `${root}/${e.name}`)), now());
}

/** Make a processed version the live one. The previous live version stays usable until this commits. */
export function publishVersion(ctx: Ctx, versionId: string): void {
  const { db } = ctx;
  tx(db, () => {
    const v = getVersion(db, versionId);
    if (!v) throw new ValidationError('Unknown version');
    if (v.status !== 'ready' && v.status !== 'published') throw new ValidationError(`Version is ${v.status}; only a version that is Ready for review can be published`);
    const meta = JSON.parse(v.meta) as VersionMeta;
    const asset = getAsset(db, v.asset_id)!;
    if (asset.origin === 'upload' && !meta.redistributable) {
      throw new ValidationError('Record a license that allows redistribution before publishing an uploaded asset');
    }
    const t = now();
    db.prepare("UPDATE versions SET status = 'superseded', updated_at = ? WHERE asset_id = ? AND status = 'published' AND id <> ?").run(t, v.asset_id, versionId);
    db.prepare("UPDATE versions SET status = 'published', published_at = ?, updated_at = ? WHERE id = ?").run(t, t, versionId);
    const visibility = meta.redistributable ? 'public' : asset.origin === 'import' ? 'local' : 'private';
    db.prepare(
      `UPDATE assets SET published_version_id = ?, title = ?, description = ?, collection_id = ?, collection = ?, license = ?, credits = ?,
        redistributable = ?, aliases = ?, tags = ?, visibility = ?, updated_at = ? WHERE id = ?`,
    ).run(versionId, meta.title, meta.description, meta.collectionId, meta.collection, meta.license, meta.credits, meta.redistributable ? 1 : 0,
      JSON.stringify(meta.aliases), JSON.stringify(meta.tags), visibility, t, v.asset_id);
  });
}

export function guessMime(name: string): string {
  const ext = path.extname(name).toLowerCase();
  const map: Record<string, string> = {
    '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.bin': 'application/octet-stream', '.obj': 'model/obj', '.mtl': 'model/mtl',
    '.stl': 'model/stl', '.fbx': 'application/octet-stream', '.usdz': 'model/vnd.usdz+zip', '.png': 'image/png', '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ktx2': 'image/ktx2', '.txt': 'text/plain; charset=utf-8', '.zip': 'application/zip',
  };
  return map[ext] ?? mimeForImage(ext);
}