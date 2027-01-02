/**
 * `zveltio functions`: edge functions as files. `functions/<name>.ts` is the
 * code and `functions/<name>.json` what the engine keeps beside it: the method,
 * the hosts it may reach, the names of its variables. Values are never written.
 *
 * There is no second runner here: a function runs in an engine, the one of
 * `zveltio local` while it is being written, so it behaves there as it will
 * after the deploy.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, watch, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import {
  engineConfigFetch,
  engineFetch,
  type EngineTarget,
  engineUrlOf,
  errorOf,
} from '../lib/engine-session.js';
import { promptLine } from '../lib/prompt.js';
import { sessionCall } from './schema.js';

/** What the engine shows, and takes back, for a value it already has. */
const KEPT = '••••••••';
const PUBLIC = 'ZVELTIO_PUBLIC';
const NAME = /^[a-z0-9-]+$/;

/** What `<name>.json` holds. Everything is optional; these are the defaults. */
const DEFAULTS = {
  display_name: '',
  description: '',
  http_method: 'POST',
  timeout_ms: 30_000,
  is_active: true,
  /** Anyone may call it, with no session and no key. */
  public: false,
  /** Hosts it may reach; null declares nothing. */
  egress: null as string[] | null,
  /** The names of its variables. */
  env: [] as string[],
};
export type FunctionSettings = typeof DEFAULTS;
export interface FunctionFile {
  name: string;
  code: string;
  settings: FunctionSettings;
}
interface Live extends FunctionFile {
  id: string;
}
interface Row {
  id: string;
  name: string;
  code: string;
  display_name: string | null;
  description: string | null;
  http_method: string;
  timeout_ms: number;
  is_active: boolean;
  egress: string[] | null;
  env_vars: Record<string, string>;
}

const BUILT = '// Built by `zveltio functions`';

/**
 * The code to send. A file that is one `handler` goes as it is written. One that
 * imports or exports is built into a single script first, because the engine
 * runs a function with no modules: its default export is the handler.
 */
export async function builtCode(file: string): Promise<string> {
  const source = readFileSync(file, 'utf8');
  const { imports, exports } = new Bun.Transpiler({ loader: 'ts' }).scan(source);
  if (exports.length === 0 && imports.length === 0) return source;
  if (!exports.includes('default')) {
    throw new Error(
      `${file}: a function that imports or exports needs \`export default async function handler(request, env)\`.`,
    );
  }
  const build = await Bun.build({
    entrypoints: [resolve(file)],
    root: resolve(dirname(file)),
    target: 'browser',
    format: 'esm',
    throw: false,
  });
  if (!build.success) throw new Error(`${file}: ${build.logs.map(String).join('\n')}`);
  const text = (await build.outputs[0]!.text())
    // The paths in Bun's own comments depend on where the command was run from.
    .replace(/^\/\/ (\S+\.[cm]?[jt]sx?)$/gm, (_, path: string) => `// ${basename(path)}`)
    .trimEnd();
  const tail = /\nexport \{\s*([\w$]+) as default,?\s*\};$/.exec(`\n${text}`);
  if (!tail) throw new Error(`${file}: export the handler alone, as the default export.`);
  const body = `\n${text}`.slice(0, tail.index).trim();
  return `${BUILT} from ${basename(file)}: edit that file.\nconst handler = (() => {\n${body}\nreturn ${tail[1]};\n})();\n`;
}

function settingsOf(path: string): FunctionSettings {
  if (!existsSync(path)) return { ...DEFAULTS };
  let given: unknown;
  try {
    given = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`${path} is not valid JSON: ${(e as Error).message}`);
  }
  if (!given || typeof given !== 'object' || Array.isArray(given)) {
    throw new Error(`${path} must be an object.`);
  }
  const unknown = Object.keys(given).filter((k) => !Object.hasOwn(DEFAULTS, k));
  if (unknown.length > 0) {
    throw new Error(
      `${path}: unknown ${unknown.map((k) => `"${k}"`).join(', ')}. It takes ${Object.keys(DEFAULTS).join(', ')}.`,
    );
  }
  const settings = { ...DEFAULTS, ...given } as FunctionSettings;
  if (!Array.isArray(settings.env) || settings.env.some((v) => typeof v !== 'string')) {
    throw new Error(`${path}: "env" is a list of names; their values go in --env-file.`);
  }
  if (settings.env.includes(PUBLIC)) throw new Error(`${path}: write "public": true instead.`);
  return settings;
}

