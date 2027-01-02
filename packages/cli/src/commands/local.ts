/**
 * `zveltio local` — an instance of your own on this machine, in one command:
 * Postgres, Valkey and the engine in Docker, an administrator, the schema of
 * `./schema`, your extensions in `./extensions`, the functions of `./functions`
 * and the records of `./seed`. Run again, it brings the instance to what the
 * files say now. It is for building against, never for real data: its
 * secrets and its administrator's sit in `.zveltio/`, which git ignores.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import pkg from '../../package.json' with { type: 'json' };
import {
  engineConfigFetch,
  engineFetch,
  errorOf,
  forgetSession,
  saveSession,
  sessionFor,
  signIn,
} from '../lib/engine-session.js';
import { promptLine } from '../lib/prompt.js';
import { totpCode } from '../lib/totp.js';
import { consentOf, waiting } from './extensions-manage.js';
import { deployFunctions } from './functions.js';
import { type OwnExtension, ownExtensions, signedCopy, trustedKeys } from './local-extensions.js';
import { schemaApplyCommand } from './schema.js';

const IMAGE = 'ghcr.io/zveltio-devs/zveltio-engine';
/** The bulk route's largest request. */
const BULK = 500;

export interface LocalOptions {
  port?: string;
  release?: string;
  image?: string;
  schema: string;
  extensions: string;
  functions: string;
  seed: string;
  yes?: boolean;
}

interface Admin {
  email: string;
  password: string;
  /** The `otpauth://` address of its authenticator, once enrolled. */
  totp?: string;
  /** The last 30-second period whose code this CLI used. */
  used?: number;
}

/** An authenticator's period. */
const PERIOD = 30_000;
/**
 * The first period whose code the engine still takes: it takes each code once,
 * and the ones of the period before and after this one too.
 */
export const freePeriod = (used: number | undefined, now = Date.now()) =>
  Math.max(Math.floor(now / PERIOD), (used ?? 0) + 1);

const secret = (bytes = 32) =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString('hex');

/** Vite (and SvelteKit), Next.js and Bun beside an engine on 3000, Angular, Astro, and 8080. */
const DEV_ORIGINS = [5173, 3001, 4200, 4321, 8080].map((p) => `http://localhost:${p}`).join(',');

const composeFile = `# Written by \`zveltio local\`. For work on this machine, never for real data.
services:
  db:
    image: pgvector/pgvector:pg18
    environment:
      PGDATA: /var/lib/postgresql/data
      POSTGRES_USER: zveltio
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD}
      POSTGRES_DB: zveltio
    volumes: ['db:/var/lib/postgresql/data']
    healthcheck:
      # Over TCP: while the image prepares the database it answers on the socket only.
      test: ['CMD', 'pg_isready', '-h', '127.0.0.1', '-U', 'zveltio']
      interval: 1s
      timeout: 5s
      retries: 90

  valkey:
    image: valkey/valkey:8-alpine
    command: valkey-server --requirepass \${VALKEY_PASSWORD} --save "" --loglevel warning

  engine:
    image: \${ZVELTIO_IMAGE}
    # The entrypoint starts the extension runner, then drops the engine to its own user.
    user: '0:0'
    ports: ['127.0.0.1:\${PORT}:3000']
    # Anything else the engine reads (SMTP_*, ZVELTIO_EXTENSIONS) goes in .env.
    env_file: [.env]
    environment:
      DATABASE_URL: postgres://zveltio:\${POSTGRES_PASSWORD}@db:5432/zveltio
      VALKEY_URL: redis://:\${VALKEY_PASSWORD}@valkey:6379
      STORAGE_DRIVER: local
      PORT: 3000
      BETTER_AUTH_URL: http://localhost:\${PORT}
      # The pages allowed to call it: where a front end's own dev server usually is.
      CORS_ORIGINS: \${CORS_ORIGINS:-${DEV_ORIGINS}}
    volumes: ['data:/data']
    depends_on:
      db: { condition: service_healthy }
      valkey: { condition: service_started }
    healthcheck:
      test: ['CMD', 'curl', '-sf', 'http://localhost:3000/health']
      interval: 2s
      timeout: 5s
      retries: 90

volumes:
  db:
  data:
`;

function fail(message: string): never {
  console.error(`\n❌ ${message}\n`);
  process.exit(1);
}

