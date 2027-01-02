import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  adoptPlanCommand,
  adoptSchemaCommand,
  buildPlan,
  containedPath,
  readPostgres,
} from './adopt.js';
import { saveSession } from '../lib/engine-session.js';

let base = '';
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'zv-adopt-'));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const quiet = () => {
  const log = spyOn(console, 'log').mockImplementation(() => {});
  const err = spyOn(console, 'error').mockImplementation(() => {});
  const exit = spyOn(process, 'exit').mockImplementation(((c: number) => {
    throw new Error(`exit ${c}`);
  }) as never);
  return { log, err, exit, restore: () => [log, err, exit].forEach((s) => s.mockRestore()) };
};

describe('adopt plan (SQLite)', () => {
  const dbPath = () => join(base, 'src.db');
  const out = () => join(base, 'out');
  beforeAll(async () => {
    const db = new Database(dbPath());
    db.run(
      'CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, note TEXT)',
    );
    db.run(`CREATE TABLE orders (
      id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      total DECIMAL(10,2), paid BOOLEAN, blob_col BLOB, loose,
      doubled INTEGER GENERATED ALWAYS AS (id * 2) VIRTUAL)`);
    db.run('CREATE TABLE "Bad-Name" (a INTEGER)');
    db.run('CREATE TABLE pairs (a INTEGER, b INTEGER, PRIMARY KEY (a, b))');
    db.run('CREATE VIEW v_orders AS SELECT * FROM orders');
    db.run('CREATE TRIGGER trg AFTER INSERT ON orders BEGIN SELECT 1; END');
    db.close();
    const q = quiet();
    try {
      await adoptPlanCommand({ source: `sqlite:${dbPath()}`, out: out() });
    } finally {
      q.restore();
    }
  });

  const plan = () => JSON.parse(readFileSync(join(out(), 'plan.json'), 'utf8'));
  const col = (t: string, c: string) =>
    plan().columns.find((x: any) => x.table === t && x.column === c);

  it('writes collection files in the schema pull format', () => {
    const orders = JSON.parse(readFileSync(join(out(), 'schema/collections/orders.json'), 'utf8'));
    expect(orders.name).toBe('orders');
    expect(orders.fields.find((f: any) => f.name === 'customer_id')).toMatchObject({
      type: 'm2o',
      required: true,
      options: { related_collection: 'customers' },
    });
    expect(orders.relations[0]).toMatchObject({
      type: 'm2o',
      field: 'customer_id',
      target: 'customers',
      onDelete: 'CASCADE',
    });
    const customers = JSON.parse(
      readFileSync(join(out(), 'schema/collections/customers.json'), 'utf8'),
    );
    expect(customers.fields.map((f: any) => f.name)).toEqual(['email', 'note']); // `id` is the engine's
    expect(customers.fields[0]).toMatchObject({ type: 'text', required: true, unique: true });
    expect(existsSync(join(out(), 'schema/collections/Bad-Name.json'))).toBe(false);
  });

  it('plan.json carries every column, generated and untyped ones as no counterpart', () => {
    expect(col('orders', 'total')).toMatchObject({
      field_type: 'decimal',
      changes_type: false,
      accepted: false,
    });
    expect(col('orders', 'paid').field_type).toBe('boolean'); // declared BOOLEAN, checked per row
    expect(col('orders', 'doubled').field_type).toBeNull();
    expect(col('orders', 'loose').field_type).toBeNull();
    expect(col('Bad-Name', 'a').field_type).toBeNull();
    expect(
      plan()
        .tables.find((t: any) => t.name === 'pairs')
        .notes.join(),
    ).toContain('composite primary key');
    expect(plan().manual).toMatchObject({ views: ['v_orders'], triggers: ['trg'] });
  });

  it('never writes outside --out', () => {
    expect(() => containedPath(out(), 'schema/../../evil')).toThrow(/outside/);
    expect(containedPath(out(), 'schema/collections/x.json').startsWith(out())).toBe(true);
  });

  it('does not touch the source file', () => {
    const db = new Database(dbPath(), { readonly: true });
    expect(db.query('SELECT count(*) AS n FROM sqlite_master').get()).toEqual({ n: 8 });
    db.close();
  });
});

