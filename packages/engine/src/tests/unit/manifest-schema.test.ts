/**
 * Extension manifest contract (lib/extensions/manifest-schema.ts) — the Zod
 * `ManifestSchema` is the single source of truth for what a `manifest.json` may
 * contain. Pure (path + zod). Covers required fields, format regexes, enums,
 * nested blocks, and the applied defaults.
 */

import { describe, it, expect } from 'bun:test';
import { ManifestSchema, parseManifest } from '../../lib/extensions/manifest-schema.js';

describe('ManifestSchema — required + defaults', () => {
  it('accepts a minimal manifest and applies defaults', () => {
    const m = ManifestSchema.parse({ name: 'probe' });
    expect(m.name).toBe('probe');
    expect(m.version).toBe('1.0.0'); // default
    expect(m.category).toBe('custom'); // default
    expect(m.dependencies).toEqual([]); // default
    expect(m.permissions).toEqual([]); // default
  });

  it('rejects a missing or empty name', () => {
    expect(ManifestSchema.safeParse({}).success).toBe(false);
    expect(ManifestSchema.safeParse({ name: '' }).success).toBe(false);
  });

  // ADR 0108.
  it('refuses a key it does not know, at every level, and names it', () => {
    const page = { path: '/admin/x', label: 'X' };
    const action = { name: 'go', permission: { resource: 'things' }, input: {} };
    const job = { name: 'tick', input: {} };
    const route = { method: 'GET', path: '/', access: 'caller', handler: 'root' };
    const at: Record<string, Record<string, unknown>> = {
      permision: { permision: [] },
      'dependencies.0.min': { dependencies: [{ name: 'crm', min: '1.0.0' }] },
      'requires.postgres': { requires: { postgres: [] } },
      'studio.page': { studio: { page: [] } },
      'studio.pages.0.titel': { studio: { pages: [{ ...page, titel: 'X' }] } },
      'actions.0.write': { actions: [{ ...action, write: [] }] },
      'actions.0.permission.verb': {
        actions: [{ ...action, permission: { resource: 'things', verb: 'read' } }],
      },
      'jobs.0.cron': { jobs: [{ ...job, cron: '* * * * *' }] },
      'jobs.0.retry.max': { jobs: [{ ...job, retry: { max: 3 } }] },
      'routes.0.public': { routes: [{ ...route, public: true }] },
      'contributes.widgets': { contributes: { widgets: [] } },
      'quotas.cpu': { quotas: { cpu: 1 } },
      'engine.routes': { engine: { entry: 'e.js', bundled: true, routes: 'r.ts' } },
      'integrity.sha': { integrity: { sha: 'x' } },
    };
    for (const [key, extra] of Object.entries(at)) {
      expect(() =>
        parseManifest('acme', { name: 'acme', collections: ['things'], ...extra }),
      ).toThrow(
        `Extension "acme": invalid manifest.json — unknown key "${key}": take it out, or correct its spelling`,
      );
    }
  });

  it('takes any key inside an input schema and peerDependencies', () => {
    const input = { type: 'object', properties: { anything: { type: 'string' } }, 'x-mine': 1 };
    const m = { name: 'x', peerDependencies: { qrcode: '^1.5.3' }, jobs: [{ name: 'j', input }] };
    expect(ManifestSchema.safeParse(m).success).toBe(true);
  });
});

describe('ManifestSchema — version + enums', () => {
  it('requires an x.y.z version', () => {
    expect(ManifestSchema.safeParse({ name: 'x', version: '2.3.4' }).success).toBe(true);
    expect(ManifestSchema.safeParse({ name: 'x', version: '1.0' }).success).toBe(false);
    expect(ManifestSchema.safeParse({ name: 'x', version: 'v1.0.0' }).success).toBe(false);
  });
});

describe('ManifestSchema — engine block', () => {
  it('accepts a bundled engine block with defaults', () => {
    const m = ManifestSchema.parse({
      name: 'x',
      engine: { entry: 'engine/index.js', bundled: true },
    });
    expect(m.engine?.format).toBe('esm');
    expect(m.engine?.target).toBe('bun');
  });

  it('requires engine.entry when the block is present', () => {
    expect(ManifestSchema.safeParse({ name: 'x', engine: { bundled: true } }).success).toBe(false);
  });
});

