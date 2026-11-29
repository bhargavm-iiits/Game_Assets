// `npm run check:previews` - open every published asset page in Chromium and record whether the 3D preview renders.
// Writes data/preview-report.json. One short-lived browser context per asset keeps memory flat.
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { chromium } from '@playwright/test';
import { createContext } from '../server/context.ts';
import { createApp } from '../server/app.ts';
import { closeAll } from '../server/db.ts';

const ctx = createContext();
const server = createApp(ctx).listen(0);
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const rows = ctx.db
  .prepare(
    `SELECT a.slug, a.title, v.formats, f.name AS preview, f.format AS pformat, f.size AS psize
     FROM assets a JOIN versions v ON v.id = a.published_version_id LEFT JOIN files f ON f.id = v.preview_file_id ORDER BY a.title`,
  )
  .all() as { slug: string; title: string; formats: string; preview: string | null; pformat: string | null; psize: number | null }[];

interface Result { slug: string; title: string; state: string; seconds: number; preview: string | null; size: number | null; formats: string; message: string; errors: string[] }
const results: Result[] = [];
const only = process.argv.slice(2);
for (const r of rows.filter((x) => !only.length || only.includes(x.slug))) {
  const t0 = Date.now();
  const c = await browser.newContext({ viewport: { width: 1000, height: 700 } });
  const page = await c.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error' || (m.type() === 'warning' && /preview failed|THREE/i.test(m.text()))) errors.push(m.text().slice(0, 300));
  });
  page.on('response', (res) => {
    if (res.status() >= 400) errors.push(`HTTP ${res.status()} ${new URL(res.url()).pathname}`);
  });
  let state = 'timeout';
  try {
    await page.goto(`${base}/assets/${r.slug}`, { timeout: 60_000 });
    await page.waitForFunction(() => ['ready', 'error', 'no-webgl', 'unavailable'].includes(document.querySelector<HTMLElement>('#viewer')?.dataset.state ?? ''), undefined, { timeout: 240_000 });
    state = (await page.locator('#viewer').getAttribute('data-state')) ?? 'unknown';
  } catch (e) {
    errors.push((e as Error).message.split('\n')[0]);
  }
  const message = ((await page.locator('.stage-msg').first().textContent().catch(() => '')) ?? '').trim();
  const formats = (JSON.parse(r.formats) as { format: string; available: boolean }[]).map((f) => f.format + (f.available ? '' : '!')).join(',');
  const res: Result = { slug: r.slug, title: r.title, state, seconds: Math.round((Date.now() - t0) / 100) / 10, preview: r.preview, size: r.psize, formats, message: state === 'ready' ? '' : message, errors };
  results.push(res);
  console.log(`${state.padEnd(11)} ${String(res.seconds).padStart(6)}s  ${r.slug}${state === 'ready' ? '' : `  -> ${res.message || errors[0] || ''}`}`);
  await c.close();
}
const summary = results.reduce<Record<string, number>>((m, x) => ((m[x.state] = (m[x.state] ?? 0) + 1), m), {});
console.log('SUMMARY', JSON.stringify(summary));
if (!only.length) fs.writeFileSync(path.join(ctx.cfg.dataDir, 'preview-report.json'), JSON.stringify({ checkedAt: new Date().toISOString(), summary, results }, null, 2));
await browser.close();
server.close();
closeAll();