describe('adopt schema', () => {
  const dir = () => join(base, 'refuse');
  const writePlan = (accepted: boolean) => {
    mkdirSync(dir(), { recursive: true });
    writeFileSync(
      join(dir(), 'plan.json'),
      JSON.stringify({
        source: { kind: 'postgres' },
        tables: [],
        manual: {},
        columns: [
          {
            table: 't',
            column: 'tags',
            source_type: 'integer[]',
            field_type: 'json',
            changes_type: true,
            accepted,
            note: '',
          },
        ],
      }),
    );
  };

  it('refuses, naming the column, while a changes_type column is not accepted', async () => {
    writePlan(false);
    const q = quiet();
    try {
      await expect(adoptSchemaCommand({ out: dir() })).rejects.toThrow('exit 1');
      expect(q.err.mock.calls.flat().join('\n')).toContain('t.tags (integer[] -> json)');
    } finally {
      q.restore();
    }
  });

  it('leaves out a table that goes into another collection, and points the links to it there', async () => {
    const plan = (collection: string) =>
      writeFileSync(
        join(dir(), 'plan.json'),
        JSON.stringify({
          tables: [
            { name: 'car', collection, notes: [] },
            { name: 'visit', collection: 'visit', notes: [] },
          ],
          columns: [{ table: 'car', column: 'x', changes_type: true, accepted: false }],
        }),
      );
    rmSync(join(dir(), 'schema'), { recursive: true, force: true });
    mkdirSync(join(dir(), 'schema', 'collections'), { recursive: true });
    writeFileSync(join(dir(), 'schema', 'collections', 'car.json'), '{"name":"car"}');
    writeFileSync(
      join(dir(), 'schema', 'collections', 'visit.json'),
      JSON.stringify({
        name: 'visit',
        fields: [{ name: 'car', type: 'm2o', options: { related_collection: 'car' } }],
        relations: [{ name: 'visit_car', field: 'car', target: 'car' }],
      }),
    );
    let planned: Record<string, string> = {};
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const path = new URL(req.url).pathname;
        if (path === '/api/admin/schema/export') return Response.json({ files: {} });
        if (path === '/api/collections/fleet_vehicles')
          return Response.json({ collection: { name: 'fleet_vehicles', fields: [] } });
        if (path.startsWith('/api/collections/'))
          return Response.json({ detail: 'Collection not found' }, { status: 404 });
        planned = ((await req.json()) as { files: Record<string, string> }).files;
        return Response.json({ steps: [] });
      },
    });
    const url = `http://localhost:${server.port}`;
    const q = quiet();
    const xdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = join(base, 'xdg');
    saveSession(url, 'sess');
    try {
      plan('fleet_vehicles');
      await adoptSchemaCommand({ out: dir(), url, yes: true });
      // Neither the table's own file nor the extension's collection is applied.
      expect(Object.keys(planned)).toEqual(['collections/visit.json']);
      expect(JSON.parse(readFileSync(join(dir(), 'into', 'fleet_vehicles.json'), 'utf8'))).toEqual({
        name: 'fleet_vehicles',
        fields: [],
      });
      expect(JSON.parse(planned['collections/visit.json']!)).toMatchObject({
        fields: [{ options: { related_collection: 'fleet_vehicles' } }],
        relations: [{ target: 'fleet_vehicles' }],
      });
      plan('no_such');
      await expect(adoptSchemaCommand({ out: dir(), url, yes: true })).rejects.toThrow('exit 1');
      expect(q.err.mock.calls.flat().join('\n')).toContain('no such collection');
    } finally {
      rmSync(dir(), { recursive: true, force: true });
      if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = xdg;
      q.restore();
      server.stop(true);
    }
  });

  it('applies the adopted collections over the live schema, never instead of it', async () => {
    writePlan(true);
    mkdirSync(join(dir(), 'schema', 'collections'), { recursive: true });
    writeFileSync(join(dir(), 'schema', 'collections', 't.json'), '{"name":"t"}');
    const seen: string[] = [];
    let planned: Record<string, string> = {};
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const path = new URL(req.url).pathname;
        seen.push(path);
        if (path === '/api/admin/schema/export') {
          return Response.json({
            files: {
              'zveltio-schema.json': '{}',
              'roles.json': '{}',
              'collections/live.json': '{"name":"live"}',
            },
          });
        }
        planned = ((await req.json()) as { files: Record<string, string> }).files;
        return Response.json({ steps: [] });
      },
    });
    const q = quiet();
    // schema pull/apply run as the `zveltio login` session
    const xdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = join(base, 'xdg');
    saveSession(`http://localhost:${server.port}`, 'sess');
    try {
      await adoptSchemaCommand({ out: dir(), url: `http://localhost:${server.port}`, yes: true });
      expect(seen).toEqual(['/api/admin/schema/export', '/api/admin/schema/plan']);
      expect(Object.keys(planned).sort()).toEqual([
        'collections/live.json',
        'collections/t.json',
        'roles.json',
        'zveltio-schema.json',
      ]);
    } finally {
      if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = xdg;
      q.restore();
      server.stop(true);
    }
  });
});

