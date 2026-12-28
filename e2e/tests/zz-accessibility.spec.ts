/**
 * The App and Studio against WCAG 2.1, levels A and AA (what EN 301 549 asks).
 *
 * axe-core reads every screen as it is drawn, wide and 320 pixels wide, and
 * Studio in dark too. What it cannot read is pressed: Tab reaches the content past the navigation, and
 * every place where Tab stops shows that it has the focus. The method is
 * uhlaka's (`e2e/accessibility.cjs`, its ADR 0132).
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { openAdminWindow } from '../setup/admin-window.js';
import { E2E } from '../setup/env.js';

const AXE = readFileSync(
  createRequire(`${process.cwd()}/package.json`).resolve('axe-core/axe.min.js'),
  'utf8',
);
const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
const WIDE = { width: 1280, height: 800 };
const PHONE = { width: 320, height: 800 };

const STUDIO = [
  '',
  'account',
  'advisor',
  'api-keys',
  'audit',
  'backup',
  'collections',
  'collections/erd',
  'column-permissions',
  'developer/edge-functions',
  'developer/validation',
  'developer/views',
  'flows',
  'marketplace',
  'notifications',
  'permissions',
  'request-logs',
  'rls',
  'rpc',
  'saved-queries',
  'settings',
  'settings/storage',
  'sso',
  'storage',
  'tenants',
  'users',
  'virtual-collections',
  'webhooks',
];

/** Findings of every screen of a test, by rule, so one run names them all. */
class Findings {
  readonly #found = new Map<string, Set<string>>();
  screens = 0;

  add(rule: string, where: string) {
    const seen = this.#found.get(rule) ?? new Set<string>();
    this.#found.set(rule, seen.add(where));
  }

  list(): string[] {
    return [...this.#found].map(([rule, seen]) => `${rule}\n    ${[...seen].join('\n    ')}`);
  }
}

/** Wait until the screen has its content and nothing loads any more. */
async function drawn(page: Page) {
  await page
    .locator('main :is(h1, h2, form, table), h1, form')
    .first()
    .waitFor({ timeout: 15_000 });
  await page.waitForLoadState('networkidle').catch(() => {});
}

async function check(page: Page, what: string, found: Findings) {
  if (!(await page.title())) found.add('the screen has no title', what);
  await page.evaluate(AXE);
  const violations = await page.evaluate(async (tags) => {
    const r = await (window as any).axe.run(document, {
      runOnly: { type: 'tag', values: tags },
      resultTypes: ['violations'],
    });
    return r.violations.map(
      (v: {
        id: string;
        help: string;
        nodes: Array<{ target: string[]; failureSummary: string }>;
      }) => ({
        rule: `${v.id}: ${v.help}`,
        nodes: v.nodes
          .slice(0, 4)
          .map((n) => `${n.target.join(' ')} (${n.failureSummary.split('\n')[1]?.trim()})`),
      }),
    );
  }, WCAG);
  for (const v of violations) for (const n of v.nodes) found.add(v.rule, `${what}: ${n}`);
  // How a screen reader's user finds out where they are: one main part, one title in it.
  for (const [part, n] of await page.evaluate(() =>
    ['main', 'h1'].map((p) => [p, document.querySelectorAll(p).length] as const),
  ))
    if (n !== 1) found.add(`the screen has ${n} <${part}>`, what);
  // 1.4.10: at 320 pixels nothing but a table asks for a sideways scroll.
  const wider = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  if (wider > 0) found.add('reflow: the page is wider than the screen', `${what}: ${wider}px`);
  found.screens++;
}

/** Studio's own light and dark; the App has the theme the instance gives it. */
const inTheme = (page: Page, theme: 'light' | 'dark') =>
  page.evaluate((t) => localStorage.setItem('zveltio-theme', t), theme);

async function visit(page: Page, path: string, found: Findings, dark = false) {
  for (const [size, viewport] of [
    ['wide', WIDE],
    ...(dark ? [['dark', WIDE] as const] : []),
    ['phone', PHONE],
  ] as const) {
    if (dark) await inTheme(page, size === 'dark' ? 'dark' : 'light');
    await page.setViewportSize(viewport);
    await page.goto(path, { waitUntil: 'domcontentloaded' });
    await drawn(page);
    await check(page, `${path} ${size}`, found);
  }
  await page.setViewportSize(WIDE);
}

/** Press Tab through the screen; what it stops on without showing it, and whether it got into `main`. */
async function tabThrough(page: Page, stops = 60) {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const unseen: string[] = [];
  let main = false;
  for (let i = 0; i < stops; i++) {
    await page.keyboard.press('Tab');
    const at = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      const shows = (e: Element | null) => {
        if (!e) return false;
        const s = getComputedStyle(e);
        return (
          (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0) || s.boxShadow !== 'none'
        );
      };
      // A control inside a styled label or field shows the focus on that.
      const seen = shows(el) || shows(el.closest('label')) || shows(el.parentElement);
      const name = (el.getAttribute('aria-label') || el.textContent || el.id || '').trim();
      return {
        seen,
        main: !!el.closest('main'),
        what: `${el.tagName.toLowerCase()} "${name.slice(0, 40)}"`,
      };
    });
    if (!at) break;
    if (!at.seen) unseen.push(at.what);
    main ||= at.main;
  }
  return { unseen, main };
}

