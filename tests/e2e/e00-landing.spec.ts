import { test, expect } from '@playwright/test';
import { waitViewer } from './util.ts';

test.describe('Landing page @mobile', () => {
  test('live specimen, picker, crop index and search lead into the library', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto('/');
    await expect(page.locator('h1')).toHaveText('A herbarium of diseased crops you can turn in your hand.');
    expect(await waitViewer(page)).toBe('ready');
    await expect(page.locator('#specimen-label .label-name')).toHaveText('Corn Common Rust');
    await expect(page.locator('#specimen-label .label-latin i')).toHaveText('Puccinia sorghi');
    await expect(page.locator('#specimen-label .label-formats span')).toHaveText(['GLB']);

    // Picker lists only specimens that exist; switching loads the other model.
    await expect(page.locator('.specimen-pick')).toHaveCount(3);
    const before = await page.locator('#viewer').getAttribute('data-model-url');
    await page.getByRole('button', { name: 'Corn Smut' }).click();
    await expect(page.getByRole('button', { name: 'Corn Smut' })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#specimen-label .label-latin i')).toHaveText('Ustilago maydis');
    expect(await page.locator('#viewer').getAttribute('data-model-url')).not.toBe(before);
    expect(await waitViewer(page)).toBe('ready');
    await expect(page.locator('#viewer canvas')).toHaveCount(1);

    // Crop index counts match what the library shows; crops with no models are hidden.
    await expect(page.locator('.crop-index .crop-name')).toHaveText(['Corn', 'Lab equipment and tools']);
    await expect(page.locator('.crop-index li').first().locator('.crop-count')).toHaveText('5');
    await page.locator('.crop-index a').first().click();
    await expect(page).toHaveURL(/\/library\?q=Corn$/);
    await expect(page.locator('.card')).toHaveCount(5);

    // Hero search goes to the library; old /?q= links redirect there.
    await page.goto('/');
    await page.getByLabel('Find a crop or disease').fill('rust');
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await expect(page).toHaveURL(/\/library\?q=rust$/);
    await expect(page.locator('.card-title').first()).toHaveText('Corn Common Rust');
    await page.goto('/?q=corn');
    await expect(page).toHaveURL(/\/library\?q=corn$/);
    expect(errors).toEqual([]);
  });
});