// PostgreSQL: a throwaway schema with each type, read for real. Skips without TEST_DATABASE_URL.
const PG = process.env.TEST_DATABASE_URL;
describe.skipIf(!PG)('adopt plan (PostgreSQL)', () => {
  const schema = `adopt_t_${Date.now().toString(36)}`;
  let sql: InstanceType<typeof Bun.SQL>;
  beforeAll(async () => {
    sql = new Bun.SQL(PG as string);
    await sql.unsafe(`
      CREATE SCHEMA ${schema};
      CREATE TYPE ${schema}.mood AS ENUM ('sad', 'ok');
      CREATE TYPE ${schema}.pair AS (a int, b int);
      CREATE DOMAIN ${schema}.posint AS int CHECK (VALUE > 0);
      CREATE TABLE ${schema}.parent (pid int PRIMARY KEY, name varchar(30) NOT NULL UNIQUE);
      CREATE TABLE ${schema}.t (
        id bigint PRIMARY KEY, i2 int2, i4 int4, i8 int8, n numeric(10,2), r real, d float8, m money,
        b boolean, u uuid, dt date, tm time, ttz timetz, iv interval, ts timestamp, tz timestamptz,
        tx text, vc varchar(12), ch char(3), j jsonb, ba bytea, ip inet, bits bit(4), tsv tsvector,
        rng int4range, tags text[], nums int[], mo ${schema}.mood, pr ${schema}.pair, pi ${schema}.posint,
        pt point, gen int GENERATED ALWAYS AS (i4 * 2) STORED, parent_id int REFERENCES ${schema}.parent(pid));
      CREATE TABLE ${schema}.d (
        id serial PRIMARY KEY, status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'it''s')),
        kind varchar(5) CHECK (kind IN ('a', 'b')), n int DEFAULT -1 CHECK (n > -5), price numeric(10,2) DEFAULT 1.50,
        ok boolean NOT NULL DEFAULT true, at timestamptz DEFAULT now(), u uuid DEFAULT gen_random_uuid(),
        code text NOT NULL DEFAULT upper('x'), nothing text DEFAULT NULL, created_at timestamptz DEFAULT now());
      CREATE VIEW ${schema}.v AS SELECT id FROM ${schema}.t;
      CREATE FUNCTION ${schema}.f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
      CREATE TRIGGER trg BEFORE INSERT ON ${schema}.t FOR EACH ROW EXECUTE FUNCTION ${schema}.f();
      ALTER TABLE ${schema}.parent ENABLE ROW LEVEL SECURITY;
      CREATE POLICY pol ON ${schema}.parent USING (true);`);
  });
  afterAll(async () => {
    await sql.unsafe(`DROP SCHEMA ${schema} CASCADE`);
    await sql.close();
  });

  it('maps every column from udt_name / format_type', async () => {
    const { files, plan } = buildPlan(await readPostgres(PG as string, schema), schema);
    const ft = (c: string) => plan.columns.find((x) => x.table === 't' && x.column === c)!;
    const expected: Record<string, string | null> = {
      i2: 'smallint',
      i4: 'integer',
      i8: 'integer',
      n: 'decimal',
      r: 'real',
      d: 'float',
      m: 'decimal',
      b: 'boolean',
      u: 'uuid',
      dt: 'date',
      tm: 'time',
      ttz: 'timetz',
      iv: 'interval',
      ts: 'datetime',
      tz: 'datetime',
      tx: 'text',
      vc: 'varchar',
      ch: 'varchar',
      j: 'json',
      ba: 'bytea',
      ip: 'inet',
      bits: 'bit',
      tsv: 'tsvector',
      rng: 'int4range',
      tags: 'tags',
      nums: 'json',
      mo: 'enum',
      pr: null,
      pi: 'integer',
      pt: 'location',
      gen: null,
      parent_id: 'm2o',
      id: null,
    };
    for (const [c, t] of Object.entries(expected)) expect([c, ft(c).field_type]).toEqual([c, t]);
    expect(ft('pt').changes_type).toBe(true); // a point has no SRS: accepting it states x = lng, y = lat
    expect(
      plan.columns
        .filter((c) => c.changes_type)
        .map((c) => c.column)
        .sort(),
    ).toEqual(['ch', 'm', 'nums', 'parent_id', 'pt']);
    expect(ft('pi').note).toContain('CHECK is lost');
    const d = JSON.parse(files['collections/d.json']);
    const field = (n: string) => d.fields.find((f: any) => f.name === n);
    expect(field('status')).toEqual({
      name: 'status',
      type: 'enum',
      required: true,
      options: { values: ['active', "it's"] },
      defaultValue: 'active',
    });
    expect(field('kind').options).toEqual({ values: ['a', 'b'] });
    expect(field('n').defaultValue).toBe(-1);
    expect(field('price').defaultValue).toBe('1.50');
    expect(field('ok').defaultValue).toBe(true);
    expect(field('at').defaultValue).toBe('now()');
    expect(field('u').defaultValue).toBe('gen_random_uuid()');
    expect(field('nothing').defaultValue).toBeUndefined();
    expect(field('source_created_at')).toEqual({ name: 'source_created_at', type: 'datetime' });
    const note = (c: string) => plan.columns.find((x) => x.table === 'd' && x.column === c)!.note;
    expect(note('code')).toContain('not carried: an insert must send a value');
    expect(note('nothing')).toBe('');
    expect(note('status')).toContain('CHECK becomes a choice of 2 values');
    expect(plan.manual.checks).toEqual(["d.d_n_check: CHECK ((n > '-5'::integer))"]);
    const t = JSON.parse(files['collections/t.json']);
    expect(t.fields.find((f: any) => f.name === 'mo').options.values).toEqual(['sad', 'ok']);
    expect(t.fields.find((f: any) => f.name === 'vc').options).toBeUndefined();
    expect(t.relations[0]).toMatchObject({ target: 'parent', targetField: 'id' });
    expect(plan.manual).toMatchObject({
      views: ['v'],
      triggers: ['t.trg'],
      functions: ['f'],
      policies: ['parent.pol'],
    });
  });
});

