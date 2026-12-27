/**
 * The workspace without a connection (ADR 0006 §6): it opens and shows the
 * records it showed last, and signing out leaves none of them in the browser.
 */
import { expect, test } from '@playwright/test';
import { openAdminWindow } from '../setup/admin-window.js';
import { E2E } from '../setup/env.js';

test.use({ serviceWorkers: 'allow' });

test('the workspace opens without a connection, and signing out forgets it', async ({
  page,
  context,
}) => {
  test.setTimeout(240_000);

  await page.goto('/app/account', { waitUntil: 'domcontentloaded' });
  await page.waitForURL(/\/auth\/login/);
  await page.locator('input[type=email]').fill(E2E.admin.email);
  await page.locator('input[type=password]').fill(E2E.admin.password);
  await page.locator('form button[type=submit]').click();
  await page.waitForURL(/\/app\/account$/);

  await openAdminWindow(context);
  const name = `offline_probe_${Date.now()}`;
  const created = await context.request.post('/api/collections', {
    data: { name, display_name: 'Offline probe', fields: [{ name: 'title', type: 'text' }] },
  });
  expect(created.ok(), await created.text()).toBe(true);
  await expect
    .poll(async () => (await context.request.get(`/api/data/${name}`)).status(), {
      timeout: 60_000,
    })
    .toBe(200);
  await context.request.post(`/api/data/${name}`, { data: { title: 'seen before' } });

  // The worker controls the pages that load after it has its files.
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.goto(`/app/data/${name}`);
  await expect(page.getByRole('link', { name: 'seen before' })).toBeVisible();
  // Kept after the page has its answer, so not at the same instant.
  await expect
    .poll(() =>
      page.evaluate(async (n) => {
        const keys = await (await caches.open('zveltio-answers')).keys();
        return keys.some((k) => new URL(k.url).pathname === `/api/data/${n}`);
      }, name),
    )
    .toBe(true);

  await context.setOffline(true);
  await page.reload();
  await expect(page.getByRole('link', { name: 'seen before' })).toBeVisible();
  await context.setOffline(false);

  await page.reload();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.waitForURL(/\/auth\/login/);
  expect(await page.evaluate(() => caches.has('zveltio-answers'))).toBe(false);
});
