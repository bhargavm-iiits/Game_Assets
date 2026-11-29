import { test, expect } from '@playwright/test';
import { CHECKER } from '../fixtures/make-fixtures.ts';
import { waitViewer, stageNum } from './util.ts';

test.describe('E05 viewer interaction', () => {
  test('rotate, zoom, reset and fullscreen change the real camera', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto('/assets/demo-crate');
    await expect(page.locator('#stage-status')).toBeAttached();
    expect(await waitViewer(page)).toBe('ready');
    await expect(page.locator('#viewer')).toHaveAttribute('data-auto-rotate', 'on');
    await page.getByRole('button', { name: 'Pause auto-rotate' }).click();
    await expect(page.locator('#viewer')).toHaveAttribute('data-auto-rotate', 'off');
    const d0 = await stageNum(page, 'initialDistance');
    const az0 = await stageNum(page, 'initialAzimuth');
    expect(d0).toBeGreaterThan(0);

    const box = (await page.locator('.stage-canvas canvas').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 160, box.y + box.height / 2, { steps: 8 });
    await page.mouse.up();
    await expect.poll(() => stageNum(page, 'azimuth')).not.toBeCloseTo(az0, 2);

    await page.getByRole('button', { name: 'Zoom in' }).click();
    await expect.poll(() => stageNum(page, 'distance')).toBeLessThan(d0 * 0.95);
    await page.getByRole('button', { name: 'Zoom out' }).click();
    await page.getByRole('button', { name: 'Zoom out' }).click();
    await expect.poll(() => stageNum(page, 'distance')).toBeGreaterThan(d0);

    // Keyboard equivalents on the focused stage.
    await page.locator('.stage-canvas').focus();
    const azK = await stageNum(page, 'azimuth');
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => stageNum(page, 'azimuth')).not.toBeCloseTo(azK, 3);

    await page.getByRole('button', { name: 'Reset view' }).click();
    await expect.poll(() => stageNum(page, 'distance')).toBeCloseTo(d0, 2);
    await expect.poll(() => stageNum(page, 'azimuth')).toBeCloseTo(az0, 2);

    await page.getByRole('button', { name: 'Fullscreen' }).click();
    await expect.poll(() => page.locator('#viewer').getAttribute('data-fullscreen')).toMatch(/native|fallback/);
    await page.getByRole('button', { name: 'Fullscreen' }).click();
    await expect.poll(() => page.locator('#viewer').getAttribute('data-fullscreen')).toBe('off');
    expect(errors).toEqual([]);
  });

  test('unrenderable preview shows a useful fallback; download still works', async ({ page }) => {
    await page.goto('/assets/unrenderable-sprout');
    expect(await waitViewer(page)).toBe('error');
    await expect(page.locator('.stage-msg')).toContainText('could not be rendered');
    const dl = page.waitForEvent('download');
    await page.getByRole('button', { name: /Download with textures/ }).click();
    expect((await dl).suggestedFilename()).toBe('unrenderable-sprout-glb.zip');
  });

  test('without WebGL the fallback and download controls stay usable', async ({ browser }) => {
    const ctx = await browser.newContext();
    await ctx.addInitScript(() => {
      (window as unknown as { __FORMROOM_NO_WEBGL: boolean }).__FORMROOM_NO_WEBGL = true;
    });
    const page = await ctx.newPage();
    await page.goto('/assets/demo-crate');
    expect(await waitViewer(page)).toBe('no-webgl');
    await expect(page.locator('.stage-msg')).toContainText('WebGL');
    await page.selectOption('#format', 'gltf');
    const dl = page.waitForEvent('download');
    await page.getByRole('button', { name: /Download with textures/ }).click();
    expect((await dl).suggestedFilename()).toBe('demo-crate-gltf.zip');
    await ctx.close();
  });

  test('the page works with JavaScript disabled', async ({ browser }) => {
    const ctx = await browser.newContext({ javaScriptEnabled: false });
    const page = await ctx.newPage();
    await page.goto('/assets/demo-crate');
    await expect(page.locator('h1')).toHaveText('Demo Crate');
    const dl = page.waitForEvent('download');
    await page.getByRole('button', { name: /Download with textures/ }).click();
    expect((await dl).suggestedFilename()).toBe('demo-crate-glb.zip');
    await ctx.close();
  });
});

test.describe('E06 texture preview', () => {
  test('shows the actual source map with an accurate label', async ({ page, request }) => {
    await page.goto('/assets/demo-crate');
    await page.locator('#textures summary').click();
    const img = page.locator('#textures img');
    await expect(img).toHaveCount(1);
    await expect(page.locator('#textures figcaption strong')).toHaveText('Base color');
    await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(64);
    const src = (await img.getAttribute('src'))!;
    const bytes = await (await request.get(src)).body();
    expect(bytes.equals(CHECKER)).toBeTruthy();
  });

  test('an asset without maps has an accurate empty state', async ({ page }) => {
    await page.goto('/assets/corn-smut');
    await page.locator('#textures summary').click();
    await expect(page.locator('#no-textures')).toHaveText('This model has no texture maps.');
  });
});