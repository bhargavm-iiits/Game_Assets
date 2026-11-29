// Recursive, repeatable import of the configured source roots into the catalog.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { SourceRoot } from './config.ts';
import { formatForExtension } from './config.ts';
import type { Ctx } from './pipeline.ts';
import { processVersion, publishVersion, upsertFile, guessMime, ValidationError } from './pipeline.ts';
import { getVersion, newId, nextSeq, uniqueSlug, type AssetRow, type VersionMeta } from './db.ts';
import { validateModel, isPartialName, mtlDependencies, safeRelative } from './validate.ts';
import { declaredCredits } from './gltf.ts';
import { titleFromBasename, slugify, normalize } from './names.ts';

export interface ImportReport {
  startedAt: string;
  finishedAt?: string;
  roots: { id: string; title: string; modelsRoot: string; imagesRoot: string | null; available: boolean; note?: string }[];
  imported: { slug: string; title: string; collection: string; formats: string[]; status: 'new' | 'updated' | 'unchanged'; publicDownload: boolean }[];
  skipped: { path: string; reason: string }[];
  excludedByRule: { root: string; prefix: string; reason: string; files: number }[];
  totals: { new: number; updated: number; unchanged: number; skipped: number };
}

interface Candidate {
  root: SourceRoot;
  relDir: string;
  base: string;
  files: { rel: string; format: string; size: number; mtime: number }[];
}

export async function importAll(ctx: Ctx, log: (s: string) => void = () => {}): Promise<ImportReport> {
  const { cfg } = ctx;
  const report: ImportReport = { startedAt: new Date().toISOString(), roots: [], imported: [], skipped: [], excludedByRule: [], totals: { new: 0, updated: 0, unchanged: 0, skipped: 0 } };
  for (const root of cfg.sources) {
    const available = fs.existsSync(root.modelsRoot) && fs.statSync(root.modelsRoot).isDirectory();
    report.roots.push({ id: root.id, title: root.title, modelsRoot: root.modelsRoot, imagesRoot: root.imagesRoot, available, note: available ? undefined : 'Root not found; skipped' });
    if (!available) continue;
    const candidates = scanRoot(ctx, root, report);
    log(`[import] ${root.title}: ${candidates.length} model group(s) found`);
    for (const c of candidates) {
      try {
        await importCandidate(ctx, c, report);
      } catch (e) {
        report.skipped.push({ path: `${root.id}:${c.relDir}/${c.base}`, reason: (e as Error).message });
      }
    }
  }
  report.totals.skipped = report.skipped.length;
  report.finishedAt = new Date().toISOString();
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.dataDir, 'import-report.json'), JSON.stringify(report, null, 2));
  return report;
}

function scanRoot(ctx: Ctx, root: SourceRoot, report: ImportReport): Candidate[] {
  const rules = ctx.cfg.importRules;
  const ignore = new Set(rules.ignoreDirectories.map((d) => d.toLowerCase()));
  const unsupported = new Set(rules.unsupportedExtensions.map((e) => e.toLowerCase()));
  const groups = new Map<string, Candidate>();
  const excluded = new Map<string, number>();
  const walk = (abs: string, rel: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch (e) {
      report.skipped.push({ path: `${root.id}:${rel}`, reason: `Unreadable folder: ${(e as Error).message}` });
      return;
    }
    for (const ent of entries) {
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (ignore.has(ent.name.toLowerCase())) continue;
        const rule = rules.excludePrefixes.find((r) => `${childRel}/`.startsWith(r.prefix));
        if (rule) {
          excluded.set(rule.prefix, (excluded.get(rule.prefix) ?? 0) + countModels(path.join(abs, ent.name), ctx));
          continue;
        }
        walk(path.join(abs, ent.name), childRel);
        continue;
      }
      if (!ent.isFile() || ent.name.startsWith('._')) continue;
      const lower = ent.name.toLowerCase();
      if (isPartialName(lower)) {
        report.skipped.push({ path: `${root.id}:${childRel}`, reason: 'Incomplete download (partial file); finish or remove the download and re-import' });
        continue;
      }
      const ext = path.extname(lower);
      if (unsupported.has(ext)) {
        report.skipped.push({ path: `${root.id}:${childRel}`, reason: `Unsupported format ${ext} (no verified converter configured); only original GLB/glTF/FBX/OBJ/USDZ/STL files are offered` });
        continue;
      }
      const fmt = formatForExtension(ctx.cfg, ext);
      if (!fmt) continue; // textures, .meta, .bin etc. never create assets
      const base = ent.name.slice(0, -ext.length);
      const key = `${rel}/${base}`.toLowerCase();
      const st = fs.statSync(path.join(abs, ent.name));
      const g = groups.get(key) ?? { root, relDir: rel, base, files: [] };
      g.files.push({ rel: childRel, format: fmt.id, size: st.size, mtime: Math.floor(st.mtimeMs) });
      groups.set(key, g);
    }
  };
  walk(root.modelsRoot, '');
  for (const [prefix, files] of excluded) {
    const rule = rules.excludePrefixes.find((r) => r.prefix === prefix)!;
    report.excludedByRule.push({ root: root.id, prefix, reason: rule.reason, files });
  }
  return [...groups.values()].sort((a, b) => `${a.relDir}/${a.base}`.localeCompare(`${b.relDir}/${b.base}`));
}

