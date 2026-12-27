/**
 * A flow that writes a record (ADR 0094), put together in Studio's editor: the
 * step, its collection and its value are chosen on screen, saved, run, and the
 * record is there. What the engine lets the role write is pinned in the harness
 * (flow-step-writes.test.ts).
 */
import { expect, test } from '@playwright/test';
import { openAdminWindow } from '../setup/admin-window.js';
import { E2E } from '../setup/env.js';

test('a flow built in the editor creates a record', async ({ page }) => {
  test.setTimeout(240_000);
  await page.goto('/admin/', { waitUntil: 'domcontentloaded' });
  await page.locator('input[type=email]').fill(E2E.admin.email);
  await page.locator('input[type=password]').fill(E2E.admin.password);
  await page.locator('form button[type=submit]').click();
  await page.waitForURL((url) => url.pathname.startsWith('/admin') && !/login/.test(url.pathname));
  await openAdminWindow(page.context());

  const post = (path: string, body: unknown) =>
    page.evaluate(
      async ([p, b]) => {
        const r = await fetch(p as string, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(b),
        });
        return { status: r.status, body: await r.json() };
      },
      [path, body] as const,
    );
  const titles = (collection: string) =>
    page.evaluate(async (n) => {
      const r = await fetch(`/api/data/${n}`, { credentials: 'include' });
      return r.ok
        ? ((await r.json()).records as { title: string }[]).map((x) => x.title)
        : r.status;
    }, collection);

  const name = `flow_probe_${Date.now()}`;
  const made = await post('/api/collections', {
    name,
    display_name: 'Flow probe',
    adoptRules: true,
    fields: [
      { name: 'title', type: 'text', required: true },
      { name: 'total', type: 'number' },
    ],
  });
  expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
  await expect.poll(() => titles(name), { timeout: 60_000 }).toEqual([]);

  const flow = await post('/api/flows', {
    name: 'Write a record',
    trigger: { type: 'manual' },
    run_as_role: 'tenant_admin',
    steps: [],
  });
  expect(flow.status, JSON.stringify(flow.body)).toBeLessThan(300);

  await page.goto(`/admin/flows/${flow.body.flow.id}`);
  await page.getByRole('button', { name: 'Add step' }).click();
  await page.getByRole('button', { name: 'Create a record' }).click();
  await page.getByLabel('Collection *').selectOption(name);
  await page.getByLabel('Title *').fill('Written by a flow');
  await page.getByLabel('Add a field').selectOption('total');
  await page.getByLabel('Total', { exact: true }).fill('12.5');
  await page.screenshot({ path: test.info().outputPath('editor.png') });
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Saved').first()).toBeVisible();

  await page.getByRole('button', { name: /^Run/ }).first().click();
  await expect.poll(() => titles(name), { timeout: 30_000 }).toEqual(['Written by a flow']);
});
