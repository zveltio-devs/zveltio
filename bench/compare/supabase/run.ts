#!/usr/bin/env bun
/**
 * The same work on Zveltio and on Supabase, on this machine, one after the other.
 * Each side is what its own command starts for local work (`zveltio local`,
 * `supabase start`), with its own defaults. Setup and method: README.md here.
 *
 *   bun bench/compare/supabase/run.ts [zveltio|supabase]
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { $ } from 'bun';
import { percentile } from '../../lib/stats.js';

const ROWS = Number(process.env.BENCH_ROWS ?? 10_000);
const ONE = Number(process.env.BENCH_ITERATIONS ?? 300);
const TEN = ONE * 5;
const IDLE_S = Number(process.env.BENCH_IDLE_S ?? 60);
const CLI = resolve(import.meta.dir, '../../../packages/cli/src/index.ts');

type Headers = Record<string, string>;
/** One product: how to start it, and the same six requests in its own words. */
interface Side {
  name: string;
  start(): Promise<void>;
  /** An account, signed in. */
  account(email: string): Promise<Headers>;
  folder(as: Headers): Promise<string>;
  many(as: Headers, notes: object[]): Promise<void>;
  create(as: Headers, note: object): Promise<string>;
  get(as: Headers, id: string): Promise<void>;
  list(as: Headers, folder: boolean): Promise<Record<string, unknown>[]>;
  /** Calls `seen` with the title of each new note; resolves once it listens. */
  listen(as: Headers, seen: (title: string) => void): Promise<() => void>;
  containers(): Promise<string[]>;
  stop(): Promise<void>;
}

const LIST = 20;
const PASSWORD = 'correct horse battery';

async function ask<T>(url: string, headers: Headers, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : null) as T;
}