describe('ManifestSchema — integrity + quotas', () => {
  it('validates a 64-hex engineSha256', () => {
    expect(
      ManifestSchema.safeParse({ name: 'x', integrity: { engineSha256: 'a'.repeat(64) } }).success,
    ).toBe(true);
    expect(
      ManifestSchema.safeParse({ name: 'x', integrity: { engineSha256: 'nothex' } }).success,
    ).toBe(false);
  });

  it('rejects non-positive quota limits', () => {
    expect(ManifestSchema.safeParse({ name: 'x', quotas: { bundleSizeKbMax: -1 } }).success).toBe(
      false,
    );
  });

  it('accepts a well-formed dependencies array', () => {
    const m = ManifestSchema.parse({
      name: 'x',
      dependencies: [{ name: 'crm', minVersion: '1.0.0' }],
    });
    expect(m.dependencies[0]?.name).toBe('crm');
  });
});

describe('ManifestSchema — apiKeyRoutes', () => {
  it('takes "<METHOD> <pattern>" and defaults to none', () => {
    expect(ManifestSchema.parse({ name: 'x' }).apiKeyRoutes).toEqual([]);
    const m = ManifestSchema.parse({ name: 'x', apiKeyRoutes: ['GET /a/*', 'POST /a'] });
    expect(m.apiKeyRoutes).toEqual(['GET /a/*', 'POST /a']);
  });

  it('refuses an entry without a method, with an unknown one, or with extra words', () => {
    for (const bad of ['/a', 'get /a', 'HEAD /a', 'POST /a settle', 'POST  /a'])
      expect(ManifestSchema.safeParse({ name: 'x', apiKeyRoutes: [bad] }).success).toBe(false);
  });
});

describe('ManifestSchema — forwardCredentials (v2 entry 7)', () => {
  const route = (extra: Record<string, unknown>) => ({
    name: 'x',
    routes: [{ method: 'POST', path: '/scim', access: 'public', handler: 'scim', ...extra }],
  });

  it('takes credential headers on a declared public route, by its method', () => {
    const m = ManifestSchema.parse(route({ forwardCredentials: ['authorization'] }));
    expect(m.routes[0]?.forwardCredentials).toEqual(['authorization']);
  });

  it('refuses an unknown header name, and a caller route', () => {
    const ok = (extra: Record<string, unknown>) => ManifestSchema.safeParse(route(extra)).success;
    expect(ok({ forwardCredentials: ['stripe-signature'] })).toBe(false);
    expect(ok({ forwardCredentials: ['Authorization'] })).toBe(false);
    expect(ok({ access: 'caller', forwardCredentials: ['authorization'] })).toBe(false);
  });

  it('refuses the path-keyed top-level map, which matched every method', () => {
    const r = ManifestSchema.safeParse({
      ...route({}),
      forwardCredentials: { '/scim': ['authorization'] },
    });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.message).toContain('routes[].forwardCredentials');
  });
});