describe('buildPlan relations and reserved names', () => {
  const col = (name: string, sourceType = 'integer', nullable = true) => ({
    name,
    sourceType,
    nullable,
    generated: false,
    mapped: { type: sourceType === 'uuid' ? 'uuid' : 'integer', changes: false, note: '' },
  });
  const table = (name: string, columns: ReturnType<typeof col>[], fks: any[] = []) => ({
    name,
    columns,
    pk: ['id'],
    uniques: [],
    fks,
  });
  const fk = (c: string, refTable: string, onDelete = 'NO ACTION', refCol = 'id') => ({
    cols: [c],
    refTable,
    refCols: [refCol],
    onDelete,
    onUpdate: 'NO ACTION',
  });
  const manual = { policies: [], triggers: [], functions: [], views: [] };
  const run = (tables: any[]) => buildPlan({ kind: 'postgres', tables, manual });

  it('maps SET DEFAULT to NO ACTION with a note, and targets id', () => {
    const { files, plan } = run([
      table('p', [col('id')]),
      table('c', [col('id'), col('p_id', 'uuid')], [fk('p_id', 'p', 'SET DEFAULT', 'code')]),
    ]);
    const rel = JSON.parse(files['collections/c.json']).relations[0];
    expect(rel).toMatchObject({ onDelete: 'NO ACTION', targetField: 'id' });
    const note = plan.columns.find((x) => x.column === 'p_id')!.note;
    expect(note).toContain('ON DELETE SET DEFAULT becomes NO ACTION');
    expect(note).toContain('references code; resolved by key map at data time');
  });

  it('skips every system column name', () => {
    const names = [
      'id',
      'created_at',
      'updated_at',
      'created_by',
      'updated_by',
      'tenant_id',
      'search_vector',
      'search_text',
    ];
    const { files, plan } = run([table('t', [...names.map((n) => col(n)), col('keep')])]);
    // The source's two moments are kept beside the engine's own.
    expect(JSON.parse(files['collections/t.json']).fields.map((f: any) => f.name)).toEqual([
      'source_created_at',
      'source_updated_at',
      'keep',
    ]);
    for (const n of names.filter((n) => !/^(crea|upda)ted_at$/.test(n))) {
      expect(plan.columns.find((x) => x.column === n)).toMatchObject({ field_type: null });
    }
  });

  it('a non-uuid foreign key changes type; a uuid one does not; unique/options follow export shape', () => {
    const { files, plan } = run([
      table('p', [col('id', 'uuid')]),
      table('c', [col('a_id'), col('b_id', 'uuid')], [fk('a_id', 'p'), fk('b_id', 'p')]),
    ]);
    const get = (c: string) => plan.columns.find((x) => x.table === 'c' && x.column === c)!;
    expect(get('a_id').changes_type).toBe(true);
    expect(get('b_id').changes_type).toBe(false);
    const f = JSON.parse(files['collections/c.json']).fields[0];
    expect(f).toEqual({
      name: 'a_id',
      type: 'm2o',
      indexed: true,
      options: { related_collection: 'p' },
    });
  });

  it('a duplicate relation name is reported, not emitted twice', () => {
    const { files, plan } = run([
      table('p', [col('id')]),
      table('a_b', [col('id'), col('c')], [fk('c', 'p')]),
      table('a', [col('id'), col('b_c')], [fk('b_c', 'p')]),
    ]);
    expect(JSON.parse(files['collections/a_b.json']).relations).toHaveLength(1);
    expect(files['collections/a.json']).not.toContain('relations');
    expect(plan.columns.find((x) => x.table === 'a' && x.column === 'b_c')!.note).toContain(
      'already taken',
    );
  });
});

