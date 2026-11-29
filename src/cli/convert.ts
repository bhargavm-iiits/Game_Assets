// `npm run convert` - give every published asset each offered format (GLB, OBJ, FBX by default).
// Engines:
//   --engine=browser (default) headless Chromium + three.js: GLB via GLTFExporter, OBJ+MTL+maps, binary FBX 7.4
//                              (src/shared/fbx-writer.ts) with embedded maps. Every output is re-loaded and compared.
//   --engine=blender           headless Blender (scripts/blender_convert.py), if Blender is in .tools/ or FORMROOM_BLENDER.
// Verified results become a new version of the asset (same URL); the old version stays live until then.
// Idempotent: formats that already exist (original or converted) are skipped. Run again after `npm run import`.
//   npm run convert                  all assets
//   npm run convert -- maize-plant   only the listed slugs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { chromium, type Browser, type BrowserContextOptions } from '@playwright/test';
import { createContext } from '../server/context.ts';
import { createApp } from '../server/app.ts';
import { mediaUrl } from '../server/catalog.ts';
import { closeAll, getFiles, getVersion, newId, nextSeq, type AssetRow, type FileRow, type FormatEntry } from '../server/db.ts';
import { processVersion, publishVersion, guessMime } from '../server/pipeline.ts';
import { carryThumbnail } from '../server/importer.ts';

const ctx = createContext();
const { cfg, db, storage } = ctx;
const args = process.argv.slice(2);
const engine = (args.find((a) => a.startsWith('--engine='))?.split('=')[1] ?? 'browser') as 'browser' | 'blender';
const only = args.filter((a) => !a.startsWith('-'));
const SOURCE_ORDER = engine === 'blender' ? ['glb', 'gltf', 'fbx', 'obj', 'stl'] : ['glb', 'gltf', 'fbx', 'obj', 'stl'];

interface EngineResult { ok: string[]; failed: string[] }

// ---------- browser engine ----------
const jobs = new Map<string, string>(); // token -> output dir
let browser: Browser | null = null;
let base = '';
let ownerState: BrowserContextOptions['storageState'];
let server: ReturnType<express.Express['listen']> | null = null;

async function startBrowserEngine(): Promise<void> {
  const outer = express();
  outer.get('/__convert/page', (_req, res) => {
    res.type('html').send('<!doctype html><meta charset="utf-8"><title>convert</title><script type="module" src="/js/convert-page.js"></script>');
  });
  outer.post('/__convert/:token/:fmt/:file', async (req, res) => {
    const dir = jobs.get(req.params.token);
    if (!dir || !/^(glb|obj|fbx)$/.test(req.params.fmt) || /[\\/]|\.\./.test(req.params.file)) return void res.status(400).end();
    const out = path.join(dir, req.params.fmt, req.params.file);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    await pipeline(req, fs.createWriteStream(out));
    res.status(201).end();
  });
  outer.get('/__convert/:token/:fmt/:file', (req, res) => {
    const dir = jobs.get(req.params.token);
    if (!dir || /[\\/]|\.\./.test(req.params.file)) return void res.status(400).end();
    const p = path.join(dir, req.params.fmt, req.params.file);
    if (!fs.existsSync(p)) return void res.status(404).end();
    res.sendFile(p);
  });
  outer.use(createApp(ctx));
  server = outer.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--js-flags=--max-old-space-size=6144'] });
  const c = await browser.newContext();
  const p = await c.newPage();
  await p.goto(`${base}/admin/login`);
  await p.fill('#password', cfg.ownerPassword);
  await p.click('button[type=submit]');
  ownerState = await c.storageState();
  await c.close();
}

async function convertInBrowser(versionId: string, src: FileRow, srcFormat: string, baseName: string, targets: string[], outDir: string): Promise<EngineResult> {
  const token = crypto.randomBytes(12).toString('hex');
  jobs.set(token, outDir);
  const c = await browser!.newContext({ storageState: ownerState });
  try {
    const page = await c.newPage();
    page.setDefaultTimeout(0);
    await page.goto(`${base}/__convert/page`);
    await page.waitForFunction(() => typeof (window as unknown as { formroomConvert?: unknown }).formroomConvert === 'function');
    const job = { modelUrl: mediaUrl(versionId, src.name), format: srcFormat, base: baseName, targets, uploadUrl: `/__convert/${token}/` };
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const rep = (await Promise.race([
      page.evaluate((j) => window.formroomConvert(j), job),
      new Promise((_, rej) => { timeout = setTimeout(() => rej(new Error('conversion timed out after 30 minutes')), 30 * 60_000); }),
    ]).finally(() => clearTimeout(timeout))) as { error?: string; outputs: Record<string, { ok: boolean; error?: string }> };
    if (rep.error) throw new Error(rep.error);
    return {
      ok: targets.filter((t) => rep.outputs[t]?.ok),
      failed: targets.filter((t) => !rep.outputs[t]?.ok).map((t) => `${t}: ${rep.outputs[t]?.error ?? 'not produced'}`),
    };
  } finally {
    jobs.delete(token);
    await c.close();
  }
}

