// `npm run thumbnails` - render a still image of every published, previewable asset using the real viewer.
// Uses Playwright's Chromium. Re-runs skip assets that already have a thumbnail (pass --force to redo).
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import { chromium } from '@playwright/test';
import { createContext } from '../server/context.ts';
import { createApp } from '../server/app.ts';
import { closeAll, type AssetRow, type VersionRow } from '../server/db.ts';

const force = process.argv.includes('--force');
const ctx = createContext();
const app = createApp(ctx);
const server = app.listen(0);
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
// One owner session, reused by a fresh, short-lived context per asset (keeps memory flat).
const loginCtx = await browser.newContext();
const loginPage = await loginCtx.newPage();
await loginPage.goto(`${base}/admin/login`);
await loginPage.fill('#password', ctx.cfg.ownerPassword);
await loginPage.click('button[type=submit]');
const storageState = await loginCtx.storageState();
await loginCtx.close();

const maxBytes = Number(process.env.FORMROOM_THUMB_MAX_MB ?? '120') * 1048576;
// Smallest models first, so most cards get an image even if a run is interrupted.
const rows = ctx.db
  .prepare(
    `SELECT a.*, v.id AS vid, v.thumb_key AS vthumb, v.preview_file_id AS vprev, f.size AS psize
     FROM assets a JOIN versions v ON v.id = a.published_version_id LEFT JOIN files f ON f.id = v.preview_file_id
     ORDER BY f.size`,
  )
  .all() as unknown as (AssetRow & { vid: string; vthumb: string | null; vprev: string | null; psize: number | null })[];
let done = 0;
let failed = 0;
for (const r of rows) {
  if (!r.vprev || (r.vthumb && !force)) continue;
  if ((r.psize ?? 0) > maxBytes) {
    console.log(`skipped ${r.slug}: preview larger than ${maxBytes / 1048576} MB (set FORMROOM_THUMB_MAX_MB)`);
    continue;
  }
  const v = ctx.db.prepare('SELECT * FROM versions WHERE id = ?').get(r.vid) as unknown as VersionRow;
  const pageCtx = await browser.newContext({ viewport: { width: 640, height: 480 }, storageState, deviceScaleFactor: 1 });
  const page = await pageCtx.newPage();
  try {
    await page.goto(`${base}/admin/assets/${r.id}/versions/${v.id}?thumb=1`);
    const stage = page.locator('#viewer');
    await page.waitForFunction(() => {
      const s = document.querySelector('#viewer')?.getAttribute('data-state');
      return s === 'ready' || s === 'error' || s === 'no-webgl';
    }, undefined, { timeout: 180_000 });
    if ((await stage.getAttribute('data-state')) !== 'ready') throw new Error('viewer did not render');
    await page.waitForTimeout(400);
    const rel = `thumbs/${v.id}.png`;
    const out = ctx.storage.storePath(rel);
    // Read the frame straight from the WebGL canvas (preserveDrawingBuffer); avoids screenshot timeouts on heavy models.
    const dataUrl = await stage.locator('canvas').evaluate((c: HTMLCanvasElement) => c.toDataURL('image/png'), undefined, { timeout: 120_000 });
    fs.writeFileSync(out, Buffer.from(dataUrl.split(',')[1], 'base64'));
    ctx.db.prepare('UPDATE versions SET thumb_key = ? WHERE id = ?').run(`store:${rel}`, v.id);
    done++;
    console.log(`thumbnail ${r.slug} (${(fs.statSync(out).size / 1024).toFixed(0)} KB)`);
  } catch (e) {
    failed++;
    console.log(`no thumbnail for ${r.slug}: ${(e as Error).message.split('\n')[0]}`);
  } finally {
    await pageCtx.close();
  }
}
console.log(`Thumbnails: ${done} rendered, ${failed} failed (fallback icon shown).`);
await browser.close();
server.close();
closeAll();