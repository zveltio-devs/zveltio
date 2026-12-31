// `zveltio extension validate` refuses the actions and jobs the engine would refuse at load.
import { describe, expect, it } from 'bun:test';
import { validateManifest } from '../validate/index.js';

const base = {
  name: 'a',
  displayName: 'A',
  category: 'custom',
  description: 'd',
  version: '1.0.0',
  collections: ['leads'],
};
const input = { type: 'object' };
const action = {
  name: 'convertLead',
  permission: { resource: 'leads' },
  input,
  enqueues: ['notify'],
};
const job = { name: 'notify', input, retry: { limit: 3 } };
const errors = (extra: Record<string, unknown>) =>
  validateManifest({ manifest: { ...base, ...extra } })
    .filter((e) => e.code === 'MANIFEST_BAD_ACTION' || e.code === 'MANIFEST_BAD_JOB')
    .map((e) => e.message);

describe('manifest actions and jobs', () => {
  it('accepts a well-formed action that enqueues a declared job', () => {
    expect(errors({ actions: [action], jobs: [job] })).toEqual([]);
  });

  it('refuses what the engine schema refuses', () => {
    expect(errors({ actions: [action] })).toEqual([
      'action "convertLead" enqueues "notify", which is not in jobs',
    ]);
    expect(
      errors({ actions: [{ ...action, permission: { resource: 'others' } }], jobs: [job] }),
    ).toHaveLength(1);
    expect(errors({ actions: [action, action], jobs: [job] })).toHaveLength(1);
    expect(errors({ actions: [{ ...action, name: 'Convert' }], jobs: [job] })).toHaveLength(1);
    expect(errors({ actions: [{ ...action, input: 'x' }], jobs: [job] })).toHaveLength(1);
    expect(errors({ actions: [{ ...action, writes: 'contacts' }], jobs: [job] })).toHaveLength(1);
    expect(errors({ actions: {}, jobs: [job] })).toHaveLength(1);
    expect(errors({ jobs: [{ ...job, retry: { limit: 11 } }] })).toHaveLength(1);
    expect(errors({ jobs: [{ ...job, retry: { backoff: 'yes' } }] })).toHaveLength(1);
  });

  it('a job enqueues declared jobs, never in a circle (ADR 0107)', () => {
    const j = (name: string, ...enqueues: string[]) => ({ ...job, name, enqueues });
    expect(errors({ jobs: [j('a', 'b', 'c'), j('b', 'c'), j('c')] })).toEqual([]);
    expect(errors({ jobs: [j('a', 'nope')] })).toEqual([
      'job "a" enqueues "nope", which is not in jobs',
    ]);
    const itself = (n: string) => `job "${n}" enqueues itself, directly or through another job`;
    expect(errors({ jobs: [j('a', 'a')] })).toEqual([itself('a')]);
    expect(errors({ jobs: [j('a', 'b'), j('b', 'c'), j('c', 'b')] })).toEqual([
      itself('b'),
      itself('c'),
    ]);
  });

  it('a job that sends mail needs mail:send, and may run past a minute (ADR 0092)', () => {
    const mail = { ...job, mail: true, timeoutSeconds: 300 };
    expect(errors({ permissions: ['mail:send'], jobs: [mail] })).toEqual([]);
    expect(errors({ jobs: [mail] })).toHaveLength(1);
    expect(errors({ permissions: ['mail:send'], jobs: [{ ...job, mail: 'yes' }] })).toHaveLength(1);
  });

  it('takes a five-field cron schedule on a data:system extension (ADR 0048 d1)', () => {
    const sys = { permissions: ['data:system'] };
    for (const schedule of ['*/5 * * * *', '0 3 * * 1-5', '0,30 8-18 1 1,7 0']) {
      expect(errors({ ...sys, jobs: [{ ...job, schedule }] }), schedule).toEqual([]);
    }
    for (const schedule of ['@hourly', '* * * *', '0 0 * * * *', '61 * * * *', '*/0 * * * *', 5]) {
      expect(errors({ ...sys, jobs: [{ ...job, schedule }] }), String(schedule)).toHaveLength(1);
    }
    expect(errors({ jobs: [{ ...job, schedule: '* * * * *' }] })).toEqual([
      'job "notify": a scheduled job runs with no caller, which needs the data:system capability',
    ]);
  });

  it('takes scheduleFor naming a collection of its own that a scheduled job reads (ADR 0093)', () => {
    const m = { permissions: ['data:system'], collections: ['accounts', 'other'] };
    const timed = { ...job, reads: ['accounts', 'users'], schedule: '*/5 * * * *' };
    expect(errors({ ...m, jobs: [{ ...timed, scheduleFor: 'accounts' }] })).toEqual([]);
    expect(errors({ ...m, jobs: [{ ...timed, scheduleFor: 'users' }] })[0]).toContain('not one of');
    expect(errors({ ...m, jobs: [{ ...timed, scheduleFor: 'other' }] })[0]).toContain('in reads');
    expect(
      errors({ ...m, jobs: [{ ...job, reads: ['accounts'], scheduleFor: 'accounts' }] })[0],
    ).toContain('needs a schedule');
  });

  it('takes fromPublicRoutes naming declared public routes only (ADR 0018)', () => {
    const hooked = { ...job, fromPublicRoutes: ['/webhooks/stripe'] };
    const route = (access: string) => ({
      method: 'POST',
      path: '/webhooks/stripe',
      access,
      handler: 'stripe',
    });
    expect(errors({ jobs: [hooked], routes: [route('public')] })).toEqual([]);
    expect(errors({ jobs: [hooked], routes: [route('caller')] })).toHaveLength(1);
    expect(errors({ jobs: [hooked] })).toEqual([
      'job "notify" names "/webhooks/stripe" in fromPublicRoutes, which is not a declared public route',
    ]);
    expect(errors({ jobs: [{ ...job, fromPublicRoutes: '/webhooks/stripe' }] })).toHaveLength(1);
    expect(
      errors({
        jobs: [{ ...job, fromPublicRoutes: ['/webhooks/*'] }],
      }),
    ).toEqual([
      'job "notify" names "/webhooks/*" in fromPublicRoutes; name one route, without "*"',
    ]);
  });

  it('takes calls of a required dependency’s actions, as <extension>.<action> (ADR 0014)', () => {
    const calling = { ...action, calls: ['finance/invoicing.recordPayment'] };
    const deps = [{ name: 'finance/invoicing' }];
    expect(errors({ actions: [calling], jobs: [job], dependencies: deps })).toEqual([]);
    expect(errors({ actions: [calling], jobs: [job] })).toEqual([
      'action "convertLead" calls "finance/invoicing.recordPayment", but "finance/invoicing" is not in dependencies or optionalDependencies',
    ]);
    expect(errors({ actions: [calling], jobs: [job], optionalDependencies: deps })).toEqual([]);
    const bad = (calls: unknown) =>
      errors({ actions: [{ ...action, calls }], jobs: [job], dependencies: deps });
    expect(bad(['finance/invoicing'])).toHaveLength(1);
    expect(bad(['finance/invoicing.Pay'])).toHaveLength(1);
    expect(bad('finance/invoicing.recordPayment')).toHaveLength(1);
  });

  it('refuses an action gated on a collection it only reads or writes (v2 entry 4)', () => {
    const gated = { ...action, permission: { resource: 'others' }, writes: ['others'] };
    expect(errors({ actions: [gated], jobs: [job] })).toEqual([
      'action "convertLead": "permission.resource" must be one of the extension\'s "collections"',
    ]);
  });

  it('refuses resources and sensitiveResources, empty too (v2 entry 3)', () => {
    const removed = (extra: Record<string, unknown>) =>
      validateManifest({ manifest: { ...base, ...extra } })
        .filter((e) => e.code === 'MANIFEST_REMOVED_KEY')
        .map((e) => e.message);
    expect(removed({})).toEqual([]);
    expect(removed({ resources: ['leads'] })[0]).toContain('declare the collections');
    expect(removed({ sensitiveResources: [] })[0]).toContain('"defaultGrants": false');
  });
});