// ---------- blender engine ----------
function findBlender(): string | null {
  if (process.env.FORMROOM_BLENDER && fs.existsSync(process.env.FORMROOM_BLENDER)) return process.env.FORMROOM_BLENDER;
  const tools = path.join(cfg.appRoot, '.tools');
  for (const d of fs.existsSync(tools) ? fs.readdirSync(tools) : []) {
    const exe = path.join(tools, d, process.platform === 'win32' ? 'blender.exe' : 'blender');
    if (d.toLowerCase().startsWith('blender') && fs.existsSync(exe)) return exe;
  }
  return null;
}

async function convertInBlender(files: FileRow[], src: FileRow, baseName: string, targets: string[], outDir: string, work: string): Promise<EngineResult> {
  const blender = findBlender();
  if (!blender) throw new Error('Blender not found (.tools/blender-*/blender.exe or FORMROOM_BLENDER)');
  const srcDir = path.join(work, 'src');
  for (const f of files) {
    if (f.store_key.startsWith('glb:')) continue;
    const obj = storage.stat(f.store_key);
    if (!obj) continue;
    const dest = path.join(srcDir, ...f.name.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    await pipeline(obj.open(), fs.createWriteStream(dest));
  }
  const jobFile = path.join(work, 'job.json');
  const reportFile = path.join(work, 'report.json');
  fs.writeFileSync(jobFile, JSON.stringify({ input: path.join(srcDir, ...src.name.split('/')), outdir: outDir, base: baseName, targets, report: reportFile }));
  const log = await new Promise<string>((resolve) => {
    let out = '';
    const p = spawn(blender, ['--background', '--factory-startup', '--python', path.join(cfg.appRoot, 'scripts/blender_convert.py'), '--', jobFile], { stdio: ['ignore', 'pipe', 'pipe'] });
    p.stdout.on('data', (d) => (out = (out + d).slice(-4000)));
    p.stderr.on('data', (d) => (out = (out + d).slice(-4000)));
    const timer = setTimeout(() => p.kill(), 45 * 60_000);
    p.on('exit', () => {
      clearTimeout(timer);
      resolve(out);
    });
  });
  if (!fs.existsSync(reportFile)) throw new Error(`Blender produced no report: ${log.slice(-500)}`);
  const rep = JSON.parse(fs.readFileSync(reportFile, 'utf8')) as { error?: string; outputs: Record<string, { ok: boolean; error?: string }> };
  if (rep.error) throw new Error(rep.error.split('\n')[0]);
  return { ok: targets.filter((t) => rep.outputs[t]?.ok), failed: targets.filter((t) => !rep.outputs[t]?.ok).map((t) => `${t}: ${rep.outputs[t]?.error ?? 'not produced'}`) };
}

// ---------- main ----------
const assets = (db.prepare('SELECT * FROM assets WHERE published_version_id IS NOT NULL ORDER BY title').all() as unknown as AssetRow[]).filter((a) => !only.length || only.includes(a.slug));
const summary: { slug: string; added: string[]; skipped: string[]; error?: string; seconds?: number }[] = [];
if (engine === 'browser') await startBrowserEngine();
console.log(`[convert] engine=${engine}; ${assets.length} asset(s); offered formats ${cfg.offeredFormats.join(', ').toUpperCase()}`);

for (const a of assets) {
  const v = getVersion(db, a.published_version_id!)!;
  const entries = JSON.parse(v.formats) as FormatEntry[];
  const have = new Set(entries.filter((e) => e.available).map((e) => e.format));
  const missing = cfg.offeredFormats.filter((f) => !have.has(f));
  if (!missing.length) {
    summary.push({ slug: a.slug, added: [], skipped: [] });
    continue;
  }
  const srcFormat = SOURCE_ORDER.find((f) => have.has(f));
  const files = getFiles(db, v.id);
  const srcFile = files.find((f) => f.role === 'model' && f.format === srcFormat && entries.find((e) => e.format === srcFormat)?.fileId === f.id);
  if (!srcFormat || !srcFile) {
    summary.push({ slug: a.slug, added: [], skipped: missing, error: 'no convertible source format' });
    console.log(`[convert] ${a.slug}: no convertible source`);
    continue;
  }
  const t0 = Date.now();
  process.stdout.write(`[convert] ${a.slug}: ${srcFormat.toUpperCase()} -> ${missing.join(', ').toUpperCase()} ... `);
  const work = storage.storePath(`convert-work/${v.id}/x`).replace(/[\\/]x$/, '');
  fs.rmSync(work, { recursive: true, force: true });
  const outRel = `exports/${a.id}/${v.id}`;
  const outDir = storage.storePath(`${outRel}/x`).replace(/[\\/]x$/, '');
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const baseName = path.posix.basename(srcFile.name).replace(/\.[^.]+$/, '');
  try {
    const r = engine === 'blender' ? await convertInBlender(files, srcFile, baseName, missing, outDir, work) : await convertInBrowser(v.id, srcFile, srcFormat, baseName, missing, outDir);
    if (!r.ok.length) throw new Error(r.failed.join('; '));
    // New version = current files + verified exports.
    const t = Date.now();
    const nv = newId('v');
    db.prepare("INSERT INTO versions (id, asset_id, seq, status, origin, meta, fingerprint, created_at, updated_at) VALUES (?, ?, ?, 'uploaded', ?, ?, ?, ?, ?)").run(
      nv, a.id, nextSeq(db, a.id), v.origin, v.meta, v.fingerprint, t, t,
    );
    const names = new Set<string>();
    for (const f of files) {
      if (f.store_key.startsWith('glb:')) continue; // regenerated by processing
      db.prepare('INSERT INTO files (id, version_id, role, format, name, store_key, size, mime, label) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(newId('f'), nv, f.role, f.format, f.name, f.store_key, f.size, f.mime, f.label);
      names.add(f.name.toLowerCase());
    }
    for (const fmt of r.ok) {
      const dir = path.join(outDir, fmt);
      const produced = fs.readdirSync(dir).filter((x) => fmt !== 'fbx' || /\.fbx$/i.test(x));
      const prefix = produced.some((x) => names.has(x.toLowerCase())) ? `${fmt}/` : '';
      for (const x of produced) {
        const isModel = x.toLowerCase() === `${baseName}.${fmt}`.toLowerCase();
        const name = prefix + x;
        db.prepare('INSERT INTO files (id, version_id, role, format, name, store_key, size, mime, label) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          newId('f'), nv, isModel ? 'model' : 'companion', isModel ? fmt : null, name, `store:${outRel}/${fmt}/${x}`, fs.statSync(path.join(dir, x)).size, guessMime(x), isModel ? `export:${srcFormat}` : null,
        );
        names.add(name.toLowerCase());
      }
    }
    const processed = await processVersion(ctx, nv);
    const processedFormats = JSON.parse(processed.formats) as FormatEntry[];
    const added = r.ok.filter((format) => processedFormats.some((entry) => entry.format === format && entry.available));
    for (const format of r.ok) {
      if (!added.includes(format)) {
        const reason = processedFormats.find((entry) => entry.format === format)?.reason;
        r.failed.push(`${format}: ${reason ?? 'package validation did not accept the export'}`);
      }
    }
    if (!added.length) throw new Error(r.failed.join('; '));
    publishVersion(ctx, nv);
    carryThumbnail(ctx, v.id, nv);
    const seconds = Math.round((Date.now() - t0) / 1000);
    summary.push({ slug: a.slug, added, skipped: r.failed, seconds });
    console.log(`added ${added.join(', ').toUpperCase() || 'nothing'}${r.failed.length ? ` | failed ${r.failed.join('; ')}` : ''} (${seconds}s)`);
  } catch (e) {
    const msg = (e as Error).message.split('\n')[0].slice(0, 400);
    summary.push({ slug: a.slug, added: [], skipped: missing, error: msg });
    console.log(`FAILED: ${msg}`);
    fs.rmSync(outDir, { recursive: true, force: true });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

const problems = summary.filter((s) => s.error || s.skipped.length);
console.log(`[convert] ${summary.length - problems.length}/${summary.length} assets now offer ${cfg.offeredFormats.join(', ').toUpperCase()}; ${problems.length} with problems (data/convert-report.json).`);
fs.writeFileSync(path.join(cfg.dataDir, 'convert-report.json'), JSON.stringify({ at: new Date().toISOString(), engine, summary }, null, 2));
await (browser as Browser | null)?.close();
(server as { close(): void } | null)?.close();
closeAll();