async function signIn(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.goto('/auth/login?returnTo=%2Fapp%2Faccount', { waitUntil: 'domcontentloaded' });
  await page.locator('input[type=email]').fill(E2E.admin.email);
  await page.locator('input[type=password]').fill(E2E.admin.password);
  await page.locator('form button[type=submit]').click();
  await page.waitForURL(/\/app\/account$/);
  return page;
}

/** A collection with a field of every common kind, and one record in it. */
async function probe(page: Page): Promise<{ name: string; id: string }> {
  await openAdminWindow(page.context());
  const name = `a11y_${Date.now()}`;
  const made = await page.request.post('/api/collections', {
    headers: { origin: E2E.baseURL },
    data: {
      name,
      display_name: 'Accessibility probe',
      fields: [
        { name: 'title', type: 'text', required: true },
        { name: 'notes', type: 'textarea' },
        { name: 'body', type: 'richtext' },
        { name: 'amount', type: 'number' },
        { name: 'active', type: 'boolean' },
        { name: 'due', type: 'date' },
        { name: 'at', type: 'datetime' },
        { name: 'state', type: 'enum', options: { values: ['open', 'closed'] } },
        { name: 'mail', type: 'email' },
        { name: 'extra', type: 'json' },
      ],
    },
  });
  expect(made.ok(), await made.text()).toBe(true);
  // Creation is queued DDL; the collection appears once the table exists.
  await expect
    .poll(async () => (await page.request.get(`/api/data/${name}`)).status(), { timeout: 60_000 })
    .toBe(200);
  const row = await page.request.post(`/api/data/${name}`, {
    headers: { origin: E2E.baseURL },
    data: { title: 'First', amount: 3, active: true, due: '2026-12-28', state: 'open' },
  });
  expect(row.ok(), await row.text()).toBe(true);
  const body = await row.json();
  return { name, id: (body.record ?? body.data ?? body).id };
}

test('the way in reads and works without a mouse', async ({ browser }) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ baseURL: E2E.baseURL, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const found = new Findings();
  for (const path of ['/auth/login', '/auth/signup', '/auth/reset-password', '/admin/login'])
    await visit(page, path, found);
  expect(found.list().join('\n')).toBe('');
  await page.goto('/auth/login');
  await drawn(page);
  expect((await tabThrough(page)).unseen).toEqual([]);
  await context.close();
});

test('the App', async ({ browser }) => {
  test.setTimeout(240_000);
  const context = await browser.newContext({ baseURL: E2E.baseURL, reducedMotion: 'reduce' });
  const page = await signIn(context);
  const { name, id } = await probe(page);
  const found = new Findings();
  for (const path of [
    '/app',
    '/app/account',
    '/app/notifications',
    `/app/data/${name}`,
    `/app/data/${name}/new`,
    `/app/data/${name}/${id}`,
  ])
    await visit(page, path, found);
  expect(found.list().join('\n')).toBe('');

  await page.goto(`/app/data/${name}/new`);
  await drawn(page);
  const { unseen, main } = await tabThrough(page);
  expect(unseen).toEqual([]);
  expect(main, 'Tab does not reach the form').toBe(true);
  await context.close();
});

test('Studio', async ({ browser }) => {
  test.setTimeout(600_000);
  const context = await browser.newContext({ baseURL: E2E.baseURL, reducedMotion: 'reduce' });
  const page = await signIn(context);
  const { name } = await probe(page);
  const found = new Findings();
  for (const path of [
    ...STUDIO,
    `collections/${name}`,
    `collections/${name}/fields`,
    `collections/${name}/relations`,
  ])
    await visit(page, `/admin/${path}`, found, true);
  expect(found.list().join('\n')).toBe('');

  await page.goto(`/admin/collections/${name}`);
  await drawn(page);
  const { unseen, main } = await tabThrough(page, 120);
  expect(unseen).toEqual([]);
  expect(main, 'Tab does not reach the content').toBe(true);
  await context.close();
});