function countModels(dir: string, ctx: Ctx): number {
  let n = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop()!;
    let ents: fs.Dirent[] = [];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      if (e.isDirectory()) stack.push(path.join(d, e.name));
      else if (formatForExtension(ctx.cfg, path.extname(e.name))) n++;
    }
  }
  return n;
}

function resolveCompanion(root: SourceRoot, relDir: string, ref: string): { key: string; abs: string; size: number; mtime: number } | null {
  const rel = safeRelative(path.posix.normalize(path.posix.join(relDir, ref)));
  if (!rel) return null;
  const tries: [string, string | null][] = [['models', root.modelsRoot], ['images', root.imagesRoot]];
  for (const [which, base] of tries) {
    if (!base) continue;
    const abs = path.join(base, ...rel.split('/'));
    try {
      const st = fs.statSync(abs);
      if (st.isFile()) return { key: `src:${root.id}:${which}:${rel}`, abs, size: st.size, mtime: Math.floor(st.mtimeMs) };
    } catch {
      /* try next root */
    }
  }
  return null;
}

async function importCandidate(ctx: Ctx, c: Candidate, report: ImportReport): Promise<void> {
  const { db, cfg } = ctx;
  const root = c.root;
  const sourceKey = `${root.id}:${c.relDir ? c.relDir + '/' : ''}${c.base}`;

  // 1. Validate each format file first; never create a record for an asset with no valid model.
  const valid: { rel: string; format: string; size: number; mtime: number; abs: string; dependencies: string[] }[] = [];
  let declared: ReturnType<typeof declaredCredits> = null;
  for (const f of c.files) {
    const abs = path.join(root.modelsRoot, ...f.rel.split('/'));
    const res = validateModel(abs, f.format);
    if (!res.ok) {
      report.skipped.push({ path: `${root.id}:${f.rel}`, reason: res.reason ?? 'Invalid model' });
      continue;
    }
    if (res.gltf && !declared) declared = declaredCredits(res.gltf);
    valid.push({ ...f, abs, dependencies: res.dependencies ?? [] });
  }
  if (valid.length === 0) return;

  // 2. Companion files by explicit reference (glTF buffers/images, OBJ mtllib and MTL maps).
  const companions = new Map<string, { name: string; key: string; size: number; mtime: number; role: 'buffer' | 'texture' | 'companion' }>();
  for (const f of valid) {
    if (f.format === 'fbx') {
      for (const tex of resolveFbxTextures(root, c.relDir, f.abs)) {
        if (!companions.has(tex.name.toLowerCase())) companions.set(tex.name.toLowerCase(), { ...tex, role: 'companion' });
      }
    }
    const queue = [...f.dependencies];
    while (queue.length) {
      const ref = queue.shift()!;
      const name = safeRelative(ref);
      if (!name || companions.has(name.toLowerCase())) continue;
      const found = resolveCompanion(root, c.relDir, name);
      if (!found) continue; // processing reports the exact missing reference
      const role = /\.(bin)$/i.test(name) ? 'buffer' : /\.mtl$/i.test(name) ? 'companion' : 'texture';
      companions.set(name.toLowerCase(), { name, key: found.key, size: found.size, mtime: found.mtime, role });
      if (/\.mtl$/i.test(name)) {
        const mtlDir = path.posix.dirname(name);
        for (const m of mtlDependencies(found.abs)) queue.push(mtlDir === '.' ? m : `${mtlDir}/${m}`);
      }
    }
  }

  // 3. Metadata: overrides > owner rights > declared file metadata > derived.
  const override = cfg.overrides[sourceKey] ?? {};
  const rights = cfg.rights[sourceKey];
  let title = override.title ?? titleFromBasename(c.base);
  if (!override.title) {
    for (const s of cfg.importRules.titleSuffixes ?? []) {
      const n = normalize(title);
      if (`${c.relDir}/`.startsWith(s.prefix) && !s.unlessContains.some((w) => n.split(' ').includes(w))) title = `${title} ${s.suffix}`;
    }
  }
  const noise = new Set((cfg.importRules.noiseFolders ?? []).map(normalize));
  const parentRaw = path.posix.basename(c.relDir || '');
  const parent = /meshy|\d{6,}/i.test(parentRaw) ? '' : normalize(titleFromBasename(parentRaw));
  const tags = [...new Set([...(override.tags ?? []), ...(parent && !noise.has(parent) ? [parent] : [])])];
  const formats = [...new Set(valid.map((v) => v.format))];
  const license = rights?.license ?? (declared?.license ? `Declared in file: ${declared.license}. Not yet recorded by the owner.` : 'Not recorded');
  const credits = rights?.credits ?? (declared?.author ? `${declared.author}${declared.source ? ` (source: ${declared.source})` : ''}` : 'Not recorded');
  const meta: VersionMeta = {
    title,
    description: override.description ?? `${formats.map((f) => f.toUpperCase()).join(' / ')} model from the ${root.title} collection.`,
    collectionId: root.id,
    collection: root.title,
    license,
    credits,
    redistributable: rights?.redistributable === true,
    aliases: override.aliases ?? [],
    tags,
  };

  // The fingerprint covers the source files only. Older versions hashed files + metadata together ("legacy");
  // both forms are recognised so an upgrade never looks like a file change.
  const sha1 = (s: string) => crypto.createHash('sha1').update(s).digest('hex');
  const filesPart = { valid: valid.map((v) => [v.rel, v.size, v.mtime]), comp: [...companions.values()].map((x) => [x.key, x.size, x.mtime]) };
  const fingerprint = sha1(JSON.stringify(filesPart));

  const existing = db.prepare('SELECT * FROM assets WHERE source_key = ?').get(sourceKey) as AssetRow | undefined;
  if (existing?.published_version_id) {
    const pv = getVersion(db, existing.published_version_id);
    if (pv) {
      const storedMeta = JSON.parse(pv.meta) as VersionMeta;
      const filesSame = pv.fingerprint === fingerprint || pv.fingerprint === sha1(JSON.stringify({ ...filesPart, meta: storedMeta }));
      if (filesSame && JSON.stringify(storedMeta) === JSON.stringify(meta)) {
        if (pv.fingerprint !== fingerprint) db.prepare('UPDATE versions SET fingerprint = ? WHERE id = ?').run(fingerprint, pv.id);
        report.imported.push({ slug: existing.slug, title: existing.title, collection: existing.collection, formats, status: 'unchanged', publicDownload: existing.redistributable === 1 });
        report.totals.unchanged++;
        return;
      }
      if (filesSame) {
        // Metadata-only change (title, credits, rights...): update the live version in place so converted
        // formats are kept, then rebuild its packages so CREDITS.txt matches.
        db.prepare('UPDATE versions SET meta = ?, fingerprint = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(meta), fingerprint, Date.now(), pv.id);
        await processVersion(ctx, pv.id);
        publishVersion(ctx, pv.id);
        report.totals.updated++;
        report.imported.push({ slug: existing.slug, title: meta.title, collection: root.title, formats, status: 'updated', publicDownload: meta.redistributable });
        return;
      }
    }
  }

  const t = Date.now();
  let assetId = existing?.id;
  let slug = existing?.slug;
  if (!assetId) {
    assetId = newId('a');
    slug = uniqueSlug(db, slugify(title));
    db.prepare(
      `INSERT INTO assets (id, slug, source_key, collection_id, collection, title, description, aliases, tags, license, credits, redistributable, visibility, origin, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'local', 'import', ?, ?)`,
    ).run(assetId, slug!, sourceKey, root.id, root.title, title, meta.description, JSON.stringify(meta.aliases), JSON.stringify(tags), license, credits, meta.redistributable ? 1 : 0, t, t);
  }
  const versionId = newId('v');
  db.prepare("INSERT INTO versions (id, asset_id, seq, status, origin, meta, fingerprint, created_at, updated_at) VALUES (?, ?, ?, 'uploaded', 'import', ?, ?, ?, ?)").run(
    versionId, assetId, nextSeq(db, assetId), JSON.stringify(meta), fingerprint, t, t,
  );
  for (const v of valid) {
    const name = path.posix.basename(v.rel);
    upsertFile(db, { version_id: versionId, role: 'model', format: v.format, name, store_key: `src:${root.id}:models:${v.rel}`, size: v.size, mime: guessMime(name), label: null });
  }
  for (const comp of companions.values()) {
    upsertFile(db, { version_id: versionId, role: comp.role, format: null, name: comp.name, store_key: comp.key, size: comp.size, mime: guessMime(comp.name), label: null });
  }
  try {
    const processed = await processVersion(ctx, versionId);
    for (const fmt of JSON.parse(processed.formats) as { format: string; available: boolean; reason?: string }[]) {
      if (!fmt.available) report.skipped.push({ path: `${sourceKey} [${fmt.format}]`, reason: fmt.reason ?? 'Unavailable' });
    }
    publishVersion(ctx, versionId);
    if (existing?.published_version_id) carryThumbnail(ctx, existing.published_version_id, versionId);
  } catch (e) {
    db.prepare("UPDATE versions SET status = 'failed', error = ? WHERE id = ?").run((e as Error).message, versionId);
    if (!existing) {
      db.prepare('DELETE FROM files WHERE version_id = ?').run(versionId);
      db.prepare('DELETE FROM packages WHERE version_id = ?').run(versionId);
      db.prepare('DELETE FROM versions WHERE id = ?').run(versionId);
      db.prepare('DELETE FROM assets WHERE id = ?').run(assetId);
    }
    if (e instanceof ValidationError) {
      report.skipped.push({ path: sourceKey, reason: e.message });
      return;
    }
    throw e;
  }
  const status = existing ? 'updated' : 'new';
  report.totals[status]++;
  report.imported.push({ slug: slug!, title, collection: root.title, formats, status, publicDownload: meta.redistributable });
}

export function summarize(r: ImportReport): string {
  const lines = [
    `Import finished: ${r.totals.new} new, ${r.totals.updated} updated, ${r.totals.unchanged} unchanged, ${r.totals.skipped} skipped item(s).`,
    ...r.roots.map((x) => `  root ${x.id}: ${x.available ? 'scanned' : 'NOT FOUND'} (${x.modelsRoot})`),
    ...r.excludedByRule.map((x) => `  excluded by rule ${x.root}:${x.prefix} (${x.files} model files): ${x.reason}`),
  ];
  const byReason = new Map<string, number>();
  for (const s of r.skipped) {
    const k = s.reason.replace(/\d+ bytes/g, 'N bytes').slice(0, 120);
    byReason.set(k, (byReason.get(k) ?? 0) + 1);
  }
  for (const [k, n] of byReason) lines.push(`  skipped ${n} x: ${k}`);
  return lines.join('\n');
}
/** Reuse the previous version's thumbnail when the previewed model file itself did not change. */
export function carryThumbnail(ctx: Ctx, fromVersionId: string, toVersionId: string): boolean {
  const q = 'SELECT v.thumb_key, f.store_key, f.size FROM versions v LEFT JOIN files f ON f.id = v.preview_file_id WHERE v.id = ?';
  const prev = ctx.db.prepare(q).get(fromVersionId) as { thumb_key: string | null; store_key: string | null; size: number | null } | undefined;
  const next = ctx.db.prepare(q).get(toVersionId) as { thumb_key: string | null; store_key: string | null; size: number | null } | undefined;
  if (!prev?.thumb_key || !next || next.thumb_key || !prev.store_key || prev.store_key !== next.store_key || prev.size !== next.size) return false;
  ctx.db.prepare('UPDATE versions SET thumb_key = ? WHERE id = ?').run(prev.thumb_key, toVersionId);
  return true;
}
const FBX_IMAGE_REF = /[\w :./\\()+-]{1,240}\.(?:png|jpe?g|tga|tiff?|bmp|webp)/gi;

/**
 * Texture files an FBX names explicitly (RelativeFilename / FileName strings). Each reference is resolved by its
 * exact basename in: the FBX folder, its relative path, a sibling textures/ folder, or the <name>.fbm folder
 * (models root first, then the images mirror). Basenames that resolve to different files are ambiguous and skipped.
 */
export function resolveFbxTextures(root: SourceRoot, relDir: string, abs: string): { name: string; key: string; size: number; mtime: number }[] {
  const text = fs.readFileSync(abs).toString('latin1');
  const refs = new Set<string>();
  for (const m of text.matchAll(FBX_IMAGE_REF)) refs.add(m[0].trim().replace(/\\/g, '/'));
  const byBase = new Map<string, { name: string; key: string; size: number; mtime: number } | null>();
  const fbxBase = path.basename(abs, path.extname(abs));
  for (const ref of refs) {
    const base = path.posix.basename(ref);
    if (!base || byBase.get(base.toLowerCase()) === null) continue;
    const relRef = /^[a-z]:\//i.test(ref) || ref.startsWith('/') ? null : safeRelative(ref);
    const candidates = [base, relRef, `../textures/${base}`, `../Textures/${base}`, `textures/${base}`, `Textures/${base}`, `${fbxBase}.fbm/${base}`].filter(Boolean) as string[];
    let found: ReturnType<typeof resolveCompanion> = null;
    for (const cand of candidates) {
      found = resolveCompanion(root, relDir, cand);
      if (found) break;
    }
    if (!found) continue;
    const prev = byBase.get(base.toLowerCase());
    if (prev && prev.key !== found.key) {
      byBase.set(base.toLowerCase(), null);
      continue;
    }
    byBase.set(base.toLowerCase(), { name: `textures/${base}`, key: found.key, size: found.size, mtime: found.mtime });
  }
  return [...byBase.values()].filter((x): x is { name: string; key: string; size: number; mtime: number } => !!x);
}
