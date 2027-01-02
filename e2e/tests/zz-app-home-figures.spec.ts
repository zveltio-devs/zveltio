/**
 * Figures on the App's home (ADR 0051): a view page an extension marks `home` is
 * drawn there from the aggregate route, as the signed-in user. The extension is
 * only its answer in `GET /api/extensions`; the collection, its records and the
 * numbers are the engine's.
 */
import { expect, test } from '@playwright/test';
import { openAdminWindow } from '../setup/admin-window.js';
import { E2E } from '../setup/env.js';

test('the home draws the charts of a page marked `home`', async ({ page }) => {
  test.setTimeout(240_000);
  const failures: string[] = [];
  page.on('pageerror', (e) => failures.push(e.message));

  const name = `chart_probe_${Date.now()}`;
  const chart = (rest: object) => ({ type: 'chart', collection: name, ...rest });
  const schema = {
    spec: 'zveltio.view/2',
    type: 'split',
    panes: [
      chart({
        title: 'By month',
        present: 'line',
        groupBy: 'day',
        bucket: 'month',
        values: [
          { aggregate: 'sum', field: 'total' },
          { aggregate: 'max', field: 'total' },
        ],
      }),
      chart({
        title: 'By state',
        present: 'bar',
        groupBy: 'state',
        values: [{ aggregate: 'count' }],
      }),
      chart({
        title: 'Shares',
        present: 'pie',
        groupBy: 'state',
        values: [{ aggregate: 'count' }],
      }),
    ],
  };
  await page.route('**/api/extensions?*', async (route) => {
    const answer = await (await route.fetch()).json();
    answer.extensions = [...(answer.extensions ?? []), 'probe'];
    answer.meta = [
      ...(answer.meta ?? []),
      {
        name: 'probe',
        displayName: 'Probe',
        studio: {
          pages: [{ path: '/admin/probe', label: 'Sales', render: 'schema', home: true, schema }],
        },
      },
    ];
    await route.fulfill({ json: answer });
  });

  await page.goto('/app/account', { waitUntil: 'domcontentloaded' });
  await page.locator('input[type=email]').fill(E2E.admin.email);
  await page.locator('input[type=password]').fill(E2E.admin.password);
  await page.locator('form button[type=submit]').click();
  await page.waitForURL(/\/app\/account$/);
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
        return r.status;
      },
      [path, body] as const,
    );
  expect(
    await post('/api/collections', {
      name,
      display_name: 'Sales probe',
      fields: [
        { name: 'day', type: 'date' },
        { name: 'total', type: 'number' },
        { name: 'state', type: 'enum', options: { values: ['open', 'won', 'lost'] } },
      ],
    }),
  ).toBeLessThan(300);
  await expect
    .poll(() => page.evaluate(async (n) => (await fetch(`/api/data/${n}`)).status, name), {
      timeout: 60_000,
    })
    .toBe(200);
  const records = [
    { day: '2026-08-03', total: 1200, state: 'won' },
    { day: '2026-08-20', total: 800, state: 'won' },
    { day: '2026-09-11', total: 2600, state: 'open' },
    { day: '2026-11-05', total: 3100, state: 'won' },
    { day: '2026-12-02', total: 1900, state: 'lost' },
  ];
  expect(await post(`/api/data/${name}/bulk`, { records })).toBeLessThan(300);

  await page.goto('/app', { waitUntil: 'domcontentloaded' });
  const figures = page.getByTestId('home-figures');
  await expect(figures.getByRole('link', { name: 'Sales' })).toHaveAttribute('href', '/app/probe');
  const [line, bar, pie] = [0, 1, 2].map((i) => figures.getByTestId('view-chart').nth(i));
  await expect(bar!.locator('svg text.value')).toHaveText(['1', '3', '1']);
  await expect(pie!.locator('.slice')).toHaveCount(3);
  await expect(pie!.getByText('60%')).toBeVisible();

  // October has no record: a zero in the table, not a missing month.
  await line!.getByText('Show as a table').click();
  await expect(line!.locator('tbody tr')).toHaveText([
    /Aug 2026\s*2,000\s*1,200/,
    /Sep 2026\s*2,600\s*2,600/,
    /Oct 2026\s*0\s*—/,
    /Nov 2026\s*3,100\s*3,100/,
    /Dec 2026\s*1,900\s*1,900/,
  ]);
  await line!.locator('svg[role=img]').hover();
  await expect(line!.getByTestId('view-chart-hint')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('home.png'), fullPage: true });

  // On a phone the three stand one under the other, nothing wider than the screen.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBeLessThanOrEqual(390);
  const boxes = await Promise.all([line, bar, pie].map((c) => c!.boundingBox()));
  expect(new Set(boxes.map((b) => Math.round(b!.x))).size).toBe(1);
  await page.waitForTimeout(400);
  await page.screenshot({ path: test.info().outputPath('home-phone.png'), fullPage: true });
  expect(failures, failures.join('\n')).toEqual([]);
});