describe('adopt plan: users', () => {
  const c = (name: string, sourceType = 'uuid', mapped = 'uuid') => ({
    name,
    sourceType,
    nullable: true,
    generated: false,
    mapped: { type: mapped, changes: false, note: '' },
  });
  const manual = { policies: [], triggers: [], functions: [], views: [] };
  const users = (local: boolean) => ({
    kind: (local ? 'directus' : 'supabase') as 'directus' | 'supabase',
    schema: local ? 'public' : 'auth',
    table: local ? 'directus_users' : 'users',
    key: local ? 'directus_users' : 'auth.users',
    idCol: 'id',
    emailCol: 'email',
    hashCol: local ? 'password' : 'encrypted_password',
    nameExpr: null,
    verifiedExpr: null,
    blockedExpr: null,
    untilExpr: null,
    local,
    count: 7,
  });
  const fkTo = (refSchema: string, refTable: string) => ({
    cols: ['owner'],
    refTable,
    refSchema,
    refCols: ['id'],
    onDelete: 'CASCADE',
    onUpdate: 'NO ACTION',
  });

  it('a foreign key to auth.users becomes a text field that holds the engine user id', () => {
    const { files, plan } = buildPlan(
      {
        kind: 'postgres',
        manual,
        users: users(false),
        tables: [
          {
            name: 'post',
            columns: [c('id'), c('owner')],
            pk: ['id'],
            uniques: [],
            fks: [fkTo('auth', 'users')],
          },
        ],
      },
      'public',
    );
    const post = JSON.parse(files['collections/post.json']);
    expect(post.fields.find((f: any) => f.name === 'owner')).toEqual({
      name: 'owner',
      type: 'text',
      indexed: true,
    });
    expect(post.relations).toBeUndefined();
    const col = plan.columns.find((x) => x.column === 'owner')!;
    expect(col.changes_type).toBe(true); // uuid -> text: the person accepts it
    expect(col.note).toContain('adopt users');
    expect(plan.users).toEqual({ kind: 'supabase', table: 'auth.users', count: 7 });
  });

  it('leaves a password-looking column out unless the person accepted it', () => {
    const intro = {
      kind: 'postgres' as const,
      manual,
      tables: [
        {
          name: 'acct',
          columns: [c('id'), c('password'), c('hashed_password'), c('note')],
          pk: ['id'],
          uniques: [],
          fks: [],
        },
      ],
    };
    const fields = (files: Record<string, string>) =>
      JSON.parse(files['collections/acct.json']).fields.map((f: any) => f.name);
    const out = buildPlan(intro, 'public');
    expect(fields(out.files)).toEqual(['note']);
    const col = out.plan.columns.find(
      (x) => x.column === 'password' || x.column === 'hashed_password',
    )!;
    expect(col.note).toContain('looks like a password hash');
    const kept = buildPlan(intro, 'public', new Set(['acct.hashed_password']));
    expect(fields(kept.files)).toEqual(['hashed_password', 'note']);
    expect(kept.plan.columns.find((x) => x.column === 'hashed_password')!.accepted).toBe(true);
  });

  it('a foreign key to a same-named table in another schema is no relation to the adopted one', () => {
    const { files, plan } = buildPlan(
      {
        kind: 'postgres',
        manual,
        tables: [
          { name: 'users', columns: [c('id')], pk: ['id'], uniques: [], fks: [] },
          {
            name: 'post',
            columns: [c('id'), c('owner')],
            pk: ['id'],
            uniques: [],
            fks: [fkTo('other', 'users')],
          },
        ],
      },
      'public',
    );
    expect(files['collections/post.json']).not.toContain('relations');
    expect(plan.tables.find((t) => t.name === 'post')!.notes.join()).toContain(
      'target not adopted',
    );
  });

  it('a Directus users table in the schema read is never written as a collection', () => {
    const { files, plan } = buildPlan(
      {
        kind: 'postgres',
        manual,
        users: users(true),
        tables: [{ name: 'directus_users', columns: [c('id')], pk: ['id'], uniques: [], fks: [] }],
      },
      'public',
    );
    expect(files['collections/directus_users.json']).toBeUndefined();
    expect(plan.tables[0].collection).toBeNull();
    expect(plan.tables[0].notes.join()).toContain('adopt users');
  });
});