/** The instance of the project in this directory. */
class Local {
  readonly root = process.cwd();
  readonly dir = join(this.root, '.zveltio');
  readonly env = join(this.dir, '.env');
  private readonly admins = join(this.dir, 'admin.json');
  private readonly seeded = join(this.dir, 'seed.json');
  private readonly deployed = join(this.dir, 'extensions.json');
  /** Its own volumes and network: two projects of one name do not share a database. */
  readonly project = `zveltio-${basename(this.root)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')}-${createHash('sha256').update(this.root).digest('hex').slice(0, 6)}`;

  get exists() {
    return existsSync(this.env);
  }
  private setting(key: string): string | undefined {
    return readFileSync(this.env, 'utf8').match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1];
  }
  get url() {
    return `http://localhost:${this.setting('PORT') ?? '3000'}`;
  }
  get admin(): Admin | null {
    return existsSync(this.admins) ? JSON.parse(readFileSync(this.admins, 'utf8')) : null;
  }
  set admin(a: Admin | null) {
    if (a) writeFileSync(this.admins, `${JSON.stringify(a, null, 2)}\n`, { mode: 0o600 });
    else rmSync(this.admins, { force: true });
  }

  /** Kept, so a file added later can name a record of an earlier one. */
  get names(): SeedNames {
    return existsSync(this.seeded) ? JSON.parse(readFileSync(this.seeded, 'utf8')) : {};
  }
  set names(n: SeedNames) {
    writeFileSync(this.seeded, `${JSON.stringify(n)}\n`);
  }

  /** What this instance runs of `./extensions`: name to digest. */
  get extensions(): Record<string, string> {
    return existsSync(this.deployed) ? JSON.parse(readFileSync(this.deployed, 'utf8')) : {};
  }
  set extensions(x: Record<string, string>) {
    writeFileSync(this.deployed, `${JSON.stringify(x)}\n`);
  }

  /** The engine loads an extension of your own only when it trusts its key. */
  async trustOwnKey() {
    const text = readFileSync(this.env, 'utf8');
    const line = /^OPERATOR_PUBLIC_KEYS_JSON=(.*)$/m;
    const keys = await trustedKeys(this.dir, text.match(line)?.[1]?.replace(/^'(.*)'$/, '$1'));
    const setting = `OPERATOR_PUBLIC_KEYS_JSON='${keys}'`;
    const next = line.test(text) ? text.replace(line, () => setting) : `${text}${setting}\n`;
    if (next !== text) writeFileSync(this.env, next, { mode: 0o600 });
  }

  /** The files `docker compose` reads; an `.env` that exists keeps its secrets. */
  write(opts: LocalOptions) {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, '.gitignore'), '*\n');
    writeFileSync(join(this.dir, 'docker-compose.yml'), composeFile);
    const image = opts.image ?? `${IMAGE}:${(opts.release ?? pkg.version).replace(/^v/, '')}`;
    let text = this.exists ? readFileSync(this.env, 'utf8') : '';
    if (text && !text.endsWith('\n')) text += '\n';
    // A file made by hand, for a setting before the first start, gets the rest.
    const defaults = {
      PORT: '3000',
      ZVELTIO_IMAGE: image,
      POSTGRES_PASSWORD: secret(),
      VALKEY_PASSWORD: secret(),
      BETTER_AUTH_SECRET: secret(),
      FIELD_ENCRYPTION_KEY: secret(),
      MAIL_ENCRYPTION_KEY: secret(),
    };
    for (const [key, value] of Object.entries(defaults)) {
      if (!new RegExp(`^${key}=`, 'm').test(text)) text += `${key}=${value}\n`;
    }
    const set = (key: string, value: string) => {
      const line = new RegExp(`^${key}=.*$`, 'm');
      text = line.test(text) ? text.replace(line, `${key}=${value}`) : `${text}${key}=${value}\n`;
    };
    if (opts.port) set('PORT', opts.port);
    // The CLI's own release, unless this instance was given another.
    if (opts.image || opts.release || new RegExp(`^ZVELTIO_IMAGE=${IMAGE}:`, 'm').test(text)) {
      set('ZVELTIO_IMAGE', image);
    }
    writeFileSync(this.env, text, { mode: 0o600 });
  }

  /** `docker compose` on this instance; `input` goes to the command's standard input. */
  async compose(args: string[], input?: string): Promise<{ code: number; out: string }> {
    const quiet = input !== undefined;
    const p = Bun.spawn(['docker', 'compose', '-p', this.project, ...args], {
      cwd: this.dir,
      stdin: quiet ? new Blob([input]) : 'ignore',
      stdout: quiet ? 'pipe' : 'inherit',
      stderr: quiet ? 'pipe' : 'inherit',
    });
    const out = quiet
      ? (await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])).join('')
      : '';
    return { code: await p.exited, out };
  }
}

