import { expect, test } from '@playwright/test';
import { E2E } from '../setup/env';
import { browserAvailable } from '../setup/browser-available';

/**
 * CRM's board in Studio: a deal is moved to Won from its card, which runs the
 * extension's own action, so the deal is closed today and leaves the board.
 *
 * Needs the engine to load `crm` (`EXTENSIONS_DIR` + `ZVELTIO_EXTENSIONS`).
 */
test('a deal is moved to Won on the board, and is closed today', async ({ page }) => {
  test.skip(!(await browserAvailable()), 'no browser here — see the warning above');
  const api = page.request;
  const signIn = await api.post('/api/auth/sign-in/email', {
    data: { email: E2E.admin.email, password: E2E.admin.password },
  });
  expect(signIn.ok(), await signIn.text()).toBe(true);
  // Locally a missing crm is a setup gap; CI clones the extensions on purpose.
  test.skip(
    (await api.get('/api/data/deals?limit=1')).status() === 404 && !process.env.CI,
    'crm not loaded — set EXTENSIONS_DIR + ZVELTIO_EXTENSIONS=masterdata,crm',
  );
  const title = `Montaj ${Date.now()}`;
  const made = await api.post('/api/data/deals', { data: { title, amount: 1500 } });
  expect(made.status(), await made.text()).toBe(201);
  const { id } = (await made.json()) as { id: string };

  await page.addInitScript(() => localStorage.setItem('zveltio-onboarding-done', '1'));
  await page.goto('/admin/crm');
  const card = page.getByTestId('view-board').getByRole('listitem').filter({ hasText: title });
  await expect(card).toBeVisible({ timeout: 20_000 });
  await card.getByRole('combobox').selectOption('won');
  await expect(card).toHaveCount(0);

  const deal = (await (await api.get(`/api/data/deals/${id}`)).json()) as {
    stage: string;
    closed_on: string | null;
  };
  expect(deal.stage).toBe('won');
  expect(deal.closed_on).toBeTruthy();
});