/** The functions of `dir`: each `<name>.ts` or `.js` in it. What starts with `_`, and folders, are for sharing. */
export async function readFunctions(
  dir: string,
  only: readonly string[] = [],
): Promise<FunctionFile[]> {
  if (!existsSync(dir)) throw new Error(`There is no ${dir} here.`);
  const found = new Map<string, string>();
  for (const f of readdirSync(dir, { withFileTypes: true })) {
    if (!f.isFile() || !/\.[jt]s$/.test(f.name) || /^_|\.d\.ts$|\.test\.[jt]s$/.test(f.name)) {
      continue;
    }
    const name = f.name.slice(0, -3);
    if (!NAME.test(name)) {
      throw new Error(`${join(dir, f.name)}: a name has small letters, digits and "-" only.`);
    }
    if (found.has(name)) throw new Error(`${name} is there twice, as .ts and as .js.`);
    found.set(name, join(dir, f.name));
  }
  const missing = only.filter((n) => !found.has(n));
  if (missing.length > 0) throw new Error(`There is no ${missing.join(', ')} in ${dir}.`);
  const names = [...found.keys()].filter((n) => only.length === 0 || only.includes(n)).sort();
  return Promise.all(
    names.map(async (name) => ({
      name,
      code: await builtCode(found.get(name)!),
      settings: settingsOf(join(dir, `${name}.json`)),
    })),
  );
}

/** A function of the engine, in the terms of the files. */
export function fromEngine(row: Row): Live {
  const { [PUBLIC]: open, ...env } = row.env_vars;
  return {
    id: row.id,
    name: row.name,
    code: row.code,
    settings: {
      // The engine names a function without a display name after itself.
      display_name: !row.display_name || row.display_name === row.name ? '' : row.display_name,
      description: row.description ?? '',
      http_method: row.http_method,
      timeout_ms: row.timeout_ms,
      is_active: row.is_active,
      public: open === 'true',
      egress: row.egress,
      env: Object.keys(env).sort(),
    },
  };
}

