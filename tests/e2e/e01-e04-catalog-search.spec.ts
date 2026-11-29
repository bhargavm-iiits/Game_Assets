import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { fixtureEnv, REAL_VR_MODELS } from '../helpers/env.ts';
import { runToEnd } from '../helpers/proc.ts';
import { cardTitles, waitViewer, stageNum } from './util.ts';

test.describe('E01 catalog import', () => {
  test('imports fixtures, reports actionable skips, reimport is stable', async ({ page }) => {
    const env = fixtureEnv('e2e-e01');
    const first = await runToEnd('src/cli/import.ts', env);
    expect(first.code, first.out).toBe(0);
    expect(first.out).toContain('13 new');
    const report = JSON.parse(fs.readFileSync(path.join(env.FORMROOM_DATA_DIR, 'import-report.json'), 'utf8'));
    const reasons = report.skipped.map((s: { path: string; reason: string }) => `${s.path}: ${s.reason}`).join('\n');
    expect(reasons).toMatch(/partial_tree\.glb: Incomplete GLB/);
    expect(reasons).toMatch(/lfs_bush\.glb: Git LFS pointer/);
    expect(reasons).toMatch(/greenhouse\.blend: Unsupported format/);
    expect(reasons).toMatch(/hedge\.glb\.part: Incomplete download/);
    const crate = report.imported.find((i: { slug: string }) => i.slug === 'demo-crate');
    expect(crate.formats.sort()).toEqual(['glb', 'gltf', 'stl']);
    const second = await runToEnd('src/cli/import.ts', env);
    expect(second.out).toContain('0 new, 0 updated, 13 unchanged');
    const again = JSON.parse(fs.readFileSync(path.join(env.FORMROOM_DATA_DIR, 'import-report.json'), 'utf8'));
    expect(again.imported.map((i: { slug: string }) => i.slug).sort()).toEqual(report.imported.map((i: { slug: string }) => i.slug).sort());

    // The running fixture server shows the same catalog with previews and formats.
    await page.goto('/library');
    await expect(page.locator('#result-count')).toHaveText('13 of 13 assets');
    await expect(page.locator('.card', { hasText: 'Demo Crate' })).toContainText('Fixture Garden');
  });
});

test.describe('E02 real-model smoke', () => {
  test.skip(!fs.existsSync(REAL_VR_MODELS), 'real VR collection not present on this machine');
  test('maize plant GLB loads and frames; a related corn asset previews', async ({ page }) => {
    test.setTimeout(240_000);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const glb = page.waitForResponse((r) => r.url().includes('maize_corn_plant.glb') && r.status() === 200, { timeout: 120_000 });
    await page.goto('http://127.0.0.1:3102/assets/maize-plant');
    await expect(page.locator('h1')).toHaveText('Maize plant');
    await glb;
    expect(await waitViewer(page, 180_000)).toBe('ready');
    expect(await stageNum(page, 'distance')).toBeGreaterThan(0);
    await expect(page.locator('.related-card')).toHaveCount(3);
    await expect(page.locator('.related-card strong')).toHaveText(['Corn Common Rust', 'Corn Gray Leaf Spot', 'Corn Northern Leaf Blight']);
    await page.locator('.related-card').first().click();
    await expect(page).toHaveURL(/\/assets\/corn-common-rust$/);
    const state = await waitViewer(page, 180_000);
    expect(['ready', 'error']).toContain(state);
    if (state === 'error') await expect(page.locator('.stage-msg')).toContainText('download');
    expect(errors).toEqual([]);
  });
});

test.describe('E03 name search @mobile', () => {
  test('normalized matches, ranking, clear, no results, keyboard path', async ({ page }) => {
    await page.goto('/library');
    const total = await page.locator('#result-count').textContent();
    const search = page.getByRole('searchbox', { name: 'Search assets by name' });
    await search.fill('maize');
    await search.press('Enter');
    await expect(page).toHaveURL(/\?q=maize/);
    expect(await cardTitles(page)).toEqual(['Maize plant']);

    await search.fill('corn');
    await search.press('Enter');
    const corn = await cardTitles(page);
    expect(corn[0]).toBe('Maize plant');
    expect(corn.slice(1).sort()).toEqual(['Corn Common Rust', 'Corn Gray Leaf Spot', 'Corn Northern Leaf Blight', 'Corn Smut']);

    await page.getByRole('searchbox').fill('  CORN  ');
    await page.getByRole('searchbox').press('Enter');
    expect(await cardTitles(page)).toEqual(corn);

    await page.getByRole('link', { name: 'Clear search' }).click();
    await expect(page.locator('#result-count')).toHaveText(total!);

    await page.getByRole('searchbox').fill('xylophone');
    await page.getByRole('searchbox').press('Enter');
    await expect(page.getByRole('status').filter({ hasText: 'No assets match' })).toBeVisible();

    // Keyboard only: "/" focuses search, type, Enter, Tab to the first result, Enter.
    await page.goto('/library');
    await page.keyboard.press('/');
    await expect(page.getByRole('searchbox')).toBeFocused();
    await page.keyboard.type('corn gray');
    await page.keyboard.press('Enter');
    await page.waitForURL(/q=corn/);
    for (let i = 0; i < 15; i++) {
      await page.keyboard.press('Tab');
      if (await page.evaluate(() => !!document.activeElement?.closest('.card'))) break;
    }
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/assets\/corn-gray-leaf-spot$/);
  });
});

test.describe('E04 related assets @mobile', () => {
  test('maize shows the corn entries, excludes itself and unrelated, see-all works', async ({ page }) => {
    await page.goto('/assets/maize-plant');
    const cards = page.locator('.related-card strong');
    await expect(cards).toHaveText(['Corn Common Rust', 'Corn Gray Leaf Spot', 'Corn Northern Leaf Blight']);
    await expect(page.locator('.related')).not.toContainText('Maize plant');
    await expect(page.locator('.related')).not.toContainText('Watering Can');
    const seeAll = page.getByRole('link', { name: /See all related \(4\)/ });
    await expect(seeAll).toBeVisible();
    await seeAll.click();
    await expect(page.locator('.related-card strong')).toHaveText(['Corn Common Rust', 'Corn Gray Leaf Spot', 'Corn Northern Leaf Blight', 'Corn Smut']);
    await page.goBack();
    await page.locator('.related-card').first().click();
    await expect(page).toHaveURL(/\/assets\/corn-common-rust$/);
    await expect(page.locator('h1')).toHaveText('Corn Common Rust');
    const row = await page.locator('.related-card strong').allTextContents();
    expect(row).toEqual(['Corn Gray Leaf Spot', 'Corn Northern Leaf Blight', 'Corn Smut']);
    await page.getByRole('link', { name: /See all related/ }).click();
    const all = await page.locator('.related-card strong').allTextContents();
    expect(all).toContain('Maize plant');
    expect(all).not.toContain('Corn Common Rust');
    expect(all).not.toContain('Watering Can');
  });
});