// extension-api v1 (frozen 2026-10-19): a manifest written against v1 keeps
// loading, with the same defaults. Only additive changes may land after this —
// see docs/extensions/authoring.md "Actions and jobs".
describe('ManifestSchema — extension-api v1 actions and jobs', () => {
  const v1 = {
    name: 'probe',
    collections: ['transactions'],
    actions: [
      {
        name: 'markPaid',
        permission: { resource: 'transactions' },
        input: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
        reads: ['transactions'],
        writes: ['transactions'],
        enqueues: ['notify'],
      },
    ],
    jobs: [{ name: 'notify', input: { type: 'object' }, retry: { limit: 3 } }],
  };

  it('accepts a v1 manifest and applies its defaults', () => {
    const m = ManifestSchema.parse(v1);
    expect(m.actions[0].permission.action).toBe('execute');
    expect(m.jobs[0]).toMatchObject({ reads: [], writes: [], retry: { limit: 3, backoff: true } });
    const bare = ManifestSchema.parse({ name: 'p', jobs: [{ name: 'j', input: {} }] });
    expect(bare.jobs[0].retry).toEqual({ limit: 2, backoff: true });
    expect(bare.actions).toEqual([]);
  });

  it('refuses a job that enqueues an undeclared job, or itself (ADR 0107)', () => {
    const parse = (...jobs: [string, string[]][]) =>
      ManifestSchema.safeParse({
        name: 'x',
        jobs: jobs.map(([name, enqueues]) => ({ name, input: { type: 'object' }, enqueues })),
      });
    expect(parse(['a', ['b']], ['b', []]).success).toBe(true);
    expect(parse(['a', ['b']]).error?.issues[0]?.message).toContain('not in jobs');
    const circle = parse(['a', ['b']], ['b', ['c']], ['c', ['b']]);
    expect(circle.error?.issues.map((i) => i.path[1])).toEqual([1, 2]);
  });

  it('refuses an action that enqueues an undeclared job', () => {
    expect(ManifestSchema.safeParse({ ...v1, jobs: [] }).success).toBe(false);
  });

  // v2 entry 4: reading or writing a collection is not owning it.
  it('refuses an action gated on a collection the extension does not declare', () => {
    const gatedOn = (resource: string, more: Record<string, unknown> = {}) =>
      ManifestSchema.safeParse({
        ...v1,
        actions: [{ ...v1.actions[0], permission: { resource }, ...more }],
      });
    expect(gatedOn('transactions', { reads: [], writes: [] }).success).toBe(true);
    for (const r of [gatedOn('contacts', { writes: ['contacts'] }), gatedOn('admin')]) {
      expect(r.error?.issues.map((i) => i.message).join()).toContain(
        "which is not one of the extension's collections",
      );
    }
  });

  // v2 entry 3: refused whatever they hold, never dropped in silence.
  it('refuses resources and sensitiveResources, naming what replaces them', () => {
    for (const value of [[], ['transactions']]) {
      const message = (key: string) =>
        ManifestSchema.safeParse({ ...v1, [key]: value }).error?.issues.map((i) => i.message);
      expect(message('resources')).toEqual([expect.stringContaining('declare the collections')]);
      expect(message('sensitiveResources')).toEqual([
        expect.stringContaining('"defaultGrants": false'),
      ]);
    }
  });

  it('takes a five-field cron schedule on a job of a data:system extension (ADR 0048 d1)', () => {
    const issues = (schedule: string, permissions = ['data:system'], extra = {}) => {
      const r = ManifestSchema.safeParse({
        ...v1,
        permissions,
        jobs: [{ ...v1.jobs[0], schedule, ...extra }],
      });
      return r.success ? [] : r.error.issues.map((i) => i.message);
    };
    expect(ManifestSchema.parse(v1).jobs[0].schedule).toBeUndefined();
    expect(issues('*/5 * * * *')).toEqual([]);
    expect(issues('0 3 * * 1-5')).toEqual([]);
    for (const bad of [
      '@hourly',
      '* * * *',
      '0 0 * * * *',
      '61 * * * *',
      'every 5 minutes',
      '0 0 30 2 *',
    ]) {
      expect(issues(bad)[0], bad).toContain('is not a five-field cron expression');
    }
    expect(issues('* * * * *', [])[0]).toContain('needs the data:system capability');
    const needsInput = {
      input: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    };
    expect(issues('* * * * *', undefined, needsInput)[0]).toContain('input {}');
  });

  it('takes scheduleFor naming a collection of its own that a scheduled job reads (ADR 0093)', () => {
    const issues = (job: Record<string, unknown>) => {
      const r = ManifestSchema.safeParse({
        ...v1,
        permissions: ['data:system'],
        collections: ['accounts', 'other', 'transactions'],
        jobs: [{ ...v1.jobs[0], reads: ['accounts', 'users'], schedule: '*/5 * * * *', ...job }],
      });
      return r.success ? [] : r.error.issues.map((i) => i.message);
    };
    expect(issues({ scheduleFor: 'accounts' })).toEqual([]);
    expect(issues({ scheduleFor: 'users' })[0]).toContain("not one of the extension's collections");
    expect(issues({ scheduleFor: 'other' })[0]).toContain('does not list in reads');
    expect(issues({ scheduleFor: 'accounts', schedule: undefined })[0]).toContain(
      'needs a schedule',
    );
  });

  it('takes declared routes (ADR 0039); a public one is a route a job may name', () => {
    const route = (r: Record<string, unknown>) => ({
      method: 'POST',
      path: '/hook/:id',
      access: 'public',
      handler: 'hook',
      ...r,
    });
    const parse = (routes: unknown[], fromPublicRoutes: string[] = []) =>
      ManifestSchema.safeParse({
        ...v1,
        routes,
        jobs: [{ ...v1.jobs[0], fromPublicRoutes }],
      }).success;
    expect(ManifestSchema.parse(v1).routes).toEqual([]);
    expect(ManifestSchema.parse(v1).jobs[0].fromPublicRoutes).toEqual([]);
    expect(parse([], ['/hook/:id'])).toBe(false);
    expect(parse([route({})], ['/hook/*'])).toBe(false);
    expect(parse([route({})], ['/hook/:id'])).toBe(true);
    expect(parse([route({ access: 'caller' })], ['/hook/:id'])).toBe(false);
    expect(parse([route({}), route({ method: 'GET', path: '/hook/x', access: 'caller' })])).toBe(
      true,
    );
    for (const bad of [
      { path: '/hook/*' },
      { path: 'hook' },
      { path: '/hook/:id{[0-9]+}' },
      { path: '/actions/run' },
      { method: 'OPTIONS' },
      { access: 'admin' },
      { handler: 'Hook' },
      { extra: true },
    ]) {
      expect(parse([route(bad)]), JSON.stringify(bad)).toBe(false);
    }
    expect(parse([route({}), route({ handler: 'other' })])).toBe(false);
  });
});

