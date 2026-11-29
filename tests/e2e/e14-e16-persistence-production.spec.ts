import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { fixtureEnv, APP_ROOT } from '../helpers/env.ts';
import { startProcess, runToEnd } from '../helpers/proc.ts';
import { readZip } from '../helpers/zip.ts';
import { eventId } from './util.ts';

test.describe('E14 persistence and restart', () => {
  test('URLs, metadata and analytics survive a restart over the same database and store', async () => {
    test.setTimeout(120_000);
    const env = { ...fixtureEnv('e2e-restart'), FORMROOM_IMPORT_ON_START: '1' };
    let app = await startProcess('src/server/index.ts', env, 3111);
    const before = await (await fetch(`${app.url}/api/assets/demo-crate`)).json();
    await fetch(`${app.url}/api/events/view`, { method: 'POST', headers: { 'content-type': 'application/json', origin: app.url }, body: JSON.stringify({ assetId: before.id, eventId: eventId() }) });
    await (await fetch(`${app.url}/download/${before.id}?format=glb&e=${eventId()}`)).arrayBuffer();
    await expect.poll(async () => (await (await fetch(`${app.url}/api/assets/demo-crate/counters`)).json()).downloads).toBe(1);
    await app.stop();

    app = await startProcess('src/server/index.ts', env, 3111);
    const after = await (await fetch(`${app.url}/api/assets/demo-crate`)).json();
    expect(after.id).toBe(before.id);
    expect(after.slug).toBe(before.slug);
    expect(after.formats).toEqual(before.formats);
    expect(after.counters).toEqual({ views: 1, downloads: 1 });
    expect(app.output()).toContain('13 unchanged');
    await app.stop();
  });
});

test.describe('E15/E16 production-like delivery', () => {
  test.skip(!fs.existsSync(path.join(APP_ROOT, 'dist/server.js')), 'run `npm run build` first');
  test('optimized build serves previews lazily and streams real packages with ranges', async ({ browser }, info) => {
    test.setTimeout(180_000);
    const env = { ...fixtureEnv('e2e-prod'), NODE_ENV: 'production', FORMROOM_SHOW_LOCAL: '0', FORMROOM_TEST_HOOKS: '0' };
    const imp = await runToEnd('dist/import.js', env);
    expect(imp.code, imp.out).toBe(0);
    const app = await startProcess('dist/server.js', env, 3120);
    try {
      // Separate context = a different visitor with no access to the source folders; only HTTP.
      const ctx = await browser.newContext({ acceptDownloads: true });
      const page = await ctx.newPage();
      const urls: string[] = [];
      page.on('request', (r) => urls.push(r.url()));
      await page.goto(`${app.url}/library`);
      expect(urls.filter((u) => /\/download\/|\.zip|\/media\/v\//.test(u))).toEqual([]);
      await page.goto(`${app.url}/`);
      expect(urls.filter((u) => /\/download\/|\.zip/.test(u))).toEqual([]);
      urls.length = 0;
      await page.goto(`${app.url}/assets/large-terrain`);
      await page.waitForFunction(() => document.querySelector<HTMLElement>('#viewer')?.dataset.state === 'ready', undefined, { timeout: 90_000 });
      expect(urls.some((u) => u.includes('/media/v/') && u.endsWith('.glb'))).toBeTruthy();
      expect(urls.filter((u) => /\/download\//.test(u) || u.endsWith('.zip'))).toEqual([]);

      const dlp = page.waitForEvent('download');
      await page.getByRole('button', { name: /Download with textures/ }).click();
      const dl = await dlp;
      expect(dl.suggestedFilename()).toBe('large-terrain-glb.zip');
      const file = info.outputPath('large.zip');
      await dl.saveAs(file);
      const size = fs.statSync(file).size;
      expect(size).toBeGreaterThan(5_000_000);
      const zip = await readZip(file);
      expect(zip.get('large-terrain-glb/large_terrain.glb')!.toString('latin1', 0, 4)).toBe('glTF');
      await expect.poll(async () => (await (await fetch(`${app.url}/api/assets/large-terrain/counters`)).json()).downloads).toBe(1);

      // Range support on the package endpoint.
      const id = (await (await fetch(`${app.url}/api/assets/large-terrain`)).json()).id;
      const r = await fetch(`${app.url}/download/${id}?format=glb&e=${eventId()}`, { headers: { Range: 'bytes=0-1023' } });
      expect(r.status).toBe(206);
      expect(r.headers.get('content-range')).toBe(`bytes 0-1023/${size}`);
      expect((await r.arrayBuffer()).byteLength).toBe(1024);

      // E16: texture package from the web endpoint, single download event.
      const before = (await (await fetch(`${app.url}/api/assets/demo-crate/counters`)).json()).downloads;
      await page.goto(`${app.url}/assets/demo-crate`);
      const d2 = page.waitForEvent('download');
      await page.getByRole('button', { name: /Download with textures/ }).click();
      const pkg = await d2;
      expect(pkg.suggestedFilename()).toBe('demo-crate-glb.zip');
      const f2 = info.outputPath('crate.zip');
      await pkg.saveAs(f2);
      expect([...(await readZip(f2)).keys()]).toContain('demo-crate-glb/textures/00_checker_basecolor.png');
      await expect.poll(async () => (await (await fetch(`${app.url}/api/assets/demo-crate/counters`)).json()).downloads).toBe(before + 1);
      await new Promise((res) => setTimeout(res, 500));
      expect((await (await fetch(`${app.url}/api/assets/demo-crate/counters`)).json()).downloads).toBe(before + 1);

      // Production mode hides rights-unknown (local-only) assets entirely.
      expect((await fetch(`${app.url}/assets/secret-seedling`)).status).toBe(404);
      test.info().annotations.push({ type: 'outstanding', description: 'HTTPS on a deployed URL not checked: no deployment was authorized. Run with a deployed URL to complete E16.' });
      await ctx.close();
    } finally {
      await app.stop();
    }
  });
});