function zveltio(work: string): Side {
  const url = 'http://localhost:3000';
  const env = { ...process.env, XDG_CONFIG_HOME: join(work, 'config') };
  const image = process.env.ZVELTIO_IMAGE;
  const files = {
    'schema/zveltio-schema.json': { format: 3 },
    'schema/roles.json': {
      roles: [
        {
          name: 'member',
          permissions: ['folders', 'notes'].map((resource) => ({
            resource,
            actions: ['read', 'create', 'update', 'delete'],
          })),
        },
      ],
    },
    'schema/collections/folders.json': {
      name: 'folders',
      fields: [{ name: 'name', type: 'text', required: true }],
      rowRules: [{ role: '*', field: 'created_by', op: 'eq', value: 'user_id' }],
    },
    'schema/collections/notes.json': {
      name: 'notes',
      fields: [
        { name: 'title', type: 'text', required: true },
        { name: 'body', type: 'text' },
        { name: 'done', type: 'boolean' },
        { name: 'folder', type: 'm2o', options: { related_collection: 'folders' } },
      ],
      rowRules: [{ role: '*', field: 'created_by', op: 'eq', value: 'user_id' }],
    },
  };
  const project = async () =>
    (await $`docker compose ls -a --format json`.quiet().text()).match(
      /"(zveltio-bench-[a-z0-9]+)"/,
    )?.[1];
  const app = join(work, 'bench');
  return {
    name: 'Zveltio',
    async start() {
      mkdirSync(join(app, 'schema/collections'), { recursive: true });
      mkdirSync(join(app, '.zveltio'));
      for (const [path, content] of Object.entries(files)) {
        writeFileSync(join(app, path), JSON.stringify(content));
      }
      // Accounts of one's own, and no request limit for this machine: Supabase has none here.
      writeFileSync(
        join(app, '.zveltio/.env'),
        'ZVELTIO_REGISTRATION_ENABLED=1\nRATE_LIMIT_ALLOWLIST=127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16\n',
      );
      const args = image ? ['--image', image] : [];
      await $`bun ${CLI} local ${args}`.cwd(app).env(env).quiet();
    },
    async account(email) {
      const res = await fetch(`${url}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: PASSWORD, name: email }),
      });
      const token = res.headers.get('set-auth-token');
      if (!token) throw new Error(`sign-up: ${res.status} ${await res.text()}`);
      return { Authorization: `Bearer ${token}` };
    },
    folder: async (as) =>
      (await ask<{ id: string }>(`${url}/api/data/folders`, as, 'POST', { name: 'Work' })).id,
    many: (as, records) => ask(`${url}/api/data/notes/bulk`, as, 'POST', { records }),
    create: async (as, note) =>
      (await ask<{ id: string }>(`${url}/api/data/notes`, as, 'POST', note)).id,
    get: (as, id) => ask(`${url}/api/data/notes/${id}`, as),
    list: async (as, folder) => {
      const query = `sort=created_at&order=desc&limit=${LIST}&count=none${folder ? '&expand=folder' : ''}`;
      const page = await ask<{ records: Record<string, unknown>[] }>(
        `${url}/api/data/notes?${query}`,
        as,
      );
      return page.records.map((r) => ({ ...r, folder: r.folder_expanded }));
    },
    async listen(as, seen) {
      const { ZveltioRealtime } = await import('../../../packages/sdk/src/realtime.js');
      const live = new ZveltioRealtime(url, { headers: as });
      live.connect();
      live.subscribe('notes', (m) => seen(String((m.data as { title?: string })?.title)));
      await Bun.sleep(2000);
      return () => live.disconnect();
    },
    containers: async () =>
      (await $`docker compose -p ${await project()} ps -q`.quiet().text()).trim().split('\n'),
    async stop() {
      const name = await project();
      if (name) await $`docker compose -p ${name} down --volumes`.quiet().nothrow();
    },
  };
}

function supabase(work: string): Side {
  const url = 'http://127.0.0.1:54321';
  const app = join(work, 'sb-bench');
  const cli = process.env.SUPABASE_CLI ?? 'supabase';
  const env = { ...process.env, SUPABASE_TELEMETRY_DISABLED: '1', DO_NOT_TRACK: '1' };
  let key = '';
  // What their guide on row level security recommends: the user's id in a
  // subquery, policies for signed-in people only, and an index on its column.
  const migration = `
    create table folders (
      id uuid primary key default gen_random_uuid(),
      created_at timestamptz not null default now(),
      created_by uuid not null default auth.uid() references auth.users,
      name text not null
    );
    create table notes (
      id uuid primary key default gen_random_uuid(),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      created_by uuid not null default auth.uid() references auth.users,
      title text not null, body text, done boolean,
      folder uuid references folders
    );
    create index on folders (created_by);
    create index on notes (created_by, created_at desc);
    create index on notes (folder);
    alter table folders enable row level security;
    alter table notes enable row level security;
    create policy own on folders to authenticated
      using ((select auth.uid()) = created_by) with check ((select auth.uid()) = created_by);
    create policy own on notes to authenticated
      using ((select auth.uid()) = created_by) with check ((select auth.uid()) = created_by);
    grant select, insert, update, delete on folders, notes to authenticated;
    alter publication supabase_realtime add table notes;`;
  const rest = `${url}/rest/v1`;
  return {
    name: 'Supabase',
    async start() {
      mkdirSync(join(app, 'supabase/migrations'), { recursive: true });
      if (!(await Bun.file(join(app, 'supabase/config.jsonc')).exists())) {
        await $`${cli} init --yes`.cwd(app).env(env).quiet();
      }
      writeFileSync(join(app, 'supabase/migrations/20260101000000_notes.sql'), migration);
      await $`${cli} start`.cwd(app).env(env).quiet();
      const status = JSON.parse(await $`${cli} status -o json`.cwd(app).env(env).quiet().text());
      key = status.PUBLISHABLE_KEY ?? status.ANON_KEY;
    },
    async account(email) {
      const { access_token } = await ask<{ access_token: string }>(
        `${url}/auth/v1/signup`,
        { apikey: key },
        'POST',
        { email, password: PASSWORD },
      );
      return { apikey: key, Authorization: `Bearer ${access_token}` };
    },
    folder: async (as) =>
      (
        await ask<{ id: string }[]>(
          `${rest}/folders`,
          { ...as, Prefer: 'return=representation' },
          'POST',
          { name: 'Work' },
        )
      )[0]!.id,
    many: (as, notes) => ask(`${rest}/notes`, as, 'POST', notes),
    // As `.insert(note).select()`: Zveltio answers the record it made.
    create: async (as, note) =>
      (
        await ask<{ id: string }[]>(
          `${rest}/notes`,
          { ...as, Prefer: 'return=representation' },
          'POST',
          note,
        )
      )[0]!.id,
    get: (as, id) =>
      ask(`${rest}/notes?select=*&id=eq.${id}`, {
        ...as,
        Accept: 'application/vnd.pgrst.object+json',
      }),
    list: async (as, folder) => {
      const query = `select=*${folder ? ',folders(*)' : ''}&order=created_at.desc&limit=${LIST}`;
      const notes = await ask<Record<string, unknown>[]>(`${rest}/notes?${query}`, as);
      return notes.map((n) => ({ ...n, folder: n.folders }));
    },
    async listen(as, seen) {
      const ws = new WebSocket(
        `${url.replace('http', 'ws')}/realtime/v1/websocket?apikey=${key}&vsn=1.0.0`,
      );
      await new Promise((r) => ws.addEventListener('open', r, { once: true }));
      const ready = Promise.withResolvers<void>();
      ws.addEventListener('message', ({ data }) => {
        const m = JSON.parse(String(data));
        // The join is answered first; the changes flow once `system` says so.
        if (m.event === 'system' && m.payload?.status === 'ok') ready.resolve();
        if (m.event === 'postgres_changes') seen(m.payload.data.record.title);
      });
      const change = { event: 'INSERT', schema: 'public', table: 'notes' };
      ws.send(
        JSON.stringify({
          topic: 'realtime:notes',
          event: 'phx_join',
          ref: '1',
          payload: {
            config: { postgres_changes: [change] },
            access_token: as.Authorization!.slice(7),
          },
        }),
      );
      const late = setTimeout(() => ready.reject(new Error('realtime did not subscribe')), 30_000);
      await ready.promise;
      clearTimeout(late);
      await Bun.sleep(2000);
      return () => ws.close();
    },
    containers: async () =>
      (await $`docker ps -q --filter name=supabase_`.quiet().text()).trim().split('\n'),
    async stop() {
      await $`${cli} stop --no-backup`.cwd(app).env(env).quiet().nothrow();
    },
  };
}

/** What `docker stats` counts: the file cache that can be given back is not in it. */
async function memory(ids: string[]): Promise<number> {
  const units: Record<string, number> = { KiB: 1 / 1024, MiB: 1, GiB: 1024 };
  const lines = await $`docker stats --no-stream --format ${'{{.MemUsage}}'} ${ids}`.quiet().text();
  return Math.round(
    lines
      .trim()
      .split('\n')
      .reduce((sum, line) => {
        const [, n, unit] = line.match(/^([\d.]+)(\w+)/)!;
        return sum + Number(n) * units[unit!]!;
      }, 0),
  );
}

interface Timed {
  p50: number;
  p95: number;
  perSecond: number;
}

async function timed(times: number, clients: number, work: (i: number) => Promise<unknown>) {
  for (let i = 0; i < 30; i++) await work(-1 - i);
  const samples: number[] = [];
  let next = 0;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: clients }, async () => {
      while (next < times) {
        const i = next++;
        const t = performance.now();
        await work(i);
        samples.push(performance.now() - t);
      }
    }),
  );
  const s = (performance.now() - started) / 1000;
  return {
    p50: percentile(samples, 50),
    p95: percentile(samples, 95),
    perSecond: Math.round(times / s),
  } satisfies Timed;
}

async function measure(side: Side) {
  const say = (text: string) => console.error(`  ${side.name}: ${text}`);
  const t = performance.now();
  await side.start();
  const start = (performance.now() - t) / 1000;
  say(`started in ${start.toFixed(1)} s`);
  try {
    await Bun.sleep(IDLE_S * 1000);
    const containers = await side.containers();
    const idle = await memory(containers);
    say(`${containers.length} containers, ${idle} MB idle`);

    const ana = await side.account('ana@example.com');
    const ion = await side.account('ion@example.com');
    const note = (i: number) => ({
      title: `Note ${i}`,
      body: 'What was agreed on the phone, in two short sentences. The rest is in the contract.',
      done: i % 3 === 0,
    });
    const folders = new Map([
      [ana, await side.folder(ana)],
      [ion, await side.folder(ion)],
    ]);
    // Half the notes are someone else's, so the rule has something to hide.
    for (let i = 0; i < ROWS; i += 500) {
      for (const [who, folder] of folders) {
        const batch = Array.from({ length: 500 }, (_, k) => ({ ...note(i + k), folder }));
        await side.many(who, batch);
      }
    }
    say(`${2 * ROWS} notes`);
    const ids: string[] = [];
    const folder = folders.get(ana)!;
    const cases: Record<string, (i: number) => Promise<unknown>> = {
      create: async (i) => ids.push(await side.create(ana, { ...note(i), folder })),
      get: (i) => side.get(ana, ids[Math.abs(i) % ids.length]!),
      list: () => side.list(ana, false),
      'list with its folder': () => side.list(ana, true),
    };
    const seen = await side.list(ion, true);
    if (seen.length !== LIST || (seen[0]!.folder as { name?: string })?.name !== 'Work') {
      throw new Error(`${side.name} does not list what was asked: ${JSON.stringify(seen[0])}`);
    }
    const results: Record<string, { one: Timed; ten: Timed }> = {};
    for (const [name, work] of Object.entries(cases)) {
      results[name] = { one: await timed(ONE, 1, work), ten: await timed(TEN, 10, work) };
      say(`${name}: ${results[name].one.p50.toFixed(1)} ms, ${results[name].ten.perSecond}/s`);
    }

    const waiting = new Map<string, (at: number) => void>();
    const close = await side.listen(ana, (title) => waiting.get(title)?.(performance.now()));
    const live: number[] = [];
    for (let i = 0; i < 50; i++) {
      const title = `live ${i}`;
      const arrived = new Promise<number>((r) => waiting.set(title, r));
      const sent = performance.now();
      await side.create(ana, { title });
      live.push((await arrived) - sent);
      await Bun.sleep(100);
    }
    close();
    say(`realtime ${percentile(live, 50).toFixed(0)} ms`);
    return {
      start,
      containers: containers.length,
      idle,
      worked: await memory(containers),
      results,
      realtime: { p50: percentile(live, 50), p95: percentile(live, 95) },
    };
  } finally {
    await side.stop();
  }
}

const only = process.argv[2];
const work = mkdtempSync(join(tmpdir(), 'zv-compare-'));
const out: Record<string, Awaited<ReturnType<typeof measure>>> = {};
try {
  for (const make of [zveltio, supabase]) {
    if (only && make.name !== only) continue;
    const side = make(work);
    out[side.name] = await measure(side);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

const sides = Object.keys(out);
const row = (name: string, value: (s: (typeof out)[string]) => string) =>
  console.log(`| ${name} | ${sides.map((s) => value(out[s]!)).join(' | ')} |`);
const ms = (n: number) => `${n.toFixed(1)} ms`;
console.log(`\n| | ${sides.join(' | ')} |\n|---|${sides.map(() => '---|').join('')}`);
row('Containers', (s) => String(s.containers));
row('Start, images on the machine', (s) => `${s.start.toFixed(0)} s`);
row(`Memory, ${IDLE_S} s after the start`, (s) => `${s.idle} MB`);
row('Memory, after the work below', (s) => `${s.worked} MB`);
const names = Object.keys(out[sides[0]!]!.results);
for (const name of names) {
  row(`${name}, one at a time: p50 / p95`, (s) => {
    const { one } = s.results[name]!;
    return `${ms(one.p50)} / ${ms(one.p95)}`;
  });
}
for (const name of names)
  row(`${name}, ten at a time`, (s) => `${s.results[name]!.ten.perSecond}/s`);
row('Write to realtime event: p50 / p95', (s) => `${ms(s.realtime.p50)} / ${ms(s.realtime.p95)}`);