describe.skipIf(!PG)('adopt plan: users (PostgreSQL)', () => {
  const schema = `adopt_u_${Date.now().toString(36)}`;
  let sql: InstanceType<typeof Bun.SQL>;
  beforeAll(async () => {
    sql = new Bun.SQL(PG as string);
    await sql.unsafe(`
      CREATE SCHEMA ${schema};
      CREATE TABLE ${schema}.directus_users (id uuid PRIMARY KEY, email text, password text, first_name text, last_name text, status varchar(16) NOT NULL DEFAULT 'active');
      INSERT INTO ${schema}.directus_users VALUES (gen_random_uuid(), 'a@x.io', 'h', 'Ann', 'Lee', 'active'), (gen_random_uuid(), 'b@x.io', NULL, NULL, NULL, DEFAULT), (gen_random_uuid(), 'c@x.io', 'h', NULL, NULL, 'suspended');
      CREATE TABLE ${schema}.post (id int PRIMARY KEY, owner uuid REFERENCES ${schema}.directus_users(id));`);
  });
  afterAll(async () => {
    await sql.unsafe(`DROP SCHEMA ${schema} CASCADE`);
    await sql.close();
  });

  it('counts a users table in a schema whose name needs quoting', async () => {
    const odd = `${schema}"q`;
    await sql.unsafe(
      `CREATE SCHEMA "${odd.replace(/"/g, '""')}"; CREATE TABLE "${odd.replace(/"/g, '""')}".directus_users (id uuid PRIMARY KEY, email text, password text);`,
    );
    try {
      expect((await readPostgres(PG as string, odd)).users?.count).toBe(0);
    } finally {
      await sql.unsafe(`DROP SCHEMA "${odd.replace(/"/g, '""')}" CASCADE`);
    }
  });

  it('detects directus_users, counts it, and reads its rows for adopt users', async () => {
    const intro = await readPostgres(PG as string, schema);
    expect(intro.users).toMatchObject({
      kind: 'directus',
      key: 'directus_users',
      count: 3,
      local: true,
    });
    const { pgUserSource } = await import('./adopt-users.js');
    const rows = await pgUserSource(sql, intro.users!).page(null, 10);
    expect(rows.map((r) => [r.email, r.hash, r.name, r.blocked]).sort()).toEqual([
      ['a@x.io', 'h', 'Ann Lee', false],
      ['b@x.io', null, null, false],
      ['c@x.io', 'h', null, true],
    ]);
    const { plan } = buildPlan(intro, schema);
    expect(plan.tables.find((t) => t.name === 'directus_users')!.collection).toBeNull();
    expect(plan.columns.find((x) => x.table === 'post' && x.column === 'owner')!.field_type).toBe(
      'text',
    );
  });
});

// Supabase `auth.users` as GoTrue creates it (the columns adopt users reads, with their real
// types, defaults and the generated `confirmed_at`). The schema must be named `auth`, so the
// test runs only where the database has none.
describe.skipIf(!PG)('adopt plan: Supabase auth.users (PostgreSQL)', () => {
  let sql: InstanceType<typeof Bun.SQL>;
  let mine = false;
  beforeAll(async () => {
    sql = new Bun.SQL(PG as string);
    if ((await sql`SELECT 1 FROM pg_namespace WHERE nspname = 'auth'`).length) return;
    mine = true;
    await sql.unsafe(`
      CREATE SCHEMA auth;
      CREATE TABLE auth.users (
        instance_id uuid, id uuid PRIMARY KEY, aud varchar(255), role varchar(255),
        email varchar(255), encrypted_password varchar(255), email_confirmed_at timestamptz,
        raw_app_meta_data jsonb, raw_user_meta_data jsonb, created_at timestamptz,
        phone text UNIQUE DEFAULT NULL, phone_confirmed_at timestamptz,
        confirmed_at timestamptz GENERATED ALWAYS AS (LEAST(email_confirmed_at, phone_confirmed_at)) STORED,
        banned_until timestamptz, is_sso_user boolean NOT NULL DEFAULT false,
        deleted_at timestamptz, is_anonymous boolean NOT NULL DEFAULT false);
      CREATE UNIQUE INDEX users_email_partial_key ON auth.users (email) WHERE is_sso_user = false;
      INSERT INTO auth.users (id, email, encrypted_password, email_confirmed_at, raw_user_meta_data, banned_until, is_sso_user, deleted_at, is_anonymous) VALUES
        ('00000000-0000-0000-0000-000000000001', 'ann@x.io', '$2a$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234', now(), '{"full_name":"Ann Lee"}', NULL, false, NULL, false),
        ('00000000-0000-0000-0000-000000000002', 'ann@x.io', '', now(), '{"name":"Ann SSO"}', NULL, true, NULL, false),
        ('00000000-0000-0000-0000-000000000003', NULL, '', NULL, '{}', NULL, false, NULL, true),
        ('00000000-0000-0000-0000-000000000004', 'ban@x.io', '', NULL, NULL, now() + interval '1 day', false, NULL, false),
        ('00000000-0000-0000-0000-000000000005', 'old@x.io', '', NULL, NULL, now() - interval '1 day', false, NULL, false),
        ('00000000-0000-0000-0000-000000000006', 'gone@x.io', '', NULL, NULL, NULL, false, now(), false),
        ('00000000-0000-0000-0000-000000000007', 'gone2@x.io', '', NULL, NULL, now() + interval '1 day', false, now(), false);`);
  });
  afterAll(async () => {
    if (mine) await sql.unsafe(`DROP SCHEMA auth CASCADE`);
    await sql.close();
  });

  it('detects auth.users outside the plan schema and reads name, verified, no password, blocked', async () => {
    if (!mine) return;
    const intro = await readPostgres(PG as string, 'public');
    expect(intro.users).toMatchObject({
      kind: 'supabase',
      key: 'auth.users',
      count: 7,
      local: false,
    });
    const { pgUserSource } = await import('./adopt-users.js');
    const rows = await pgUserSource(sql, intro.users!).page(null, 10);
    expect(
      rows.map((r) => [
        r.key.slice(-1),
        r.email,
        r.hash?.slice(0, 7) ?? null,
        r.name,
        r.verified,
        r.blocked,
        // The end of a running ban, as an ISO instant; a deleted user's ban has none (ADR 0066).
        r.until && Math.round((Date.parse(r.until) - Date.now()) / 3_600_000),
      ]),
    ).toEqual([
      ['1', 'ann@x.io', '$2a$10$', 'Ann Lee', true, false, null],
      ['2', 'ann@x.io', null, 'Ann SSO', true, false, null],
      ['3', null, null, null, false, false, null],
      ['4', 'ban@x.io', null, null, false, true, 24],
      ['5', 'old@x.io', null, null, false, false, null],
      ['6', 'gone@x.io', null, null, false, true, null],
      ['7', 'gone2@x.io', null, null, false, true, null],
    ]);
    expect(rows[3]!.until).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    // Paging resumes after the last key.
    expect((await pgUserSource(sql, intro.users!).page(rows[3]!.key, 10)).length).toBe(3);
  });
});

