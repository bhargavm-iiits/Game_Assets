import { test, expect, type Page } from '@playwright/test';
import { assetInfo, counters, login, eventId, OWNER_PASSWORD } from './util.ts';

async function dashboardRow(page: Page, slug: string, query = ''): Promise<{ views: number; unique: number; downloads: number }> {
  await page.goto(`/admin/analytics${query}`);
  const row = page.locator(`#asset-table tr[data-asset="${slug}"] td.num`);
  const [views, unique, downloads] = (await row.allTextContents()).map((s) => Number(s.replace(/,/g, '')));
  return { views, unique, downloads };
}

test.describe('E10 analytics funnel', () => {
  test('view and download counts match publicly and privately; unique-viewer semantics', async ({ browser, request }) => {
    const slug = 'analytics-pot';
    expect(await counters(request, slug)).toEqual({ views: 0, downloads: 0 });
    const ownerCtx = await browser.newContext();
    const owner = await ownerCtx.newPage();
    await login(owner);
    expect(await dashboardRow(owner, slug)).toEqual({ views: 0, unique: 0, downloads: 0 });

    const visitorA = await browser.newContext();
    const a = await visitorA.newPage();
    await a.goto(`/assets/${slug}`);
    await expect(a.locator('#view-count')).toHaveText('1 view');
    const dl = a.waitForEvent('download');
    await a.getByRole('button', { name: /Download with textures/ }).click();
    await (await dl).path();
    await expect.poll(() => counters(request, slug)).toEqual({ views: 1, downloads: 1 });
    await a.reload();
    await expect(a.locator('#download-count')).toHaveText('1 download');
    await expect(a.locator('#view-count')).toHaveText('2 views');

    const visitorB = await browser.newContext();
    const b = await visitorB.newPage();
    await b.goto(`/assets/${slug}`);
    await expect(b.locator('#view-count')).toHaveText('3 views');

    expect(await dashboardRow(owner, slug)).toEqual({ views: 3, unique: 2, downloads: 1 });
    const today = new Date().toISOString().slice(0, 10);
    expect(await dashboardRow(owner, slug, `?from=${today}&to=${today}`)).toEqual({ views: 3, unique: 2, downloads: 1 });
    expect(await dashboardRow(owner, slug, '?from=2099-01-01')).toEqual({ views: 0, unique: 0, downloads: 0 });
    const info = await assetInfo(request, slug);
    await owner.goto(`/admin/analytics?collection=fixtures&asset=${info.id}`);
    await expect(owner.locator('#total-views')).toHaveText('3');
    await expect(owner.locator('#total-unique')).toHaveText('2');
    await expect(owner.locator('#total-downloads')).toHaveText('1');
    await owner.goto('/admin/analytics?collection=uploads-nothing');
    await expect(owner.locator('#total-views')).toHaveText('0');
    for (const c of [ownerCtx, visitorA, visitorB]) await c.close();
  });
});

test.describe('E11 download event integrity', () => {
  test('HEAD, aborted transfers and retries with the same event id do not inflate counts', async ({ request, baseURL }) => {
    const slug = 'integrity-pail';
    const { id } = await assetInfo(request, slug);
    const url = (e: string, extra = '') => `${baseURL}/download/${id}?format=glb&e=${e}${extra}`;

    const head = await request.head(url(eventId()));
    expect(head.status()).toBe(200);

    // Abort a throttled transfer after the first chunk.
    const ac = new AbortController();
    const res = await fetch(url(eventId(), '&slow=1'), { signal: ac.signal });
    const reader = res.body!.getReader();
    await reader.read();
    ac.abort();
    await new Promise((r) => setTimeout(r, 800));
    expect((await counters(request, slug)).downloads).toBe(0);

    // Range retry of one logical download: first part does not count, final part counts once, full retry does not re-count.
    const e2 = eventId();
    const size = Number((await request.head(url(e2))).headers()['content-length']);
    const p1 = await request.get(url(e2), { headers: { Range: 'bytes=0-99' } });
    expect(p1.status()).toBe(206);
    expect((await counters(request, slug)).downloads).toBe(0);
    const p2 = await request.get(url(e2), { headers: { Range: 'bytes=100-' } });
    expect(p2.status()).toBe(206);
    expect((await p1.body()).length + (await p2.body()).length).toBe(size);
    await expect.poll(async () => (await counters(request, slug)).downloads).toBe(1);
    await request.get(url(e2));
    await request.get(url(e2));
    expect((await counters(request, slug)).downloads).toBe(1);

    // A separate deliberate download increments once.
    await request.get(url(eventId()));
    await expect.poll(async () => (await counters(request, slug)).downloads).toBe(2);

    // Concurrent duplicates against the persistent store.
    const e4 = eventId();
    await Promise.all(Array.from({ length: 12 }, () => fetch(url(e4)).then((r) => r.arrayBuffer())));
    await expect.poll(async () => (await counters(request, slug)).downloads).toBe(3);
    await new Promise((r) => setTimeout(r, 500));
    expect((await counters(request, slug)).downloads).toBe(3);
  });

  test('view events are idempotent too', async ({ request }) => {
    const { id } = await assetInfo(request, 'watering-can');
    const before = (await counters(request, 'watering-can')).views;
    const e = eventId();
    await Promise.all(Array.from({ length: 8 }, () => request.post('/api/events/view', { data: { assetId: id, eventId: e } })));
    expect((await counters(request, 'watering-can')).views).toBe(before + 1);
  });
});

test.describe('E12 owner and rights boundaries', () => {
  test('visitors cannot reach private analytics; login and logout work', async ({ page, request }) => {
    await page.goto('/admin/analytics');
    await expect(page).toHaveURL(/\/admin\/login/);
    expect((await request.get('/api/analytics')).status()).toBe(401);
    expect((await request.get('/admin/assets', { maxRedirects: 0 })).status()).toBe(303);
    expect((await request.post('/admin/api/uploads', { multipart: { title: 'x' } })).status()).toBe(401);

    await login(page, 'wrong-password');
    await expect(page.getByRole('alert')).toContainText('not correct');
    await login(page, OWNER_PASSWORD);
    await expect(page).toHaveURL(/\/admin\/analytics/);
    await expect(page.locator('h1')).toHaveText('Analytics');
    await expect(page.locator('#asset-table tbody tr').first()).toBeVisible();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.goto('/admin/analytics');
    await expect(page).toHaveURL(/\/admin\/login/);
  });

  test('only redistributable published assets expose package options', async ({ page, request }) => {
    const secret = await assetInfo(request, 'secret-seedling');
    expect(secret.formats.every((f) => !f.available)).toBeTruthy();
    await page.goto('/assets/secret-seedling');
    await expect(page.getByRole('button', { name: /Download with textures/ })).toBeDisabled();
    await expect(page.locator('#download-unavailable')).toContainText('license');
    expect((await request.get(`/download/${secret.id}?format=glb`)).status()).toBe(409);
    const crate = await assetInfo(request, 'demo-crate');
    expect(crate.formats.filter((f) => f.available).map((f) => f.format).sort()).toEqual(['glb', 'gltf', 'stl']);
  });
});