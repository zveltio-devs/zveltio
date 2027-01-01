/**
 * A member adds a passkey in the App, signs out, and signs in with it: the
 * browser's own ceremony, through Chromium's virtual authenticator, against the
 * engine's real endpoints.
 */
import { expect, test } from '@playwright/test';

test('a passkey added in the App signs its owner in', async ({ page }) => {
  test.setTimeout(60_000);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });

  const email = `passkey-${Date.now()}@test.invalid`;
  const password = 'Quiet-harbor-41!';
  const made = await page.request.post('/api/auth/sign-up/email', {
    data: { email, password, name: 'Ana' },
  });
  expect(made.ok(), await made.text()).toBe(true);
  await page.context().clearCookies();

  await page.goto('/auth/login?returnTo=%2Fapp%2Faccount', { waitUntil: 'domcontentloaded' });
  await page.locator('input[type=email]').fill(email);
  await page.locator('input[type=password]').fill(password);
  await page.locator('form button[type=submit]').click();
  await page.waitForURL(/\/app\/account$/);

  await page.getByRole('button', { name: 'Add passkey' }).click();
  await page.getByLabel(/^Name, such as/).fill('Kitchen tablet');
  const form = page.locator('form', { has: page.getByLabel(/^Name, such as/) });
  await form.getByLabel('Password').fill(password);
  await form.getByRole('button', { name: 'Add passkey' }).click();
  await expect(page.getByText('Kitchen tablet')).toBeVisible();

  await page.context().clearCookies();
  await page.goto('/auth/login?returnTo=%2Fapp%2Faccount', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Sign in with passkey' }).click();
  await page.waitForURL(/\/app\/account$/);
  await expect(page.getByText('Kitchen tablet')).toBeVisible();

  // Confirmed with the passkey itself, in the step-up dialog.
  await page.getByRole('button', { name: 'Delete passkey' }).click();
  await page.getByRole('button', { name: 'Delete passkey' }).click();
  await page.getByRole('button', { name: 'Use passkey' }).click();
  await expect(page.getByText('No passkeys yet.')).toBeVisible();
});
