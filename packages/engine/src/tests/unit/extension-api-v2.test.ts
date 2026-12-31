/**
 * extension-api v2, the half that is not code (ADR 0108): the samples in
 * `packages/sdk/extension-api/samples` must keep passing the engine's own
 * schemas and the SDK's validators. When one stops passing, the change breaks
 * extensions: make it additive and leave the sample alone.
 *
 * The second half of the file proves the samples say something: every key and
 * every listed value of the manifest and of `view/2` appears in one of them, so
 * none can be taken away without a sample failing here. Limits (lengths,
 * patterns, counts) are not covered. The code samples and `v2.d.ts` are checked
 * by `bun run check:extension-api`.
 */
import { describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PERMISSIONS,
  SCHEMA_FILE_RULES,
  validateManifest,
  validateSchemaFiles,
} from '@zveltio/sdk/validate';
import { readActionResult, VIEW_SCHEMA, validateView, viewNameIssues } from '@zveltio/sdk/view';
import { CORE_FIELD_TS_TYPES } from '@zveltio/sdk/codegen';
import manifestJson from '../../../../sdk/schemas/extension-manifest.schema.json';
import {
  readDeclaredCollections,
  readSchemaDir,
  schemaDigest,
} from '../../lib/extensions/declared-collections.js';
import { ManifestSchema, viewRefusal } from '../../lib/extensions/manifest-schema.js';

type Obj = Record<string, any>;
const DIR = join(import.meta.dir, '../../../../sdk/extension-api/samples');
const load = (kind: string): Record<string, Obj> =>
  Object.fromEntries(
    [...new Bun.Glob('*.json').scanSync(join(DIR, kind))]
      .sort()
      .map((f) => [f.slice(0, -5), require(join(DIR, kind, f))]),
  );
const manifests = load('manifests');
const collections = load('collections');
const views = load('views');
const results = require(join(DIR, 'results.json')) as Obj;
const full = manifests.full as Obj;

// ── Every sample passes ──────────────────────────────────────────────────────

describe('extension-api v2: sample manifests', () => {
  for (const [name, m] of Object.entries(manifests)) {
    it(`${name}: the engine and the SDK accept it`, () => {
      expect(ManifestSchema.safeParse(m).error?.issues ?? []).toEqual([]);
      expect(validateManifest({ manifest: m })).toEqual([]);
    });
  }

  it('what an author leaves out keeps its default', () => {
    const m = ManifestSchema.parse(manifests.small);
    expect(m.actions[0]).toMatchObject({
      permission: { resource: 'devices', action: 'execute' },
      reads: [],
      writes: [],
    });
    expect(m.jobs[0]).toMatchObject({
      reads: [],
      writes: [],
      retry: { limit: 2, backoff: true },
    });
    expect(m.permissions).toEqual([]);
    expect(m.contributes?.engine ?? true).toBe(true);
  });
});

