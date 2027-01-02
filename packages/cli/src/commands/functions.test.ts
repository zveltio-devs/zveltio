// Functions as files: what is read, what is built, what a deploy changes, what a pull keeps.
import { afterAll, afterEach, beforeAll, expect, it, spyOn } from 'bun:test';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveSession } from '../lib/engine-session.js';
import {
  builtCode,
  changesTo,
  deployFunctions,
  fromEngine,
  functionsDevCommand,
  functionsPullCommand,
  readFunctions,
  variablesOf,
} from './functions.js';

const root = mkdtempSync(join(tmpdir(), 'zv-functions-'));
const dir = join(root, 'functions');
const URL_ = 'https://e.test';
const realFetch = globalThis.fetch;
const xdg = process.env.XDG_CONFIG_HOME;
const PLAIN = 'async function handler(request, env) {\n  return { status: 200, body: 1 };\n}\n';

beforeAll(() => {
  process.env.XDG_CONFIG_HOME = root;
  saveSession(URL_, 'session');
  cpSync(join(import.meta.dir, '../test-fixtures/local/functions'), dir, { recursive: true });
  writeFileSync(join(dir, 'plain.js'), PLAIN);
});
afterAll(() => {
  if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = xdg;
  rmSync(root, { recursive: true, force: true });
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const row = (over: object = {}) => ({
  id: 'f1',
  name: 'plain',
  code: PLAIN,
  display_name: 'plain',
  description: null,
  http_method: 'POST',
  timeout_ms: 30_000,
  is_active: true,
  egress: null,
  env_vars: {},
  ...over,
});

/** An engine that has `rows` and keeps what it is sent. */
function engine(rows: ReturnType<typeof row>[]) {
  const sent: { method: string; path: string; body: Record<string, unknown> }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname.replace('/api/edge-functions', '');
    const method = init?.method ?? 'GET';
    if (method !== 'GET') {
      sent.push({ method, path, body: JSON.parse(String(init?.body ?? '{}')) });
      return Response.json({ function: { id: 'new' } });
    }
    return Response.json(
      path ? { function: rows.find((r) => `/${r.id}` === path) } : { functions: rows },
    );
  }) as typeof fetch;
  return sent;
}

it('sends a lone handler as it is written, and builds one that imports into one script', async () => {
  expect(await builtCode(join(dir, 'plain.js'))).toBe(PLAIN);
  const built = await builtCode(join(dir, 'order-total.ts'));
  expect(built).not.toMatch(/^\s*(import|export)\b/m);
  const handler = new Function(`${built}\nreturn handler;`)();
  expect(
    await handler({ body: { lines: [{ price: 2 }, { price: 3 }] } }, { GREETING: 'hi' }),
  ).toEqual({ status: 200, body: { total: 5, greeting: 'hi' } });
});

it('says why a file cannot be deployed', async () => {
  const bad = join(root, 'bad');
  cpSync(dir, bad, { recursive: true });
  writeFileSync(join(bad, 'plain.json'), '{"env":{"KEY":"secret"}}');
  await expect(readFunctions(bad)).rejects.toThrow('"env" is a list of names');
  writeFileSync(join(bad, 'plain.json'), '{"timeout":1}');
  await expect(readFunctions(bad)).rejects.toThrow('unknown "timeout"');
  writeFileSync(join(bad, 'named.ts'), 'export const handler = () => 1;');
  await expect(readFunctions(bad, ['named'])).rejects.toThrow('export default');
  await expect(readFunctions(bad, ['none'])).rejects.toThrow('There is no none');
});

it('finds what differs, whatever the order of hosts and variables', async () => {
  const files = await readFunctions(dir);
  expect(files.map((f) => f.name)).toEqual(['order-total', 'plain']);
  const plain = files[1]!;
  const live = fromEngine(row({ egress: ['b.test', 'a.test'], env_vars: { B: '•', A: '•' } }));
  const equal = {
    ...plain,
    settings: { ...live.settings, egress: ['a.test', 'b.test'], env: ['B', 'A'] },
  };
  expect(changesTo([equal], [live])).toEqual([]);
  expect(changesTo([equal], [live], { A: '1', C: '2' })[0]?.what).toEqual(['value of A']);
  const changed = { ...plain, code: 'x', settings: { ...live.settings, public: true } };
  expect(changesTo([changed], [live])[0]?.what).toEqual(['code', 'public']);
  expect(changesTo([], [live]).map((c) => c.kind)).toEqual(['delete']);
});

