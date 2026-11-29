import { test, expect } from '@playwright/test';
import { waitViewer } from './util.ts';

test.describe('E13 responsive and keyboard @mobile', () => {
  for (const pathName of ['/', '/library', '/assets/maize-plant', '/assets/demo-crate', '/assets/secret-seedling']) {
    test(`no horizontal overflow and usable controls on ${pathName}`, async ({ page }) => {
      await page.goto(pathName);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow).toBeLessThanOrEqual(0);
      await expect(page.getByRole('searchbox', { name: 'Search assets by name' })).toBeVisible();
      if (pathName.startsWith('/assets/')) {
        await expect(page.getByRole('button', { name: /Download with textures/ })).toBeVisible();
        await expect(page.getByLabel('Format')).toBeVisible();
        const stage = (await page.locator('#viewer').boundingBox())!;
        const related = (await page.locator('.related').boundingBox())!;
        expect(related.y).toBeGreaterThanOrEqual(stage.y + stage.height - 1);
        const info = (await page.locator('.asset-info').boundingBox())!;
        const vw = page.viewportSize()!.width;
        if (vw < 600) expect(info.y).toBeGreaterThan(stage.y); // stacked
        else expect(Math.abs(info.y + info.height / 2 - (stage.y + stage.height / 2))).toBeLessThan(stage.height); // side by side
      }
    });
  }

  test('focus order, labels and visible focus', async ({ page }) => {
    await page.goto('/assets/demo-crate');
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();
    const order: string[] = [];
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press('Tab');
      order.push(await page.evaluate(() => {
        const el = document.activeElement as HTMLElement;
        return el.id || el.getAttribute('aria-label') || el.textContent?.trim().slice(0, 30) || el.tagName;
      }));
    }
    const iSearch = order.indexOf('site-search');
    const iDownload = order.indexOf('download-btn');
    const iFormat = order.indexOf('format');
    expect(iSearch).toBeGreaterThanOrEqual(0);
    expect(iDownload).toBeGreaterThan(iSearch);
    expect(iFormat).toBeGreaterThan(iDownload);
    await page.locator('#site-search').focus();
    const outline = await page.locator('#site-search').evaluate((el) => getComputedStyle(el).outlineStyle);
    expect(outline).not.toBe('none');
    await expect(page.locator('#viewer .stage-canvas')).toHaveAttribute('aria-label', /arrow keys/);
  });

  test('loading and error states are announced', async ({ page }) => {
    await page.route('**/media/v/**', async (route) => {
      await new Promise((r) => setTimeout(r, 800));
      await route.continue();
    });
    await page.goto('/assets/watering-can');
    await expect(page.locator('#stage-status')).toHaveAttribute('role', 'status');
    await expect(page.locator('.stage-msg')).toContainText('Loading 3D preview');
    expect(await waitViewer(page)).toBe('ready');
    await page.unroute('**/media/v/**');
    await page.goto('/assets/unrenderable-sprout');
    expect(await waitViewer(page)).toBe('error');
    await expect(page.getByRole('status').filter({ hasText: 'could not be rendered' })).toBeVisible();
  });
});