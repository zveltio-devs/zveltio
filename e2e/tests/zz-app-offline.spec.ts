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

test('someone else signing in has a workspace of their own', async ({ page, context }) => {
  test.setTimeout(240_000);
  const other = {
    name: 'Second Person',
    email: `offline-second-${Date.now()}@test.invalid`,
    password: 'Sec0nd-Pers0n-Passw0rd!',
  };
  const signIn = async (who: { email: string; password: string }) => {
    await page.locator('input[type=email]').fill(who.email);
    await page.locator('input[type=password]').fill(who.password);
    await page.locator('form button[type=submit]').click();
    await page.waitForURL(/\/app/);
  };
  const kept = () =>
    page.evaluate(async () => {
      const answers = await caches.open('zveltio-answers');
      const bodies = (await answers.matchAll()).map((r) => r.text());
      return (await Promise.all(bodies)).join('\n');
    });

  const made = await context.request.post('/api/auth/sign-up/email', { data: other });
  expect(made.ok(), await made.text()).toBe(true);
  await context.clearCookies();

  await page.goto('/app/account', { waitUntil: 'domcontentloaded' });
  await page.waitForURL(/\/auth\/login/);
  await signIn(E2E.admin);
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.goto('/app/account');
  await expect.poll(kept).toContain(E2E.admin.email);

  // The session ends without "Sign out", and the sign-in page is opened directly.
  await context.clearCookies();
  await page.goto('/auth/login');
  await signIn(other);
  expect(await kept()).not.toContain(E2E.admin.email);

  await page.goto('/app/account');
  await expect.poll(kept).toContain(other.email);
  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('body')).toContainText(other.email);
  await expect(page.locator('body')).not.toContainText(E2E.admin.email);
  await context.setOffline(false);
});

test('a sign-in that returns straight to the workspace starts it afresh', async ({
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
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    // What another person left: an answer, and their name on the browser.
    const left = new Response('{"left":"behind"}');
    await (await caches.open('zveltio-answers')).put('/api/data/left_behind', left);
    localStorage.setItem('zveltio.workspaceOwner', 'someone-else');
  });

  // As single sign-on and an e-mailed link do: a full load, no sign-in form.
  await page.goto('/app/account');
  // Asked until it is gone, and first: the sign-in above kept the same two answers.
  await expect
    .poll(() => page.evaluate(async () => !!(await caches.match('/api/data/left_behind'))))
    .toBe(false);
  // The browser is theirs only once the name is changed, after what was kept is deleted. The
  // answers read before that can be here already; without a connection the change would start
  // again and delete them.
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('zveltio.workspaceOwner')))
    .not.toBe('someone-else');
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const keys = await (await caches.open('zveltio-answers')).keys();
        return keys.map((k) => new URL(k.url).pathname);
      }),
    )
    .toEqual(expect.arrayContaining(['/api/me', '/api/tenants/me']));

  // And the workspace still opens for the person now here.
  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('body')).toContainText(E2E.admin.email);
  await context.setOffline(false);
});

test('one sign-in is enough: the workspace opens without a connection right after it', async ({
  page,
  context,
}) => {
  await page.goto('/app/account', { waitUntil: 'domcontentloaded' });
  await page.waitForURL(/\/auth\/login/);
  await page.locator('input[type=email]').fill(E2E.admin.email);
  await page.locator('input[type=password]').fill(E2E.admin.password);
  await page.locator('form button[type=submit]').click();
  await page.waitForURL(/\/app\/account$/);
  // No second load here: that is what made the other tests pass while this did not.
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const keys = await (await caches.open('zveltio-answers')).keys();
        return keys.map((k) => new URL(k.url).pathname);
      }),
    )
    .toEqual(expect.arrayContaining(['/api/me', '/api/tenants/me', '/api/data']));

  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('body')).toContainText(E2E.admin.email);
  await context.setOffline(false);
});