it('keeps a value the engine has, sends a given one, and names one nobody has', () => {
  const live = fromEngine(row({ env_vars: { KEPT: '•', ZVELTIO_PUBLIC: 'true' } }));
  const file = { ...live, settings: { ...live.settings, env: ['KEPT', 'GIVEN', 'NONE'] } };
  expect(live.settings.public).toBe(true);
  expect(variablesOf({ file, live }, { GIVEN: 'v', OTHER: 'w' })).toEqual({
    env_vars: { KEPT: '••••••••', GIVEN: 'v', ZVELTIO_PUBLIC: 'true' },
    missing: ['NONE'],
  });
});

it('refuses a deploy with a variable that has no value, before it sends anything', async () => {
  const sent = engine([]);
  await expect(deployFunctions([], { dir, url: URL_, yes: true })).rejects.toThrow('GREETING');
  expect(sent).toEqual([]);
});

it('deploys what differs, and leaves what only the engine has unless told', async () => {
  const log = spyOn(console, 'log').mockImplementation(() => {});
  const env = join(root, 'values');
  writeFileSync(env, 'GREETING=hi\n');
  const rows = [row({ is_active: false }), row({ id: 'f2', name: 'old' })];
  const opts = { dir, url: URL_, yes: true, envFile: env };
  let sent = engine(rows);
  expect(await deployFunctions([], opts)).toBe(2);
  expect(sent.map((s) => `${s.method} ${s.path}`)).toEqual(['POST ', 'PATCH /f1']);
  expect(sent[0]?.body).toMatchObject({
    name: 'order-total',
    egress: [],
    env_vars: { GREETING: 'hi' },
  });
  expect(sent[1]?.body).toMatchObject({ is_active: true, code: PLAIN });
  sent = engine(rows);
  await deployFunctions([], { ...opts, prune: true });
  expect(sent.map((s) => s.method)).toContain('DELETE');
  log.mockRestore();
});

it('makes a function that is off without ever turning it on', async () => {
  const log = spyOn(console, 'log').mockImplementation(() => {});
  const off = join(root, 'off');
  cpSync(join(dir, 'plain.js'), join(off, 'plain.js'));
  writeFileSync(join(off, 'plain.json'), '{"is_active":false,"public":true}');
  const sent = engine([]);
  await deployFunctions([], { dir: off, url: URL_, yes: true });
  expect(sent[0]?.body).toEqual({ name: 'plain', http_method: 'POST' });
  expect(sent[1]?.body).toMatchObject({ is_active: false, env_vars: { ZVELTIO_PUBLIC: 'true' } });
  log.mockRestore();
});

it('pulls into the file that is there, and never writes a build over its source', async () => {
  const log = spyOn(console, 'log').mockImplementation(() => {});
  const source = readFileSync(join(dir, 'order-total.ts'), 'utf8');
  const built = await builtCode(join(dir, 'order-total.ts'));
  engine([
    row({ code: '// new\n', timeout_ms: 5000 }),
    row({ id: 'f2', name: 'order-total', code: built, env_vars: { GREETING: '•' } }),
  ]);
  await functionsPullCommand([], { dir, url: URL_ });
  expect(readFileSync(join(dir, 'plain.js'), 'utf8')).toBe('// new\n');
  expect(JSON.parse(readFileSync(join(dir, 'plain.json'), 'utf8'))).toEqual({ timeout_ms: 5000 });
  expect(readFileSync(join(dir, 'order-total.ts'), 'utf8')).toBe(source);
  log.mockRestore();
});

it('watches for an engine on this machine only', async () => {
  const error = spyOn(console, 'error').mockImplementation(() => {});
  const exit = spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('exit');
  }) as never);
  await expect(functionsDevCommand({ dir, url: URL_ })).rejects.toThrow('exit');
  expect(String(error.mock.calls[0]?.[0])).toContain('not on this machine');
  exit.mockRestore();
  error.mockRestore();
});
