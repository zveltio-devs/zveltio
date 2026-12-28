/**
 * Someone who administers one unit of the installation: Studio shows them that
 * unit's figures and only the screens the engine lets them use. The menu used to
 * list fourteen that refused them, some as an empty list ("Bring your team in").
 * Which routes are theirs is the engine's answer, pinned in its harness.
 */
import { expect, test } from '@playwright/test';
import { openAdminWindow } from '../setup/admin-window.js';
import { E2E } from '../setup/env.js';

const PASSWORD = 'Invitee-4821-pw';

test("a unit's administrator gets the unit's screens and no other", async ({ page, request }) => {
  test.setTimeout(120_000);
  const slug = `unit-${Date.now()}`;
  const email = `${slug}@test.invalid`;
  await request.post('/api/auth/sign-in/email', {
    data: { email: E2E.admin.email, password: E2E.admin.password },
  });
  await openAdminWindow(request);
  const made = await request.post('/api/tenants', {
    data: { name: 'Alfa', slug, admin_user_email: E2E.admin.email },
  });
  expect(made.status(), await made.text()).toBe(201);
  const invited = await request.post('/api/users/invite', {
    headers: { 'x-tenant-slug': slug },
    data: { email, name: 'Ana', role: 'admin' },
  });
  expect(invited.status(), await invited.text()).toBe(201);
  const token = new URL((await invited.json()).invite_url).searchParams.get('token');
  const accepted = await request.post('/api/invitations/accept', {
    data: { token, password: PASSWORD, name: 'Ana' },
  });
  expect(accepted.status(), await accepted.text()).toBe(201);

  await page.goto('/admin/login/');
  await page.locator('#login-email').fill(email);
  await page.locator('#login-password').fill(PASSWORD);
  await page
    .getByRole('button', { name: /sign in$/i })
    .first()
    .click();

  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible();
  // Ana, and the installation's administrator who made the unit.
  await expect(main.locator('dl > div').first()).toHaveText(/Members\s*2/);
  const menu = page.getByRole('navigation', { name: 'Primary' });
  await expect(menu.getByRole('link', { name: 'API Keys' })).toBeVisible();
  for (const name of ['Users', 'Permissions', 'Tenants', 'Backup', 'Marketplace']) {
    await expect(menu.getByRole('link', { name, exact: true })).toHaveCount(0);
  }

  // By a link somebody sent: whose screen it is, and nothing asked of the engine.
  await page.goto('/admin/users');
  await expect(main.getByText('This screen is for whoever administers')).toBeVisible();
  await expect(main.getByRole('button', { name: 'Invite user' })).toHaveCount(0);

  await page.goto('/admin/settings');
  await expect(main.getByLabel('Organization time zone')).toBeVisible();
  await expect(main.getByLabel('Application Name')).toHaveCount(0);
  await main.getByRole('button', { name: 'Branding' }).click();
  await expect(main.getByRole('button', { name: 'Save theme' })).toBeVisible();
  await expect(main.locator('#theme-target')).toHaveCount(0);
  if (process.env.SHOT_DIR) {
    await page.goto('/admin/');
    await expect(main.locator('dl')).toBeVisible();
    await page.screenshot({ path: `${process.env.SHOT_DIR}/unit-home.png` });
  }
});