describe('adopt plan: files', () => {
  const c = (name: string) => ({
    name,
    sourceType: 'uuid',
    nullable: true,
    generated: false,
    mapped: { type: 'uuid', changes: false, note: '' },
  });
  const manual = { policies: [], triggers: [], functions: [], views: [] };
  const files = (local: boolean) => ({
    kind: (local ? 'directus' : 'supabase') as 'directus' | 'supabase',
    schema: local ? 'public' : 'storage',
    table: local ? 'directus_files' : 'objects',
    key: local ? 'directus_files' : 'storage.objects',
    idCol: 'id',
    pathExpr: '"filename_disk"',
    nameExpr: '"filename_disk"',
    ownerExpr: null,
    publicExpr: null,
    folders: null,
    local,
    count: 4,
  });
  const fkTo = (refSchema: string, refTable: string) => ({
    cols: ['cover'],
    refTable,
    refSchema,
    refCols: ['id'],
    onDelete: 'CASCADE',
    onUpdate: 'NO ACTION',
  });
  const post = (fk: ReturnType<typeof fkTo>) => ({
    name: 'post',
    columns: [c('id'), c('cover')],
    pk: ['id'],
    uniques: [],
    fks: [fk],
  });

  it('a foreign key to the files table becomes a file field; the Directus files table is no collection', () => {
    const { files: out, plan } = buildPlan(
      {
        kind: 'postgres',
        manual,
        files: files(true),
        tables: [
          { name: 'directus_files', columns: [c('id')], pk: ['id'], uniques: [], fks: [] },
          post(fkTo('public', 'directus_files')),
        ],
      },
      'public',
    );
    expect(
      JSON.parse(out['collections/post.json']).fields.find((f: any) => f.name === 'cover'),
    ).toEqual({
      name: 'cover',
      type: 'file',
    });
    expect(out['collections/post.json']).not.toContain('relations');
    expect(out['collections/directus_files.json']).toBeUndefined();
    expect(plan.tables.find((t) => t.name === 'directus_files')!.notes.join()).toContain(
      'adopt files',
    );
    const col = plan.columns.find((x) => x.column === 'cover')!;
    expect(col.changes_type).toBe(true);
    expect(col.note).toContain('adopt files');
    expect(plan.files).toEqual({ kind: 'directus', table: 'directus_files', count: 4 });
  });

  it('a foreign key to a same-named table in another schema is not a file reference', () => {
    const { files: out } = buildPlan(
      {
        kind: 'postgres',
        manual,
        files: files(true),
        tables: [post(fkTo('other', 'directus_files'))],
      },
      'public',
    );
    expect(out['collections/post.json']).not.toContain('"file"');
  });

  it('says it found no files in a SQLite source', () => {
    const q = quiet();
    const path = join(base, 'nofiles.db');
    const db = new Database(path);
    db.run('CREATE TABLE t (id integer primary key)');
    db.close();
    return adoptPlanCommand({ source: path, out: join(base, 'nofiles') })
      .then(() => {
        expect(q.log.mock.calls.flat().join('\n')).toContain('Files: none (SQLite');
      })
      .finally(q.restore);
  });
});