describe('manifest collections', () => {
  const bad = (collections: unknown) =>
    validateManifest({ manifest: { ...base, collections } }).filter(
      (e) => e.code === 'MANIFEST_BAD_COLLECTIONS',
    );
  it('takes collection names, once each', () => {
    expect(bad(['tasks', 'task_lists'])).toEqual([]);
    expect(bad('tasks')).toHaveLength(1);
    expect(bad(['Tasks'])).toHaveLength(1);
    expect(bad(['tasks', 'tasks'])).toHaveLength(1);
  });

  it('takes tcp slots as { name, kind }, one kind per name (ADR 0026 amendment)', () => {
    const slots = (egressSlots: unknown[]) => ({ ...job, egressSlots });
    expect(errors({ jobs: [slots([{ name: 'mail', kind: 'tcp' }, 'provider'])] })).toEqual([]);
    expect(errors({ jobs: [slots([{ name: 'mail', kind: 'udp' }])] })).toHaveLength(1);
    expect(errors({ jobs: [slots([{ name: 'mail', port: 993 }])] })).toHaveLength(1);
    expect(errors({ jobs: [slots(['mail', { name: 'mail', kind: 'tcp' }])] })).toHaveLength(1);
    expect(
      errors({
        jobs: [slots(['mail']), { ...slots([{ name: 'mail', kind: 'tcp' }]), name: 'other' }],
      }),
    ).toEqual(['job "other": slot "mail" is declared both "http" and "tcp"']);
  });

  it('refuses "*" in a job, and as an action\'s gate (ADR 0047)', () => {
    const any = { ...action, enqueues: [], reads: ['*'], writes: ['*'] };
    expect(errors({ actions: [any] })).toEqual([]);
    expect(errors({ actions: [action], jobs: [{ ...job, reads: ['*'] }] })).toEqual([
      'job "notify" lists "*" in reads: only an action reaches any collection, as its caller; a job lists each one',
    ]);
    expect(errors({ actions: [{ ...any, permission: { resource: '*' } }] })).toHaveLength(1);
  });
});