function requireDocker() {
  let ok = false;
  try {
    const found = Bun.spawnSync(['docker', 'compose', 'version'], { stderr: 'ignore' });
    if (found.exitCode === 0) {
      ok = Bun.spawnSync(['docker', 'info'], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0;
      if (!ok) fail('Docker is installed but not running. Start it, then run this again.');
    }
  } catch {
    /* no `docker` on the path */
  }
  if (!ok) fail('`zveltio local` needs Docker with Compose: https://docs.docker.com/get-docker/');
}

/**
 * The administrator, signed in on this machine. A configuration change asks for
 * a second factor on every instance, this one too, so the account gets an
 * authenticator whose codes `zveltio local code` shows.
 */
async function ensureAdmin(local: Local): Promise<Admin> {
  let admin = local.admin;
  if (!admin) {
    admin = { email: 'admin@example.com', password: secret(12) };
    // Written first: a password lost between the two steps would lock the account.
    local.admin = admin;
  }
  if (!admin.totp) {
    const args = ['exec', '-T', 'engine', 'zveltio', 'create-god', '--email', admin.email];
    const made = await local.compose(args, admin.password);
    // An earlier run may have stopped between the account and its authenticator.
    if (made.code !== 0 && !made.out.includes(`(${admin.email})`)) {
      fail(`The administrator was not created:\n${made.out.trim()}`);
    }
  }

  if (sessionFor(local.url)) {
    const live = await engineFetch({ url: local.url }, '/api/me').then(
      (r) => r.ok,
      () => false,
    );
    if (live && admin.totp) return admin;
  }
  const token = await signIn(local.url, admin.email, admin.password, () => takeCode(local)).catch(
    (e: Error) =>
      fail(
        `${e.message}\n   Was the administrator's password changed? \`zveltio local reset\` starts over.`,
      ),
  );
  saveSession(local.url, token);
  if (admin.totp) return admin;

  const post = async (path: string, body: unknown) => {
    const res = await fetch(`${local.url}/api/auth/two-factor/${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: local.url,
        Authorization: `Bearer ${sessionFor(local.url)}`,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) fail(`The administrator's authenticator was not set up: ${await errorOf(res)}`);
    return res;
  };
  const { totpURI } = (await (await post('enable', { password: admin.password })).json()) as {
    totpURI: string;
  };
  const used = freePeriod(undefined);
  const verified = await post('verify-totp', { code: totpCode(totpURI, used * PERIOD) });
  const renewed = verified.headers.get('set-auth-token');
  if (renewed) saveSession(local.url, renewed);
  admin = { ...admin, totp: totpURI, used };
  local.admin = admin;
  return admin;
}

/** A code the engine has not had yet; waits when this minute's are all used. */
async function takeCode(local: Local): Promise<string> {
  const admin = local.admin;
  if (!admin?.totp) throw new Error('The administrator has no authenticator yet.');
  const period = freePeriod(admin.used);
  const early = (period - 1) * PERIOD - Date.now();
  if (early > 0) {
    console.log(`  Waiting ${Math.ceil(early / 1000)} s for the next authenticator code…`);
    await Bun.sleep(early);
  }
  local.admin = { ...admin, used: period };
  return totpCode(admin.totp, period * PERIOD);
}

/** `seed/10-customers.json` holds records of `customers`; the number is the order. */
export function seedFiles(dir: string): { file: string; collection: string }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .map((file) => ({ file, collection: file.replace(/^\d+[-_]/, '').replace(/\.json$/, '') }));
}

type SeedRecord = Record<string, unknown>;
interface SeedField {
  name: string;
  type: string;
  options?: { related_collection?: unknown } | null;
}
/** The names seed files give their records (`"id": "ana"`), and the ids the engine gave them. */
export type SeedNames = Record<string, Record<string, string>>;

/**
 * Records ready to send, in groups that go one after the other. A record may
 * have an `id` of the file's own choosing: it is not sent, and a relation that
 * holds it, in this file or a later one, gets the id the engine gave. A record
 * that names one of its own file starts a new group, after the one it names.
 */
export function* seedGroups(
  collection: string,
  records: SeedRecord[],
  fields: readonly SeedField[],
  names: SeedNames,
): Generator<{ ids: (string | undefined)[]; records: SeedRecord[] }> {
  const targets = fields.flatMap((f) => {
    const to = f.options?.related_collection;
    return typeof to === 'string' && ['m2o', 'reference', 'm2m'].includes(f.type)
      ? [{ field: f.name, to }]
      : [];
  });
  let group: { ids: (string | undefined)[]; records: SeedRecord[] } = { ids: [], records: [] };
  for (const { id, ...record } of records) {
    const values = targets.flatMap(({ field, to }) =>
      to === collection ? [record[field]].flat() : [],
    );
    const waits = group.ids.some((x) => x !== undefined && values.includes(x));
    if (group.records.length === BULK || waits) {
      yield group;
      group = { ids: [], records: [] };
    }
    for (const { field, to } of targets) {
      const named = (v: unknown) => (typeof v === 'string' ? (names[to]?.[v] ?? v) : v);
      const value = record[field];
      if (value !== undefined)
        record[field] = Array.isArray(value) ? value.map(named) : named(value);
    }
    group.ids.push(id === undefined || id === null ? undefined : String(id));
    group.records.push(record);
  }
  if (group.records.length > 0) yield group;
}

/** Fills the collections that are empty; one with records keeps them. */
async function seed(local: Local, dir: string): Promise<void> {
  const files = seedFiles(dir);
  if (files.length === 0) return;
  const target = { url: local.url, totp: () => takeCode(local) };
  const ask = async (path: string, from: string, init?: RequestInit) => {
    const res = await engineConfigFetch(target, path, init);
    if (!res.ok) fail(`${from}: ${await errorOf(res)}`);
    return res.json();
  };
  const { collections } = (await ask('/api/data', dir)) as {
    collections: { name: string; fields: SeedField[] }[];
  };
  const names = local.names;
  for (const { file, collection } of files) {
    const path = join(dir, file);
    let records: unknown;
    try {
      records = JSON.parse(readFileSync(path, 'utf8'));
    } catch (e) {
      fail(`${path} is not valid JSON: ${(e as Error).message}`);
    }
    if (!Array.isArray(records)) fail(`${path} must be a list of records.`);
    const fields = collections.find((c) => c.name === collection)?.fields;
    if (!fields) fail(`${path}: there is no collection "${collection}". Is it in the schema?`);
    const api = `/api/data/${encodeURIComponent(collection)}`;
    const now = (await ask(`${api}?limit=1`, path)) as { records: unknown[] };
    if (now.records.length > 0) {
      console.log(`  seed    ${collection}: kept, it has records`);
      continue;
    }
    const known: Record<string, string> = {};
    names[collection] = known;
    for (const group of seedGroups(collection, records, fields, names)) {
      const made = (await ask(`${api}/bulk`, path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ records: group.records }),
      })) as { records: { id: string }[] };
      group.ids.forEach((name, i) => {
        const id = made.records[i]?.id;
        if (name !== undefined && id) known[name] = id;
      });
    }
    local.names = names;
    console.log(`  seed    ${collection}: ${records.length} record(s)`);
  }
}