describe.skipIf(!PG)('adopt plan: files (PostgreSQL)', () => {
  const schema = `adopt_f_${Date.now().toString(36)}`;
  let sql: InstanceType<typeof Bun.SQL>;
  beforeAll(async () => {
    sql = new Bun.SQL(PG as string);
    await sql.unsafe(`
      CREATE SCHEMA ${schema};
      CREATE TABLE ${schema}.directus_files (id uuid PRIMARY KEY, filename_disk text, filename_download text, type text, filesize bigint, uploaded_by uuid, folder uuid);
      CREATE TABLE ${schema}.directus_folders (id uuid PRIMARY KEY, name text, parent uuid);
      INSERT INTO ${schema}.directus_folders VALUES
        ('00000000-0000-0000-0000-0000000000f1', 'Site', NULL),
        ('00000000-0000-0000-0000-0000000000f2', 'Covers', '00000000-0000-0000-0000-0000000000f1');
      INSERT INTO ${schema}.directus_files VALUES
        ('00000000-0000-0000-0000-000000000001', 'disk1.png', 'Cover.png', 'image/png', 10, '00000000-0000-0000-0000-0000000000aa', '00000000-0000-0000-0000-0000000000f2'),
        ('00000000-0000-0000-0000-000000000002', 'disk2.bin', NULL, NULL, NULL, NULL, NULL);
      CREATE TABLE ${schema}.post (id int PRIMARY KEY, cover uuid REFERENCES ${schema}.directus_files(id));
`);
  });
  afterAll(async () => {
    await sql.unsafe(`DROP SCHEMA ${schema} CASCADE`);
    await sql.close();
  });

  it('detects directus_files, counts it and reads path, name and owner for adopt files', async () => {
    const intro = await readPostgres(PG as string, schema);
    expect(intro.files).toMatchObject({
      kind: 'directus',
      key: 'directus_files',
      count: 2,
      local: true,
    });
    const { pgFileSource } = await import('./adopt-files.js');
    const rows = await pgFileSource(sql, intro.files!).page(null, 10);
    expect(rows.map((r) => [r.path, r.name, r.owner, r.folder, r.public])).toEqual([
      ['disk1.png', 'Cover.png', '00000000-0000-0000-0000-0000000000aa', ['Site', 'Covers'], false],
      ['disk2.bin', 'disk2.bin', null, [], false],
    ]);
    const { plan } = buildPlan(intro, schema);
    expect(plan.tables.find((t) => t.name === 'directus_files')!.collection).toBeNull();
    expect(plan.columns.find((x) => x.table === 'post' && x.column === 'cover')!.field_type).toBe(
      'file',
    );
  });

  it('a failing source query says what failed, by code, and the page is one read-only transaction', async () => {
    const { pgFileSource } = await import('./adopt-files.js');
    const intro = await readPostgres(PG as string, schema);
    const src = pgFileSource(sql, { ...intro.files!, table: 'nope' });
    await expect(src.page(null, 1)).rejects.toThrow(/^source query failed: [A-Z0-9_]+$/);
    await expect(
      pgFileSource(sql, {
        ...intro.files!,
        nameExpr: `(SELECT 1 FROM ${schema}.post LIMIT 0)::text`,
      }).page(null, 1),
    ).resolves.toBeDefined();
    await sql.unsafe(
      `CREATE FUNCTION ${schema}.w() RETURNS text LANGUAGE sql AS 'INSERT INTO ${schema}.post VALUES (99, NULL) RETURNING ''x''::text'`,
    );
    await expect(
      pgFileSource(sql, { ...intro.files!, nameExpr: `${schema}.w()` }).page(null, 1),
    ).rejects.toThrow('source query failed');
  });

  it('detects the Supabase storage.objects shape: bucket/name path, last segment as name, owner_id', async () => {
    // `storage` is Supabase's fixed schema name: made here only when the test database has none.
    const had = (await sql`SELECT 1 FROM pg_namespace WHERE nspname = 'storage'`).length > 0;
    if (had) return;
    await sql.unsafe(`CREATE SCHEMA storage;
      CREATE TABLE storage.objects (id uuid PRIMARY KEY, bucket_id text, name text, owner uuid, owner_id text, metadata jsonb);
      CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean);
      INSERT INTO storage.buckets VALUES ('avatars', 'avatars', true), ('docs', 'docs', false);
      INSERT INTO storage.objects VALUES
        ('00000000-0000-0000-0000-000000000003', 'avatars', 'u/me.png', NULL, 'owner-1', '{}'),
        ('00000000-0000-0000-0000-000000000004', 'docs', 'old.pdf', '00000000-0000-0000-0000-0000000000bb', NULL, '{}')`);
    try {
      const intro = await readPostgres(PG as string, 'public');
      expect(intro.files).toMatchObject({
        kind: 'supabase',
        key: 'storage.objects',
        count: 2,
        local: false,
      });
      const { pgFileSource } = await import('./adopt-files.js');
      expect(await pgFileSource(sql, intro.files!).page(null, 10)).toEqual([
        {
          key: '00000000-0000-0000-0000-000000000003',
          path: 'avatars/u/me.png',
          name: 'me.png',
          owner: 'owner-1',
          folder: ['avatars', 'u'],
          public: true,
        },
        {
          key: '00000000-0000-0000-0000-000000000004',
          path: 'docs/old.pdf',
          name: 'old.pdf',
          owner: '00000000-0000-0000-0000-0000000000bb',
          folder: ['docs'],
          public: false,
        },
      ]);
    } finally {
      await sql.unsafe('DROP SCHEMA storage CASCADE');
    }
  });
});
