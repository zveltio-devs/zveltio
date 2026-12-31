/**
 * `zveltio extension validate` runs the SDK's `validateManifest`; the engine
 * loads with `ManifestSchema`. An author whose manifest passes the first and is
 * refused by the second finds out at install. Same fixtures through both: each
 * must accept or refuse alike.
 */
import { describe, expect, it } from 'bun:test';
import { PERMISSIONS, REMOVED_KEYS, validateManifest } from '@zveltio/sdk/validate';
import { ManifestSchema } from '../../lib/extensions/manifest-schema.js';

type M = Record<string, any>;
const base = (): M => ({
  $schema: './node_modules/@zveltio/sdk/schemas/extension-manifest.schema.json',
  name: 'acme',
  displayName: 'Acme',
  category: 'developer',
  description: 'd',
  version: '1.0.0',
  permissions: ['data:system'],
  collections: ['things'],
  actions: [
    {
      name: 'doIt',
      permission: { resource: 'things' },
      input: { type: 'object' },
      writes: ['things'],
    },
  ],
  jobs: [{ name: 'tick', input: { type: 'object' }, reads: ['things'] }],
  engine: { entry: 'engine/index.js', format: 'esm', target: 'bun', bundled: true },
});
// ADR 0108.
const REMOVED = [
  'db:admin',
  'tenant:enter',
  'ddl',
  'secrets',
  'auth:users',
  'audit:read',
  'notifications',
  'edge-functions',
  'introspection',
  'cron',
  'field-types',
  'database',
  'settings',
  'network',
  'storage',
  'net:api.stripe.com',
];
const job = (patch: M) => (m: M) => Object.assign(m.jobs[0], patch);

// [the engine refuses it, the edit]
const cases: Record<string, [boolean, (m: M) => void]> = {
  plain: [false, () => {}],
  'cron hourly': [false, job({ schedule: '0 * * * *' })],
  'cron n/step': [false, job({ schedule: '5/10 * * * *' })],
  'cron dow 7': [false, job({ schedule: '0 0 * * 7' })],
  'cron feb 29': [false, job({ schedule: '0 0 29 2 *' })],
  'cron 31st of jan or apr': [false, job({ schedule: '0 0 31 1,4 *' })],
  'cron feb 30 or a monday': [false, job({ schedule: '0 0 30 2 1' })],
  'cron feb 30': [true, job({ schedule: '0 0 30 2 *' })],
  'cron apr 31': [true, job({ schedule: '0 0 31 4 *' })],
  'cron feb 30 stepped dow': [true, job({ schedule: '0 0 30 2 */2' })],
  'cron six fields': [true, job({ schedule: '0 0 * * * *' })],
  'scheduled, input requires a field': [
    true,
    job({
      schedule: '0 * * * *',
      input: { type: 'object', required: ['x'], properties: { x: { type: 'string' } } },
    }),
  ],
  'scheduled, input accepts {}': [
    false,
    job({
      schedule: '0 * * * *',
      input: { type: 'object', properties: { x: { type: 'string' } } },
    }),
  ],
  'egress host:port': [false, job({ egress: ['api.x.com:8443', 'api.y.com'] })],
  'egress ipv6 canonical': [false, job({ egress: ['[2001:db8::1]'] })],
  'egress port too big': [true, job({ egress: ['api.x.com:99999'] })],
  'egress dots': [true, job({ egress: ['..'] })],
  'egress ipv6 not canonical': [true, job({ egress: ['[2001:0db8::1]'] })],
  'egress leading zero ipv4': [true, job({ egress: ['010.0.0.1'] })],
  'egress scheme': [true, job({ egress: ['https://api.x.com'] })],
  'action input not a schema': [
    true,
    (m) => {
      m.actions[0].input = { type: 'nonsense' };
    },
  ],
  'an unknown key': [
    true,
    (m) => {
      m.permision = [];
    },
  ],
  'an unknown key in a job': [true, job({ cron: '* * * * *' })],
  'an unknown key in a tcp slot': [true, job({ egressSlots: [{ name: 'mail', port: 993 }] })],
  ...Object.fromEntries(
    Object.entries({
      plain: [false, {}],
      'with a view': [false, { icon: 'Check', schema: 'schemas/x.json', home: true }],
      'home without a view': [true, { home: true }],
      'home not a boolean': [true, { schema: 'schemas/x.json', home: 'yes' }],
      console: [false, { surface: 'console' }],
      'app outside /app': [true, { surface: 'app' }],
      app: [false, { surface: 'app', path: '/app/acme/x' }],
      'an unknown surface': [true, { surface: 'portal' }],
      'without a label': [true, { label: undefined }],
      'an unknown key': [true, { titel: 'X' }],
    } as Record<string, [boolean, M]>).map(([label, [refused, patch]]) => [
      `page: ${label}`,
      [
        refused,
        (m: M) => {
          m.studio = { pages: [{ path: '/admin/x', label: 'X', ...patch }] };
        },
      ] as [boolean, (m: M) => void],
    ]),
  ),
  ...Object.fromEntries(
    Object.keys(REMOVED_KEYS).map((path) => [
      `the removed ${path}, empty`,
      [
        true,
        (m: M) => {
          const [key = '', inner] = path.split('.');
          const block = key === 'engine' ? m.engine : key === 'contributes' ? { engine: true } : {};
          m[key] = inner ? { ...block, [inner]: [] } : [];
        },
      ] as [boolean, (m: M) => void],
    ]),
  ),
  ...Object.fromEntries(
    REMOVED.map((p) => [
      `the removed permission ${p}`,
      [
        true,
        (m: M) => {
          m.permissions.push(p);
        },
      ] as [boolean, (m: M) => void],
    ]),
  ),
  'a permission that never was': [
    true,
    (m) => {
      m.permissions.push('data-write');
    },
  ],
  'every permission there is': [
    false,
    (m) => {
      m.permissions = [...PERMISSIONS];
    },
  ],
  'action gated on a collection it writes but does not declare': [
    true,
    (m) => {
      m.actions[0].permission.resource = 'others';
      m.actions[0].writes = ['others'];
    },
  ],
  'job input not a schema': [true, job({ input: { type: 'nonsense' } })],
};

describe('SDK validateManifest refuses what the engine ManifestSchema refuses', () => {
  for (const [label, [refused, edit]] of Object.entries(cases)) {
    it(label, () => {
      const m = base();
      edit(m);
      const engine = ManifestSchema.safeParse(m);
      const sdk = validateManifest({ manifest: m }).filter((e) => e.severity !== 'warning');
      expect({ engine: engine.success ? [] : engine.error.issues.map((i) => i.message) }).toEqual(
        refused ? { engine: expect.arrayContaining([expect.any(String)]) } : { engine: [] },
      );
      expect({ sdk: sdk.map((e) => e.message) }).toEqual(
        refused ? { sdk: expect.arrayContaining([expect.any(String)]) } : { sdk: [] },
      );
      // What was removed is refused in the same words, by name, with what to do.
      const removed = label.match(/^the removed (?:permission )?(\S+?)(?:, empty)?$/)?.[1];
      if (removed) {
        const said = sdk.map((e) => e.message);
        expect(engine.error?.issues.map((i) => i.message)).toEqual(said);
        expect(said).toEqual([expect.stringContaining(`"${removed}" was removed: `)]);
        expect(said[0]).toMatch(/take it out/i);
      }
    });
  }
});