/** Brings the instance the extensions whose files changed since it got them. */
async function deployExtensions(local: Local, own: OwnExtension[]): Promise<void> {
  const before = local.extensions;
  const changed: { name: string; digest: string }[] = [];
  const inside = async (name: string, args: string[]) => {
    const r = await local.compose(args, '');
    if (r.code !== 0) fail(`${name} was not copied into the instance:\n${r.out.trim()}`);
  };
  for (const x of own) {
    const { copy, digest } = await signedCopy(local.dir, x).catch((e: Error) =>
      fail(`${x.dir}: ${e.message}`),
    );
    if (before[x.name] === digest) {
      console.log(`  extension ${x.name}: no changes`);
      continue;
    }
    // Until the engine has taken it, what is there is neither version: a refused
    // one must not pass for the old one when its files are put back.
    if (before[x.name]) local.extensions = { ...local.extensions, [x.name]: 'copied' };
    const path = `/data/extensions/${x.name}`;
    // `cp` into a directory that exists would nest the copy in it.
    const fresh = `rm -rf '${path}' && mkdir -p "$(dirname '${path}')"`;
    await inside(x.name, ['exec', '-T', 'engine', 'sh', '-c', fresh]);
    await inside(x.name, ['cp', copy, `engine:${path}`]);
    const owner = `chown -R "$(stat -c %u:%g /data/extensions)" '/data/extensions/${x.name.split('/')[0]}'`;
    await inside(x.name, ['exec', '-T', 'engine', 'sh', '-c', owner]);
    changed.push({ name: x.name, digest });
  }
  // A running engine keeps the code it loaded.
  if (changed.some((x) => before[x.name])) {
    await inside('The change', ['restart', 'engine']);
    await inside('The change', ['up', '-d', '--wait']);
  }
  const target = { url: local.url, totp: () => takeCode(local) };
  for (const { name, digest } of changed) {
    const path = `/api/marketplace/${encodeURIComponent(name)}/enable`;
    const res = await engineFetch(target, path, { method: 'POST' }, `extension.enable:${name}`);
    if (!res.ok) fail(`${name} was not enabled: ${await errorOf(res)}`);
    const { granted, asked, egress } = consentOf(await res.json());
    // Your own code on your own instance: what a new version asks for is approved
    // as the first one's was, except the hosts it calls.
    if (asked.length > 0) {
      const approve = await engineFetch(
        target,
        `/api/marketplace/${encodeURIComponent(name)}/approve-capabilities`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ capabilities: [...granted, ...asked] }),
        },
        `extension.approve-capabilities:${name}`,
      );
      if (!approve.ok) fail(`${name}: ${asked.join(', ')} not approved: ${await errorOf(approve)}`);
    }
    local.extensions = { ...local.extensions, [name]: digest };
    console.log(`  extension ${name}: ${before[name] ? 'updated' : 'enabled'}`);
    if (egress.length > 0) console.log(`    ${waiting(egress)}`);
  }
}