describe('ManifestSchema — studio page surface (ADR 0006)', () => {
  const parse = (pages: unknown[]) =>
    ManifestSchema.safeParse({ name: 'hr/payroll', studio: { pages } }).success;

  it('leaves an unmarked page alone, whatever its path', () => {
    expect(parse([{ path: '/portal/x', label: 'X' }])).toBe(true);
  });

  it('puts a console page under /admin and an app page under /app/<name>', () => {
    expect(parse([{ path: '/admin/payroll', label: 'P', surface: 'console' }])).toBe(true);
    expect(parse([{ path: '/app/hr/payroll', label: 'P', surface: 'app' }])).toBe(true);
    expect(parse([{ path: '/app/hr/payroll/runs/:id', label: 'P', surface: 'app' }])).toBe(true);
  });

  it('refuses a page whose path is outside its surface', () => {
    expect(parse([{ path: '/app/hr/payroll', label: 'P', surface: 'console' }])).toBe(false);
    expect(parse([{ path: '/admin/payroll', label: 'P', surface: 'app' }])).toBe(false);
    // Another extension's space, and a prefix that only looks like ours.
    expect(parse([{ path: '/app/crm', label: 'P', surface: 'app' }])).toBe(false);
    expect(parse([{ path: '/app/hr/payrollx', label: 'P', surface: 'app' }])).toBe(false);
  });

  it('takes `home` on a view page with no parameter in its path, nowhere else', () => {
    const page = { path: '/admin/payroll', label: 'P', schema: 'schemas/p.json' };
    expect(parse([{ ...page, home: true }])).toBe(true);
    expect(parse([{ ...page, home: false }])).toBe(true);
    expect(parse([{ ...page, home: 'yes' }])).toBe(false);
    expect(parse([{ ...page, path: '/admin/payroll/:id', home: true }])).toBe(false);
    expect(parse([{ path: '/admin/payroll', label: 'P', home: true }])).toBe(false);
  });

  it('refuses an unknown surface', () => {
    expect(parse([{ path: '/admin/x', label: 'X', surface: 'portal' }])).toBe(false);
  });
});