export interface Change {
  kind: 'create' | 'update' | 'delete';
  name: string;
  what: string[];
  file?: FunctionFile;
  live?: Live;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (v: unknown) => (Array.isArray(v) ? [...new Set(v)].sort() : v);

/** What makes the engine hold the files. */
export function changesTo(
  files: readonly FunctionFile[],
  live: readonly Live[],
  /** The variables whose values this deploy sends again. */
  values: Readonly<Record<string, string>> = {},
): Change[] {
  const changes: Change[] = [];
  for (const file of files) {
    const now = live.find((l) => l.name === file.name);
    if (!now) {
      changes.push({ kind: 'create', name: file.name, what: [], file });
      continue;
    }
    const what: string[] = now.code === file.code ? [] : ['code'];
    for (const key of Object.keys(DEFAULTS) as (keyof FunctionSettings)[]) {
      if (!same(sorted(file.settings[key]), sorted(now.settings[key]))) what.push(key);
    }
    const given = file.settings.env.filter((n) => Object.hasOwn(values, n));
    if (given.length > 0) what.push(`value of ${given.join(', ')}`);
    if (what.length > 0) changes.push({ kind: 'update', name: file.name, what, file, live: now });
  }
  for (const l of live) {
    if (!files.some((f) => f.name === l.name)) {
      changes.push({ kind: 'delete', name: l.name, what: [], live: l });
    }
  }
  return changes;
}

/** The variables to send, and the ones nobody has a value for. */
export function variablesOf(
  { file, live }: Pick<Change, 'file' | 'live'>,
  values: Readonly<Record<string, string>>,
): { env_vars: Record<string, string>; missing: string[] } {
  const env_vars: Record<string, string> = {};
  const missing: string[] = [];
  for (const name of file?.settings.env ?? []) {
    if (Object.hasOwn(values, name)) env_vars[name] = values[name]!;
    else if (live?.settings.env.includes(name)) env_vars[name] = KEPT;
    else missing.push(name);
  }
  if (file?.settings.public) env_vars[PUBLIC] = 'true';
  return { env_vars, missing };
}

const envFile = (path: string | undefined): Record<string, string> => {
  if (!path) return {};
  if (!existsSync(path)) throw new Error(`There is no ${path} here.`);
  return parseEnv(readFileSync(path, 'utf8')) as Record<string, string>;
};

async function answer<T>(what: string, call: () => Promise<Response>): Promise<T> {
  const res = await sessionCall(call);
  if (!res.ok) throw new Error(`${what}: ${await errorOf(res)}`);
  return (await res.json()) as T;
}

async function liveFunctions(url: string): Promise<Live[]> {
  const get = <T>(path: string) =>
    answer<T>('Reading the functions', () => engineFetch({ url }, `/api/edge-functions${path}`));
  const { functions } = await get<{ functions: { id: string }[] }>('');
  const rows = await Promise.all(
    functions.map((f) => get<{ function: Row }>(`/${encodeURIComponent(f.id)}`)),
  );
  return rows.map((r) => fromEngine(r.function));
}

const SIGN = { create: '+', update: '~', delete: '-' } as const;
const print = (changes: readonly Change[]) => {
  for (const c of changes) {
    const note = c.kind === 'delete' ? 'only on the engine' : c.what.join(', ') || 'new';
    console.log(`${SIGN[c.kind]} ${c.name}   ${note}`);
  }
};

/** Makes one change; answers the variables it had no value for. */
async function make(target: EngineTarget, c: Change, values: Record<string, string>) {
  const send = (method: string, path: string, body?: unknown) =>
    answer<{ function: { id: string } }>(c.name, () =>
      engineConfigFetch(target, `/api/edge-functions${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  if (c.kind === 'delete') return void (await send('DELETE', `/${c.live!.id}`));
  const { name, code, settings } = c.file!;
  const { public: _, env: __, display_name, is_active, ...rest } = settings;
  const { env_vars } = variablesOf(c, values);
  const body = { ...rest, code, env_vars, display_name: display_name || name };
  if (c.live) return void (await send('PATCH', `/${c.live.id}`, { ...body, is_active }));
  // One that is off is off from its first moment: it is made with no code to run.
  const made = await send(
    'POST',
    '',
    is_active ? { ...body, name } : { name, http_method: rest.http_method },
  );
  if (!is_active) await send('PATCH', `/${made.function.id}`, { ...body, is_active });
}

export interface FunctionsOptions {
  dir: string;
  url?: string;
  totp?: EngineTarget['totp'];
  envFile?: string;
}

/** A refusal is one line, not a stack. */
const refusing =
  <A extends unknown[]>(run: (...args: A) => Promise<void>) =>
  async (...args: A): Promise<void> => {
    try {
      await run(...args);
    } catch (e) {
      console.error((e as Error).message);
      process.exit(1);
    }
  };

/** The settings worth writing: what is not the default. */
const written = (s: FunctionSettings) =>
  Object.fromEntries(
    Object.entries(s).filter(([k, v]) => !same(v, DEFAULTS[k as keyof FunctionSettings])),
  );

export const functionsPullCommand = refusing(
  async (only: string[], opts: FunctionsOptions & { force?: boolean }) => {
    const live = (await liveFunctions(engineUrlOf(opts.url))).filter(
      (l) => only.length === 0 || only.includes(l.name),
    );
    const missing = only.filter((n) => !live.some((l) => l.name === n));
    if (missing.length > 0) throw new Error(`The engine has no ${missing.join(', ')}.`);
    mkdirSync(opts.dir, { recursive: true });
    let kept = 0;
    for (const { name, code, settings } of live) {
      // Its name becomes a path: the engine refuses any other, and so does this.
      if (!NAME.test(name)) throw new Error(`The engine named a function "${name}".`);
      const file = ['ts', 'js']
        .map((ext) => join(opts.dir, `${name}.${ext}`))
        .find((p) => existsSync(p));
      if (code.startsWith(BUILT) && !opts.force) {
        // The engine has only what was built: writing it over its source loses the source.
        const isIt = file !== undefined && (await builtCode(file)) === code;
        if (!isIt) {
          kept++;
          console.error(
            `! ${name}   built from another file than ${file ?? 'any here'}; --force writes what was built`,
          );
        }
      } else {
        writeFileSync(file ?? join(opts.dir, `${name}.ts`), code);
      }
      writeFileSync(
        join(opts.dir, `${name}.json`),
        `${JSON.stringify(written(settings), null, 2)}\n`,
      );
    }
    console.log(`Wrote ${live.length - kept} function(s) to ${opts.dir}`);
    if (kept > 0) process.exit(1);
  },
);

export const functionsDiffCommand = refusing(async (only: string[], opts: FunctionsOptions) => {
  const files = await readFunctions(opts.dir, only);
  const live = await liveFunctions(engineUrlOf(opts.url));
  const changes = changesTo(files, live).filter((c) => c.kind !== 'delete' || only.length === 0);
  if (changes.length === 0) return console.log(`No changes: the engine has what ${opts.dir} says`);
  print(changes);
  process.exit(1);
});

/**
 * Deploys; answers how many functions changed. `lenient`: a variable without a
 * value is only named. `quiet`: a value the engine has is not sent again.
 */
export async function deployFunctions(
  only: string[],
  opts: FunctionsOptions & {
    yes?: boolean;
    prune?: boolean;
    lenient?: boolean;
    quiet?: boolean;
  },
): Promise<number> {
  const url = engineUrlOf(opts.url);
  const values = envFile(opts.envFile);
  const files = await readFunctions(opts.dir, only);
  const all = changesTo(files, await liveFunctions(url), opts.quiet ? {} : values);
  const changes = all.filter((c) => c.kind !== 'delete' || (opts.prune && only.length === 0));
  for (const c of changes) {
    const { missing } = variablesOf(c, values);
    if (missing.length === 0) continue;
    const note = `${c.name}: no value for ${missing.join(', ')}`;
    if (!opts.lenient) throw new Error(`${note}. Give it in a file, with --env-file.`);
    console.log(`! ${note}`);
  }
  if (changes.length === 0) return 0;
  print(changes);
  if (!opts.yes) {
    const said = await promptLine(`\nDeploy to ${url}? Type "yes" to continue: `);
    if (said.trim().toLowerCase() !== 'yes') throw new Error('Cancelled; nothing was changed.');
  }
  const target: EngineTarget = { url, totp: opts.totp };
  for (const c of changes) await make(target, c, values);
  return changes.length;
}

export const functionsDeployCommand = refusing(
  async (only: string[], opts: FunctionsOptions & { yes?: boolean; prune?: boolean }) => {
    const n = await deployFunctions(only, opts);
    console.log(
      n ? `Deployed ${n} function(s).` : `No changes: the engine has what ${opts.dir} says`,
    );
  },
);

export const functionsInvokeCommand = refusing(
  async (name: string, opts: FunctionsOptions & { data?: string }) => {
    const url = engineUrlOf(opts.url);
    const { functions } = await answer<{ functions: { id: string; name: string }[] }>(
      'Reading the functions',
      () => engineFetch({ url }, '/api/edge-functions'),
    );
    const fn = functions.find((f) => f.name === name);
    if (!fn) throw new Error(`The engine has no ${name}. Deploy it first.`);
    const data = opts.data?.startsWith('@') ? readFileSync(opts.data.slice(1), 'utf8') : opts.data;
    const { result } = await answer<{
      result: {
        ok: boolean;
        response?: { status: number; body: unknown };
        error?: string;
        logs: string[];
        duration_ms: number;
      };
    }>(name, () =>
      engineConfigFetch({ url, totp: opts.totp }, `/api/edge-functions/${fn.id}/invoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: data ?? '',
      }),
    );
    // What it logged and how it went are for the person; its answer is for a pipe.
    for (const line of result.logs) console.error(`  ${line}`);
    if (!result.ok)
      throw new Error(`${name} failed after ${result.duration_ms} ms: ${result.error}`);
    console.error(`${result.response?.status ?? 200} in ${result.duration_ms} ms`);
    const body = result.response?.body;
    console.log(typeof body === 'string' ? body : JSON.stringify(body, null, 2));
  },
);

/** Deploys what changes as it is saved, to an engine on this machine only. */
export const functionsDevCommand = refusing(async (opts: FunctionsOptions) => {
  const url = engineUrlOf(opts.url);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) {
    throw new Error(`${url} is not on this machine. Use: zveltio functions deploy`);
  }
  const local = join(opts.dir, '.env');
  const given = opts.envFile ?? (existsSync(local) ? local : undefined);
  // The engine never shows a value, so they are sent when the file changes.
  let sent: string | undefined;
  const once = async () => {
    try {
      const text = given && readFileSync(given, 'utf8');
      const n = await deployFunctions([], {
        ...opts,
        envFile: given,
        yes: true,
        lenient: true,
        quiet: text === sent,
      });
      sent = text;
      if (n > 0) console.log(`  ${new Date().toLocaleTimeString()}  ready at ${url}/api/fn/<name>`);
    } catch (e) {
      console.error((e as Error).message); // a half-written file: the next save tries again
    }
  };
  await once();
  console.log(`Watching ${opts.dir}. Ctrl+C stops.`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last = Promise.resolve();
  watch(opts.dir, { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      last = last.then(once);
    }, 150);
  });
  await new Promise(() => {});
});
