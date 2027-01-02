import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { totpCode } from '../../packages/engine/src/testing/step-up.js';
import { E2E } from '../setup/env';

/**
 * The first quarter of an hour with a new instance, on the screens: the wizard,
 * what everyone may do, a colleague invited, the colleague at work, then blocked
 * and let back in, each with a fresh proof.
 *
 * Every other journey opens the configuration window behind the screen
 * (admin-window.ts), so none of them saw that the first collection of a new
 * administrator was refused with a sentence and no way on.
 */
const sql = (text: string) =>
  execFileSync('psql', [E2E.dbUrl, '-qv', 'ON_ERROR_STOP=1', '-c', text], { stdio: 'pipe' });

/** An administrator with no passkey and no authenticator app, as after an installation. */
function forgetFactors() {
  sql(`DELETE FROM passkey; DELETE FROM "twoFactor"; UPDATE "user" SET "twoFactorEnabled" = false`);
  rmSync(E2E.adminPasskeyFile, { force: true });
}
test.beforeAll(forgetFactors);
test.afterAll(forgetFactors);

test('a new administrator sets up a collection, and an invited colleague works in it', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const context = await browser.newContext({ baseURL: E2E.baseURL, locale: 'en-US' });
  const page = await context.newPage();
  await page.goto('/admin/login');
  await page.locator('input[type=email]').fill(E2E.admin.email);
  await page.locator('input[type=password]').fill(E2E.admin.password);
  await page.keyboard.press('Enter');
  await page.waitForURL((url) => !url.pathname.endsWith('/login'));

  // The wizard's first step needs a second factor, which is added right there.
  await page.goto('/admin/onboarding');
  await page.getByRole('button', { name: 'Get started' }).click();
  await page.locator('#col-label').fill('Lucrări în curs');
  await expect(page.locator('#col-name')).toHaveValue('lucrari_in_curs');
  await page.getByRole('button', { name: 'Create collection' }).click();
  const enroll = page.getByRole('dialog', { name: 'Protect your account first' });
  await enroll.getByRole('button', { name: 'Enable' }).click();
  await enroll.locator('#totp-password').fill(E2E.admin.password);
  await enroll.getByRole('button', { name: 'Enable' }).click();
  const secret = (await enroll.locator('code').innerText()).trim();
  const code = (step = 0) => totpCode(`otpauth://totp/x?secret=${secret}`, step);
  // A code is taken once: each proof uses one of the three the engine accepts now.
  const used = new Set([code()]);
  await enroll.locator('#totp-code').fill([...used][0]);
  await enroll.getByRole('button', { name: 'Confirm' }).click();
  await enroll.getByRole('button', { name: 'Done' }).click();
  await enroll.getByRole('button', { name: 'Continue' }).click();
  const confirm = page.getByRole('dialog', { name: 'Confirm it is you' });
  const prove = async () => {
    const next = [0, 1, -1].map(code).find((c) => !used.has(c)) as string;
    used.add(next);
    await confirm.getByRole('textbox').fill(next);
    await confirm.getByRole('button', { name: 'Verify code' }).click();
  };
  // Adding the factor confirmed the change that waited: nothing else is asked.
  await expect(page.locator('main').getByText('Lucrări în curs').first()).toBeVisible();

  // What every account may do has its place in the matrix.
  await page.goto('/admin/permissions');
  await page.getByRole('button', { name: 'member' }).click();
  const row = page.getByRole('row', { name: /Lucrări în curs/ });
  await row.getByRole('checkbox').nth(0).check();
  await row.getByRole('checkbox').nth(1).check();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Permissions saved')).toBeVisible();

  // No mail server yet: the link is on the screen, and leads to this instance.
  await page.goto('/admin/users');
  await page.getByRole('button', { name: 'Invite user' }).first().click();
  const invite = page.getByRole('dialog');
  const email = `first-${Date.now()}@test.invalid`;
  await invite.locator('input[type=email]').fill(email);
  await invite.getByRole('button', { name: /Send/ }).click();
  const link = page.getByRole('dialog').locator('input[readonly]');
  await expect(link).toHaveValue(new RegExp(`^${E2E.baseURL}/accept-invite\\?token=`));
  const url = await link.inputValue();

  const other = await browser.newContext({ baseURL: E2E.baseURL, locale: 'en-US' });
  const app = await other.newPage();
  await app.goto(url);
  await expect(app.locator('input[type=email]')).toHaveValue(email);
  for (const field of await app.locator('input[type=password]').all()) {
    await field.fill('Another-long-passphrase-7');
  }
  await app.locator('button[type=submit]').click();
  await app.waitForURL(/\/auth\/login/);
  await app.locator('input[type=email]').fill(email);
  await app.locator('input[type=password]').fill('Another-long-passphrase-7');
  await app.keyboard.press('Enter');
  await app.waitForURL(/\/app$/);
  await expect(app).toHaveTitle('Zveltio');
  await app
    .getByRole('navigation', { name: 'Data' })
    .getByRole('link', { name: 'Lucrări în curs' })
    .click();
  await app
    .getByRole('button', { name: 'New' })
    .or(app.getByRole('link', { name: 'New' }))
    .click();
  await expect(app.getByRole('textbox').first()).toBeVisible();

  // Blocked, the colleague is signed out and cannot come back in; unblocked, they can.
  await page.goto('/admin/users');
  await page.getByRole('button', { name: `Block ${email}` }).click();
  const block = page.getByRole('dialog', { name: 'Block user' });
  await block.getByRole('textbox').fill('Left the company');
  await block.getByRole('button', { name: 'Block' }).click();
  await prove();
  await expect(page.getByText(`${email} is blocked`)).toBeVisible();
  await app.goto('/app');
  await app.waitForURL(/\/auth\/login/);
  const signIn = async () => {
    await app.locator('input[type=email]').fill(email);
    await app.locator('input[type=password]').fill('Another-long-passphrase-7');
    await app.keyboard.press('Enter');
  };
  await signIn();
  await expect(app.getByRole('alert')).toBeVisible();
  await expect(app).toHaveURL(/\/auth\/login/);
  await page.getByRole('button', { name: `Unblock ${email}` }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Unblock' }).click();
  await prove();
  await expect(page.getByText(`${email} is unblocked`)).toBeVisible();
  await signIn();
  await app.waitForURL(/\/app$/);
  await other.close();
  await context.close();
});
