import { expect, type Page, type APIRequestContext } from '@playwright/test';

export const OWNER_PASSWORD = 'test-owner-pass';

export async function waitViewer(page: Page, timeout = 60_000): Promise<string> {
  await page.waitForFunction(() => ['ready', 'error', 'no-webgl', 'unavailable'].includes(document.querySelector<HTMLElement>('#viewer')?.dataset.state ?? ''), undefined, { timeout });
  return (await page.locator('#viewer').getAttribute('data-state')) ?? '';
}

export async function stageNum(page: Page, key: 'distance' | 'azimuth' | 'polar' | 'initialDistance' | 'initialAzimuth'): Promise<number> {
  return Number(await page.locator('#viewer').evaluate((el, k) => (el as HTMLElement).dataset[k], key));
}

export async function login(page: Page, password = OWNER_PASSWORD): Promise<void> {
  await page.goto('/admin/login');
  await page.fill('#password', password);
  await page.click('form button[type=submit]');
}

export async function assetInfo(request: APIRequestContext, slug: string): Promise<{ id: string; counters: { views: number; downloads: number }; preview: { url: string } | null; formats: { format: string; available: boolean }[]; related: { slug: string; title: string }[] }> {
  const r = await request.get(`/api/assets/${slug}`);
  expect(r.ok()).toBeTruthy();
  return r.json();
}

export async function counters(request: APIRequestContext, slug: string): Promise<{ views: number; downloads: number }> {
  return (await request.get(`/api/assets/${slug}/counters`)).json();
}

export async function cardTitles(page: Page): Promise<string[]> {
  return page.locator('.card-title').allTextContents();
}

export function eventId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}