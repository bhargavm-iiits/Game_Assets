import path from 'node:path';
import { test, expect } from '@playwright/test';
import { readZip } from '../helpers/zip.ts';
import { CHECKER } from '../fixtures/make-fixtures.ts';
import { assetInfo } from './util.ts';

test.describe('E07 anonymous download @mobile', () => {
  test('fresh visitor downloads the glTF texture package and it resolves', async ({ browser }, info) => {
    const ctx = await browser.newContext({ acceptDownloads: true });
    expect(await ctx.cookies()).toEqual([]);
    const page = await ctx.newPage();
    await page.goto('/assets/demo-crate');
    await page.selectOption('#format', 'gltf');
    const dlPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: /Download with textures/ }).click();
    const dl = await dlPromise;
    expect(dl.suggestedFilename()).toBe('demo-crate-gltf.zip');
    const file = info.outputPath('demo-crate-gltf.zip');
    await dl.saveAs(file);
    const zip = await readZip(file);
    const gltf = JSON.parse(zip.get('demo-crate-gltf/Demo_Crate.gltf')!.toString());
    for (const uri of [...gltf.buffers.map((b: { uri: string }) => b.uri), ...gltf.images.map((i: { uri: string }) => i.uri)]) {
      expect(zip.has(path.posix.join('demo-crate-gltf', uri)), `${uri} resolves`).toBeTruthy();
    }
    expect(zip.get('demo-crate-gltf/textures/demo_crate_basecolor.png')!.equals(CHECKER)).toBeTruthy();
    expect(zip.get('demo-crate-gltf/CREDITS.txt')!.toString()).toContain('Credits: Formroom test fixtures');
    await ctx.close();
  });

  test('headers, content type and ZIP signature of the default GLB package', async ({ request }) => {
    const a = await assetInfo(request, 'demo-crate');
    const r = await request.get(`/download/${a.id}?format=glb`);
    expect(r.status()).toBe(200);
    expect(r.headers()['content-type']).toBe('application/zip');
    expect(r.headers()['content-disposition']).toContain('filename="demo-crate-glb.zip"');
    const body = await r.body();
    expect(body.readUInt32LE(0)).toBe(0x04034b50);
  });
});

test.describe('E08 format rules', () => {
  test('unavailable formats cannot be selected; STL explains textures; choice changes the package', async ({ page }, info) => {
    await page.goto('/assets/demo-crate');
    for (const f of ['fbx', 'obj', 'usdz']) await expect(page.locator(`#format option[value=${f}]`)).toHaveCount(0);
    await expect(page.locator('#format option')).toHaveText([/^GLB/, /^glTF/, /^STL/]);
    await page.selectOption('#format', 'stl');
    await expect(page.locator('#format-note')).toContainText('geometry only');
    const dlPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: /Download with textures/ }).click();
    const dl = await dlPromise;
    expect(dl.suggestedFilename()).toBe('demo-crate-stl.zip');
    const file = info.outputPath('stl.zip');
    await dl.saveAs(file);
    const names = [...(await readZip(file)).keys()].sort();
    expect(names).toEqual(['demo-crate-stl/CREDITS.txt', 'demo-crate-stl/Demo_Crate.stl', 'demo-crate-stl/README.txt']);
    await page.selectOption('#format', 'glb');
    const dl2 = page.waitForEvent('download');
    await page.getByRole('button', { name: /Download with textures/ }).click();
    expect((await dl2).suggestedFilename()).toBe('demo-crate-glb.zip');
  });

  test('a disabled format cannot be forced through the URL', async ({ request }) => {
    const a = await assetInfo(request, 'demo-crate');
    const r = await request.get(`/download/${a.id}?format=obj`);
    expect(r.status()).toBe(409);
    expect(await r.text()).toContain('Package unavailable');
  });
});

test.describe('E09 gallery and direct links', () => {
  test('shared URL opens in another context; All assets; unknown slug; unavailable package', async ({ page, browser, request }) => {
    await page.goto('/assets/watering-can');
    const url = page.url();
    const other = await browser.newContext();
    const p2 = await other.newPage();
    await p2.goto(url);
    await expect(p2.locator('h1')).toHaveText('Watering Can');
    await other.close();

    await page.getByRole('link', { name: /All assets/ }).click();
    await expect(page).toHaveURL(/\/library$/);
    await expect(page.locator('h1')).toHaveText('All assets');

    const r = await page.goto('/assets/no-such-asset');
    expect(r!.status()).toBe(404);
    await expect(page.locator('h1')).toHaveText('Asset not found');
    await page.getByRole('link', { name: /All assets/ }).last().click();
    await expect(page).toHaveURL(/\/library$/);

    const secret = await assetInfo(request, 'secret-seedling');
    const r2 = await page.goto(`/download/${secret.id}?format=glb`);
    expect(r2!.status()).toBe(409);
    await expect(page.locator('h1')).toContainText('package unavailable');
    await page.getByRole('link', { name: /Back to Secret Seedling/ }).click();
    await expect(page).toHaveURL(/secret-seedling$/);
  });
});