describe('extension-api v2: sample collection files', () => {
  it('the engine reads them at load', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ext-api-v2-'));
    try {
      for (const [name, c] of Object.entries(collections)) {
        await Bun.write(join(dir, `schema/collections/${name}.json`), JSON.stringify(c));
      }
      const names = Object.keys(collections);
      expect(full.collections).toEqual(names);
      const files = await readDeclaredCollections(
        'services/repairs',
        dir,
        names,
        schemaDigest(await readSchemaDir(dir)),
      );
      expect(Object.keys(files)).toHaveLength(names.length);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('a misspelt field key is refused, not dropped', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ext-api-v2-'));
    try {
      const file = { name: 'typo', fields: [{ name: 'code', type: 'text', requierd: true }] };
      await Bun.write(join(dir, 'schema/collections/typo.json'), JSON.stringify(file));
      const digest = schemaDigest(await readSchemaDir(dir));
      await expect(readDeclaredCollections('x', dir, ['typo'], digest)).rejects.toThrow(
        'field code has unknown key requierd',
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('the SDK accepts them together', () => {
    // As `extension validate` does: these two are an extension's alone, and the
    // validator reads the files as an instance's.
    const plain = ({ defaultGrants: _, ...c }: Obj) =>
      JSON.stringify(c, (k, v) => (k === 'writtenBy' ? undefined : v));
    const files = {
      'zveltio-schema.json': JSON.stringify({ format: SCHEMA_FILE_RULES.format }),
      'roles.json': JSON.stringify({ roles: [] }),
      ...Object.fromEntries(
        Object.entries(collections).map(([n, c]) => [`collections/${n}.json`, plain(c)]),
      ),
    };
    expect(validateSchemaFiles(files).errors).toEqual([]);
  });
});

describe('extension-api v2: sample views and action results', () => {
  const names = {
    collections: full.collections,
    actions: full.actions.map((a: Obj) => a.name),
    views: Object.values(views).flatMap((v) => (v.id ? [v.id as string] : [])),
    fields: Object.entries(collections).map(
      ([n, c]) => [n, ['id', 'created_at', ...c.fields.map((f: Obj) => f.name)]] as const,
    ),
  };
  for (const [name, v] of Object.entries(views)) {
    it(`${name}: the engine and the SDK accept it`, () => {
      expect(viewRefusal(v)).toBeNull();
      expect(validateView(v)).toMatchObject({ ok: true });
      expect(viewNameIssues(v, names as never)).toEqual([]);
    });
  }
  it('every sample result is read as what it says', () => {
    const kinds = Object.fromEntries(
      Object.entries(results).map(([k, r]) => [k, readActionResult(r).kind]),
    );
    expect(kinds).toEqual({
      'a view of the extension': 'navigate',
      'a view drawn from the answer': 'view',
      'a file': 'file',
      'a secret shown once': 'reveal',
      'another address': 'redirect',
      values: 'values',
      'a list': 'values',
      text: 'values',
      nothing: 'values',
    });
  });
});

// ── The samples use everything ───────────────────────────────────────────────

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Walks values through a JSON Schema and notes what they used: `seen` holds
 * `<place>.<key>` and `<place>=<value>`, `unknown` the keys the schema lacks.
 */
const names = (additional: unknown): additional is Obj =>
  isObj(additional) && Object.keys(additional).length > 0;

class Coverage {
  readonly seen = new Set<string>();
  readonly unknown = new Set<string>();
  constructor(private readonly root: Obj) {}

  private at(s: Obj, place: string): [Obj, string] {
    if (typeof s.$ref !== 'string') return [s, place];
    const name = s.$ref.replace('#/$defs/', '');
    return this.at(this.root.$defs[name], name);
  }

  /** Enough of a check to tell the branches of an `anyOf` apart. */
  private fits(schema: Obj, v: unknown, depth = 2): boolean {
    const [s] = this.at(schema, '');
    if (s.not) return false;
    const branches = s.anyOf ?? s.oneOf;
    if (branches) return branches.some((b: Obj) => this.fits(b, v, depth));
    if ('const' in s) return s.const === v;
    if (s.enum) return s.enum.includes(v);
    const type = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
    const types = s.type === undefined ? null : [s.type].flat();
    if (types && !types.includes(type) && !(type === 'number' && types.includes('integer')))
      return false;
    if (type === 'string' && s.pattern && !new RegExp(s.pattern).test(v as string)) return false;
    if (!isObj(v) || depth === 0) return true;
    if ((s.required ?? []).some((k: string) => !Object.hasOwn(v, k))) return false;
    return Object.entries(v).every(([k, x]) => {
      const p = s.properties && Object.hasOwn(s.properties, k) ? s.properties[k] : null;
      return p ? this.fits(p, x, depth - 1) : s.additionalProperties !== false;
    });
  }

  walk(schema: Obj, v: unknown, from = ''): void {
    const [s, place] = this.at(schema, from);
    const branches: Obj[] | undefined = s.anyOf ?? s.oneOf;
    if (branches) {
      branches.forEach((b, i) => {
        if (this.fits(b, v)) this.walk(b, v, `${place}|${i}`);
      });
      return;
    }
    if (s.enum) this.seen.add(`${place}=${v}`);
    if (Array.isArray(v)) {
      for (const x of v) if (s.items) this.walk(s.items, x, `${place}[]`);
      return;
    }
    if (!isObj(v)) return;
    for (const [k, x] of Object.entries(v)) {
      const p = s.properties && Object.hasOwn(s.properties, k) ? s.properties[k] : null;
      if (p) {
        this.seen.add(`${place}.${k}`);
        this.walk(p, x, `${place}.${k}`);
      } else if (names(s.additionalProperties)) {
        this.walk(s.additionalProperties, x, `${place}.*`);
      } else if (s.properties) this.unknown.add(`${place}.${k}`);
    }
  }

  /** Every key and listed value the schema has, in the notation of `seen`. */
  all(schema: Obj): string[] {
    const out = new Set<string>();
    const done = new Set<string>();
    const visit = (node: Obj, from: string): void => {
      const [s, place] = this.at(node, from);
      if (typeof node.$ref === 'string') {
        if (done.has(place)) return;
        done.add(place);
      }
      for (const [i, b] of (s.anyOf ?? s.oneOf ?? []).entries()) visit(b, `${place}|${i}`);
      for (const v of s.enum ?? []) out.add(`${place}=${v}`);
      if (s.items) visit(s.items, `${place}[]`);
      for (const [k, p] of Object.entries((s.properties ?? {}) as Obj)) {
        if (isObj(p.not)) continue; // listed only to be refused
        out.add(`${place}.${k}`);
        visit(p, `${place}.${k}`);
      }
      if (names(s.additionalProperties)) visit(s.additionalProperties, `${place}.*`);
    };
    visit(schema, '');
    return [...out];
  }
}

/**
 * Outside the contract, so no sample uses them:
 * - experimental: the manifest's `signInProviders` (ADR 0108 decision 4);
 * - on the way out: the engine refuses them already, or will (the owner's
 *   decision of 2026-12-31 on ADR 0108). A line goes when its key does;
 * - `runtime`, `archiveSha256` and the targets `pack` never writes: nothing reads
 *   them.
 */
const OUTSIDE = [
  '.signInProviders',
  '.publicRoutes',
  '.globalRoutes',
  '.globalRoutesDynamic',
  '.capabilityContract',
  '.forwardCredentials',
  '.resources',
  '.sensitiveResources',
  '.contributes.studio',
  '.contributes.client',
  '.contributes.fieldTypes',
  '.contributes.slots',
  '.contributes.stepTypes',
  '.contributes.collections',
  '.quotas.migrationsMax',
  '.runtime',
  '.engine.target=node',
  '.engine.target=*',
  '.integrity.archiveSha256',
];
const outside = (k: string) =>
  OUTSIDE.some((o) => k === o || (k.startsWith(o) && /^[.[|=]/.test(k.slice(o.length))));

describe('extension-api v2: the samples use all of it', () => {
  it('every manifest key and listed value', () => {
    const c = new Coverage(manifestJson as Obj);
    for (const m of Object.values(manifests)) c.walk(manifestJson, m);
    expect(c.all(manifestJson).filter((k) => !c.seen.has(k) && !outside(k))).toEqual([]);
    expect([...c.seen].filter(outside)).toEqual([]);
    // The manifest lets an unknown key through, so a key that left the schema
    // shows up here. These an author may write and no schema names yet.
    expect([...c.unknown].sort()).toEqual(
      [
        '.$schema',
        '.author',
        '.description',
        '.displayName',
        '.integrity.sourceSha256',
        '.package',
        '.studio',
      ].filter((k) => !c.all(manifestJson).includes(k)),
    );
  });

  it('every permission but the one of the experimental sign-in', () => {
    const used = new Set(Object.values(manifests).flatMap((m) => m.permissions ?? []));
    expect(PERMISSIONS.filter((p) => !used.has(p))).toEqual(['auth:session']);
  });

  it('every key and listed value of view/2', () => {
    const schema = VIEW_SCHEMA as unknown as Obj;
    const view = { $ref: '#/$defs/View' };
    const result = { $ref: '#/$defs/ActionResult' };
    const c = new Coverage(schema);
    // A document is its view with a `spec`, and an `id` that may have dots.
    for (const { spec: _, ...v } of Object.values(views)) {
      c.walk(view, v.id ? { ...v, id: 'pane' } : v);
    }
    for (const r of Object.values(results)) c.walk(result, r);
    const all = new Set([...c.all(view), ...c.all(result)]);
    expect([...all].filter((k) => !c.seen.has(k))).toEqual([]);
    // An action's own values are named by the action.
    expect([...c.unknown].filter((k) => !k.startsWith('ActionValues'))).toEqual([]);
  });

  it('every key of a collection file, field type and validation rule', () => {
    const all = Object.values(collections);
    // Virtual collections, the reach of a row and field permits are the instance's to set.
    const instance = ['sourceType', 'virtualConfig', 'readReach', 'writeReach', 'fieldPermits'];
    const keys = new Set(all.flatMap((c) => Object.keys(c)));
    expect(SCHEMA_FILE_RULES.collectionKeys.filter((k) => !keys.has(k))).toEqual(instance);

    const fields: Obj[] = all.flatMap((c) => c.fields);
    const fieldKeys = new Set(fields.flatMap((f) => Object.keys(f)));
    const shape = SCHEMA_FILE_RULES.shapes;
    expect(Object.keys(shape.field.shape).filter((k) => !fieldKeys.has(k))).toEqual([]);

    const relations: Obj[] = all.flatMap((c) => c.relations ?? []);
    for (const [list, entryKeys] of Object.entries(SCHEMA_FILE_RULES.listEntryKeys)) {
      if (instance.includes(list)) continue;
      const used = new Set(all.flatMap((c) => (c[list] ?? []).flatMap((e: Obj) => Object.keys(e))));
      expect([list, entryKeys.filter((k) => !used.has(k))]).toEqual([list, []]);
    }
    const relationTypes = new Set(relations.map((r) => r.type));
    expect(shape.relation.in.shape.type.options.filter((t) => !relationTypes.has(t))).toEqual([]);

    const fieldTypes = new Set(fields.map((f) => f.type));
    expect(Object.keys(CORE_FIELD_TS_TYPES).filter((t) => !fieldTypes.has(t))).toEqual([]);

    const rules = new Set(all.flatMap((c) => (c.validation ?? []).map((r: Obj) => r.rule)));
    expect(SCHEMA_FILE_RULES.ruleTypes.filter((r) => !rules.has(r))).toEqual([]);
  });
});
