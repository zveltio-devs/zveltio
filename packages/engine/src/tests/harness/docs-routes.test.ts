/**
 * Every engine route the documentation names exists. The recovery runbook told an
 * operator to call one that did not, and a record's history had an address in four
 * places and at none of them.
 */

import { beforeAll, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Glob } from 'bun';
import type { Hono } from 'hono';
import { getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const ROOT = join(import.meta.dir, '../../../../..');
const DOCS = ['README.md', 'docs/**/*.md', 'packages/*/README.md'];
/** Named in the docs and served elsewhere, or no more. */
const NOT_THIS_ENGINE = [
  '/api/auth/', // Better-Auth's own router
  '/api/dev/', // the registry's
  '/api/admin/publishers/', // the registry's
  '/api/admin/upload-package/', // the registry's
  '/api/insights/', // removed: tenant-isolation.md tells what its probe found
];

/** `/api/marketplace/*` takes an extension's name, slashes included, and then one of these. */
const MARKETPLACE =
  /^\/api\/marketplace\/[:<]name>?\/(changelog|install|update|enable|disable|uninstall|approve-capabilities|approve-forward-credentials|bind-egress-slot|activate|deactivate|config|runtime)$/;

const parts = (path: string) => path.split('/').filter(Boolean);

function serves(route: string[], path: string[]): boolean {
  const optional = route.at(-1)?.endsWith('?') ? 1 : 0;
  if (path.length > route.length || path.length < route.length - optional) return false;
  return path.every((p, i) => route[i]!.startsWith(':') || route[i] === p);
}

d('the routes the documentation names', () => {
  let app: Hono;
  beforeAll(async () => {
    ({ app } = await getTestApp());
  });

  it('all exist', () => {
    const routes = app.routes
      .filter((r) => !r.path.includes('*'))
      .map((r) => ({ method: r.method, path: parts(r.path) }));
    const absent: string[] = [];
    let named = 0;
    const files = DOCS.flatMap((g) => [...new Glob(g).scanSync(ROOT)]);
    for (const file of files) {
      // A proposal may name what is not built.
      if (file.includes('/rfc-')) continue;
      const text = readFileSync(join(ROOT, file), 'utf8');
      const calls = [
        ...text.matchAll(
          /\b(GET|POST|PUT|PATCH|DELETE) +(\/api\/[\w:./<>-]*[\w>](?:\[[^\]]*\])?)/g,
        ),
        // `curl … -X POST …/api/…`, over continued lines.
        ...[...text.matchAll(/curl (?:[^\n]*\\\n)*[^\n]*/g)].flatMap(([command]) => {
          const path = /(\/api\/[\w:./<>$-]*[\w>])/.exec(command!)?.[1];
          const method =
            /-X *(\w+)/.exec(command!)?.[1] ??
            (/ (-d|-F|--data\S*|--form\S*) /.test(command!) ? 'POST' : 'GET');
          return path ? [[command!, method, path]] : [];
        }),
      ];
      for (const [, method, written] of calls) {
        const path = written!.replace(/[[\]]/g, '');
        if (MARKETPLACE.test(path) || NOT_THIS_ENGINE.some((p) => path.startsWith(p))) continue;
        named++;
        const wanted = parts(path);
        if (!routes.some((r) => ['ALL', method].includes(r.method) && serves(r.path, wanted))) {
          absent.push(`${file}: ${method} ${path}`);
        }
      }
    }
    expect(named).toBeGreaterThan(300);
    expect(absent).toEqual([]);
  });
});
