import path from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { TMP } from '../helpers/env.ts';
import { readZip } from '../helpers/zip.ts';
import { login, waitViewer } from './util.ts';

const FX = path.join(TMP, 'e2e-3101/fixtures');
const crateFiles = {
  model: path.join(FX, 'models/crate/Demo_Crate.gltf'),
  companions: [path.join(FX, 'models/crate/Demo_Crate.bin'), path.join(FX, 'images/crate/textures/demo_crate_basecolor.png')],
};

async function upload(page: Page, o: { model: string; companions?: string[]; title: string; redistributable?: boolean; open?: boolean }): Promise<void> {
  if (o.open !== false) await page.locator('#upload-panel > summary').click();
  await page.setInputFiles('#up-model', o.model);
  if (o.companions) await page.setInputFiles('#up-companions', o.companions);
  await page.fill('#up-title', o.title);
  await page.fill('#up-collection', 'Uploads');
  await page.fill('#up-license', 'CC0-1.0');
  await page.fill('#up-credits', 'Formroom owner (test)');
  if (o.redistributable !== false) await page.check('input[name=redistributable]');
  await page.locator('#upload-form button[type=submit]').click();
}

test.describe.serial('E17/E18 owner uploads', () => {
  let manageUrl = '';

  test('E17 upload to publication', async ({ page, browser }) => {
    test.setTimeout(120_000);
    await login(page);
    await page.goto('/admin/assets');
    await upload(page, { ...crateFiles, title: 'Watering Can Spout' });
    await expect(page.locator('#upload-progress')).toHaveAttribute('value', '100');
    await expect(page.locator('#upload-status')).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
    await expect(page.locator('#upload-status')).toContainText('Ready for review');

    // Hidden before publication.
    const anon = await browser.newContext();
    const a = await anon.newPage();
    await a.goto('/?q=watering+can+spout');
    await expect(a.locator('.card')).toHaveCount(0);
    expect((await a.goto('/assets/watering-can-spout'))!.status()).toBe(404);

    const previewHref = (await page.getByRole('link', { name: 'Preview draft' }).getAttribute('href'))!;
    manageUrl = (await page.getByRole('link', { name: 'Review and publish' }).getAttribute('href'))!;
    await page.goto(previewHref);
    await expect(page.locator('.draft-note')).toContainText('Ready for review');
    expect(await waitViewer(page)).toBe('ready');
    await page.goto(manageUrl);
    await page.getByRole('button', { name: 'Publish' }).click();
    await expect(page.locator('#versions [data-status]').first()).toHaveText('Published');

    await a.goto('/');
    await a.getByRole('searchbox', { name: 'Search assets by name' }).fill('watering can spout');
    await a.getByRole('searchbox', { name: 'Search assets by name' }).press('Enter');
    await expect(a.locator('.card-title').first()).toHaveText('Watering Can Spout');
    await a.locator('.card a').first().click();
    expect(await waitViewer(a)).toBe('ready');
    await expect(a.locator('.related-card strong')).toContainText(['Watering Can']);
    await a.selectOption('#format', 'gltf');
    const dlp = a.waitForEvent('download');
    await a.getByRole('button', { name: /Download with textures/ }).click();
    const dl = await dlp;
    expect(dl.suggestedFilename()).toBe('watering-can-spout-gltf.zip');
    const file = test.info().outputPath('spout.zip');
    await dl.saveAs(file);
    const names = [...(await readZip(file)).keys()].sort();
    expect(names).toEqual([
      'watering-can-spout-gltf/CREDITS.txt', 'watering-can-spout-gltf/Demo_Crate.bin', 'watering-can-spout-gltf/Demo_Crate.gltf',
      'watering-can-spout-gltf/README.txt', 'watering-can-spout-gltf/textures/demo_crate_basecolor.png',
    ]);
    await anon.close();
  });

  test('E18 invalid upload, recoverable failure and retry, safe version update', async ({ page, request, browser }) => {
    test.setTimeout(150_000);
    await login(page);
    await page.goto('/admin/assets');
    // Unsupported declared format is rejected with a useful message.
    await upload(page, { model: path.join(FX, 'models/broken/greenhouse.blend'), title: 'Bad Greenhouse' });
    await expect(page.locator('#upload-status')).toContainText('Unsupported model format');
    // A truncated GLB is accepted for processing but fails validation.
    await page.goto('/admin/assets');
    await upload(page, { model: path.join(FX, 'models/broken/partial_tree.glb'), title: 'Partial Tree Upload' });
    await expect(page.locator('#upload-status')).toHaveAttribute('data-status', 'failed', { timeout: 30_000 });
    await expect(page.locator('#upload-status')).toContainText('Incomplete GLB');

    // Recoverable failure: three injected errors exhaust the bounded retries, then a manual retry succeeds.
    expect((await request.post('/api/test/fault', { data: { count: 3 } })).ok()).toBeTruthy();
    await page.goto('/admin/assets');
    await upload(page, { model: path.join(FX, 'models/garden/watering_can.glb'), title: 'Recovery Rake' });
    await expect(page.locator('#upload-status')).toHaveAttribute('data-status', 'failed', { timeout: 30_000 });
    await expect(page.locator('#upload-status')).toContainText('Injected');
    await page.getByRole('link', { name: 'Open asset' }).click();
    await page.getByRole('button', { name: 'Retry processing' }).click();
    await expect.poll(async () => { await page.reload(); return page.locator('#versions [data-status]').first().getAttribute('data-status'); }, { timeout: 30_000 }).toBe('ready');
    await page.getByRole('button', { name: 'Publish' }).click();
    await expect(page.locator('#versions [data-status]').first()).toHaveText('Published');
    await page.goto('/admin/assets');
    await expect(page.locator('#admin-assets tr', { hasText: 'Recovery Rake' })).toHaveCount(1);
    const rake = await (await request.get('/api/assets/recovery-rake')).json();
    expect(rake.formats.filter((f: { available: boolean }) => f.available).map((f: { format: string }) => f.format)).toEqual(['glb']);

    // Update a published asset: the live version keeps serving until the replacement is published.
    const spoutBefore = await (await request.get('/api/assets/watering-can-spout')).json();
    await page.goto(manageUrl);
    await page.locator('details.upload-panel > summary').click();
    await upload(page, { model: path.join(FX, 'models/garden/watering_can.glb'), title: 'Watering Can Spout', open: false });
    await expect(page.locator('#upload-status')).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
    const during = await (await request.get('/api/assets/watering-can-spout')).json();
    expect(during.preview.url).toBe(spoutBefore.preview.url);
    const anon = await browser.newContext();
    const ap = await anon.newPage();
    const r = await ap.request.get(`/download/${spoutBefore.id}?format=gltf`);
    expect(r.status()).toBe(200);
    await page.goto(manageUrl);
    await page.getByRole('button', { name: 'Publish' }).click();
    await expect(page.locator('#versions [data-status]').first()).toHaveText('Published');
    const after = await (await request.get('/api/assets/watering-can-spout')).json();
    expect(after.preview.url).not.toBe(spoutBefore.preview.url);
    expect(after.formats.filter((f: { available: boolean }) => f.available).map((f: { format: string }) => f.format)).toEqual(['glb']);
    await anon.close();
  });
});