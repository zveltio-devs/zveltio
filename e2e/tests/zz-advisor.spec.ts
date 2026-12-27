/**
 * The Advisor (ADR 0096): a collection a visitor may delete from shows on the
 * dashboard and on the Advisor's page, which leads to the repair; saying it is
 * meant takes it off the dashboard. The checks are pinned in the harness
 * (advisor.test.ts).
 */
import { expect, test } from '@playwright/test';
import { openAdminWindow } from '../setup/admin-window.js';
import { E2E } from '../setup/env.js';

test('the Advisor names what is open, and stops once it is accepted', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto('/admin/', { waitUntil: 'domcontentloaded' });
  await page.locator('input[type=email]').fill(E2E.admin.email);
  await page.locator('input[type=password]').fill(E2E.admin.password);
  await page.locator('form button[type=submit]').click();
  await page.waitForURL((url) => url.pathname.startsWith('/admin') && !/login/.test(url.pathname));
  await openAdminWindow(page.context());

  const send = (method: string, path: string, body: unknown) =>
    page.evaluate(
      async ([verb, p, b]) => {
        const r = await fetch(p as string, {
          method: verb as string,
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(b),
        });
        return { status: r.status, text: await r.text() };
      },
      [method, path, body] as const,
    );
  const name = `advisor_probe_${Date.now()}`;
  const policy = { subject: 'public', resource: name, action: 'delete' };
  const made = await send('POST', '/api/collections', {
    name,
    display_name: 'Advisor probe',
    adoptRules: true,
    fields: [{ name: 'title', type: 'text' }],
  });
  expect(made.status, made.text).toBeLessThan(300);
  await expect
    .poll(() => page.evaluate(async (n) => (await fetch(`/api/data/${n}`)).status, name), {
      timeout: 60_000,
    })
    .toBe(200);
  const granted = await send('POST', '/api/permissions/policies', policy);
  expect(granted.status, granted.text).toBeLessThan(300);

  await page.goto('/admin/advisor');
  await page.getByRole('button', { name: 'Check now' }).click();
  const finding = page.locator('section', { hasText: 'Visitors can change or delete records' });
  await expect(finding.getByText(name)).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('advisor.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(wide).toBeLessThanOrEqual(0);
  await page.screenshot({ path: test.info().outputPath('advisor-phone.png') });
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.goto('/admin/');
  const alarm = page.getByText('The Advisor found something critical');
  await expect(alarm).toBeVisible();
  await page.getByRole('alert').getByRole('link', { name: 'Advisor' }).click();
  await finding
    .locator('li', { hasText: name })
    .getByRole('button', { name: 'This is meant' })
    .click();
  await expect(finding.locator('li', { hasText: name }).getByText('Meant')).toBeVisible();
  await page.goto('/admin/');
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
  await expect(alarm).toBeHidden();
  await send('DELETE', '/api/permissions/policies', policy);
});