export async function localStartCommand(opts: LocalOptions) {
  const port = opts.port === undefined ? 3000 : Number(opts.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail('--port must be 1 to 65535.');
  requireDocker();
  const local = new Local();
  local.write(opts);
  let own: OwnExtension[] = [];
  try {
    own = ownExtensions(resolve(opts.extensions));
    if (own.length > 0) await local.trustOwnKey();
  } catch (e) {
    fail((e as Error).message);
  }
  const up = await local.compose(['up', '-d', '--wait', '--quiet-pull']);
  if (up.code !== 0) {
    fail(
      'The instance did not start. Its log: docker compose -p ' + `${local.project} logs engine`,
    );
  }

  const admin = await ensureAdmin(local);
  const schema = resolve(opts.schema);
  if (existsSync(schema) && readdirSync(schema).length > 0) {
    await schemaApplyCommand({
      dir: opts.schema,
      url: local.url,
      yes: true,
      totp: () => takeCode(local),
    });
  }
  // After the schema: an extension may link to your collections.
  await deployExtensions(local, own);
  if (existsSync(opts.functions)) {
    const env = join(opts.functions, '.env');
    await deployFunctions([], {
      dir: opts.functions,
      url: local.url,
      yes: true,
      lenient: true,
      envFile: existsSync(env) ? env : undefined,
      totp: () => takeCode(local),
    }).catch((e: Error) => fail(e.message));
  }
  await seed(local, resolve(opts.seed));

  console.log(`
✅ Zveltio runs at ${local.url}

  Studio    ${local.url}/admin
  Email     ${admin.email}
  Password  ${admin.password}
  Code      zveltio local code   (asked for at sign-in and before a change of configuration)

  This terminal is signed in: \`zveltio schema pull\` writes what you build to ${opts.schema}.
`);
}

function existing(): Local {
  const local = new Local();
  if (!local.exists) fail('There is no local instance here. Start one with: zveltio local');
  return local;
}

export async function localStopCommand() {
  const local = existing();
  process.exit((await local.compose(['stop'])).code);
}

export async function localResetCommand(opts: LocalOptions) {
  const local = existing();
  if (!opts.yes) {
    const answer = await promptLine(
      `This deletes every record and file of ${local.url}. Type "yes" to continue: `,
    );
    if (answer.trim().toLowerCase() !== 'yes') return void console.log('Cancelled.');
  }
  requireDocker();
  const down = await local.compose(['down', '--volumes']);
  if (down.code !== 0) fail('Docker did not remove the instance.');
  local.admin = null;
  local.names = {};
  local.extensions = {};
  forgetSession(local.url);
  await localStartCommand(opts);
}

export function localCodeCommand() {
  const admin = existing().admin;
  if (!admin?.totp) fail('The administrator has no authenticator yet. Run: zveltio local');
  // The one after what this CLI used: a code is taken once.
  const period = Math.min(freePeriod(admin.used), Math.floor(Date.now() / PERIOD) + 1);
  const left = Math.ceil(((period + 1) * PERIOD - Date.now()) / 1000);
  console.log(`${totpCode(admin.totp, period * PERIOD)}   (for ${left} s)`);
}
