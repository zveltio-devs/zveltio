import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { dirname, join, resolve, sep } from 'path';
import { createInterface } from 'readline';
import { validateSchemaFiles } from '@zveltio/sdk/validate';
import { expressionRefusal } from '../lib/cel-expression.js';
import {
  engineConfigFetch,
  engineFetch,
  type EngineTarget,
  engineUrlOf,
  errorOf,
} from '../lib/engine-session.js';

/**
 * `zveltio schema pull` — write the live schema to files
 * (docs/engine/rfc-schema-as-code.md, step 1).
 *
 * The engine builds the files, so the CLI and Studio's future dev-mode writer
 * share one serializer. A collection file with no collection behind it any more
 * is removed; migrations are never written here.
 */
export async function schemaPullCommand(opts: { dir?: string; url?: string }) {
  const dir = opts.dir || './schema';
  const engineUrl = engineUrlOf(opts.url);

  const res = await sessionCall(() => engineFetch({ url: engineUrl }, '/api/admin/schema/export'));
  if (!res.ok) {
    console.error(`Schema export failed: ${await errorOf(res)}`);
    process.exit(1);
  }
  const { files } = (await res.json()) as { files: Record<string, string> };

  // Every path checked before any is written: a server (or whatever answers at
  // ZVELTIO_URL) naming `../../.bashrc` must not reach outside `dir`.
  // `resolve` keeps the separator only on a filesystem root (`/`, `C:\`).
  const root = resolve(dir);
  const inside = root.endsWith(sep) ? root : root + sep;
  const writes = Object.entries(files).map(([path, content]) => {
    const target = resolve(root, path);
    if (!target.startsWith(inside)) {
      console.error(`Schema export named a path outside ${dir}: ${path}`);
      process.exit(1);
    }
    return [target, content] as const;
  });
  for (const [target, content] of writes) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }

  const collectionsDir = join(dir, 'collections');
  let removed = 0;
  if (existsSync(collectionsDir)) {
    for (const f of readdirSync(collectionsDir)) {
      if (f.endsWith('.json') && !(`collections/${f}` in files)) {
        rmSync(join(collectionsDir, f));
        removed++;
      }
    }
  }

  console.log(
    `Wrote ${Object.keys(files).length} files to ${dir}` +
      (removed ? `, removed ${removed} for collections that no longer exist` : ''),
  );
}

/**
 * The admin routes refuse every API key, so these commands run as the
 * `zveltio login` session. A key in the environment is not used; say so when it
 * is all there is.
 */
export async function sessionCall(call: () => Promise<Response>): Promise<Response> {
  try {
    return await call();
  } catch (e) {
    const msg = e instanceof TypeError ? 'Cannot reach the engine.' : (e as Error).message;
    console.error(msg);
    if (process.env.ZVELTIO_API_KEY && /Not signed in/.test(msg)) {
      console.error(
        '  ZVELTIO_API_KEY is not used here: /api/admin takes a signed-in session, never a key. Run `zveltio login`.',
      );
    }
    process.exit(1);
  }
}

export type Step = { change: string; target: string; action: string; destructive?: boolean };

/** The schema files under `dir`, as `{ path: content }` — what the engine reads. */
export function readSchemaDir(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const path of ['zveltio-schema.json', 'roles.json']) {
    if (existsSync(join(dir, path))) files[path] = readFileSync(join(dir, path), 'utf8');
  }
  for (const sub of ['collections', 'migrations']) {
    const subDir = join(dir, sub);
    if (!existsSync(subDir)) continue;
    for (const f of readdirSync(subDir).filter((f) => f.endsWith('.json'))) {
      files[`${sub}/${f}`] = readFileSync(join(subDir, f), 'utf8');
    }
  }
  return files;
}

/** POSTs the files to `/api/admin/schema/<route>`; exits 1 with the engine's reason on failure. */
async function postSchema(
  engineUrl: string,
  totp: EngineTarget['totp'],
  route: 'plan' | 'apply',
  files: Record<string, string>,
  allowDestructive = false,
): Promise<Step[]> {
  const res = await sessionCall(() =>
    engineConfigFetch({ url: engineUrl, totp }, `/api/admin/schema/${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ files, allowDestructive }),
    }),
  );
  if (!res.ok) {
    const body = (await res
      .clone()
      .json()
      .catch(() => null)) as { detail?: string } | null;
    console.error(`Schema ${route} failed: ${body?.detail ?? (await errorOf(res))}`);
    process.exit(1);
  }
  const body = (await res.json()) as { steps: Step[]; job_id?: string };
  // An apply with steps is a job the engine runs (DR-36): wait for what it ran.
  return res.status === 202 && body.job_id ? waitForJob(engineUrl, body.job_id) : body.steps;
}

/** Polls a DDL job until it settles; its result's steps, or exit 1 with its error. */
async function waitForJob(engineUrl: string, jobId: string): Promise<Step[]> {
  for (;;) {
    const res = await sessionCall(() =>
      engineFetch({ url: engineUrl }, `/api/collections/jobs/${jobId}`),
    );
    if (!res.ok) {
      console.error(`Schema apply job ${jobId}: ${await errorOf(res)}`);
      process.exit(1);
    }
    const { job } = (await res.json()) as {
      job: { status: string; error: string | null; result: { steps: Step[] } | null };
    };
    if (job.status === 'completed') return job.result?.steps ?? [];
    if (job.status === 'failed') {
      // The steps before the one that failed stay applied; the next apply carries on.
      console.error(`Schema apply failed: ${job.error ?? 'unknown error'}`);
      process.exit(1);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

function printSteps(steps: Step[]) {
  const width = Math.max(...steps.map((s) => s.target.length));
  for (const s of steps) {
    console.log(
      `${s.change} ${s.target.padEnd(width)}  ${s.action}${s.destructive ? '   (destructive)' : ''}`,
    );
  }
  const destructive = steps.filter((s) => s.destructive).length;
  console.log(`\n${steps.length} change(s)` + (destructive ? `, ${destructive} destructive` : ''));
}

/**
 * `zveltio schema diff` — print what `apply` would change to make the instance
 * match the files (RFC step 2). The engine computes the plan; this only ships
 * the files and renders the answer. Exits 1 when there is drift, so CI can
 * fail on it.
 */
export async function schemaDiffCommand(opts: { dir?: string; url?: string; totp?: string }) {
  const dir = opts.dir || './schema';
  const engineUrl = engineUrlOf(opts.url);
  const steps = await postSchema(engineUrl, opts.totp, 'plan', readSchemaDir(dir));
  if (!steps.length) {
    console.log(`No changes: the instance matches ${dir}`);
    return;
  }
  printSteps(steps);
  process.exit(1);
}

/**
 * `zveltio schema validate [dir]` — check the files with no engine and no
 * database: what `plan`/`apply` refuse on any instance (`validateSchemaFiles`,
 * ADR 0071). Lists every problem as `file: reason` and exits 1 when there is
 * one; what depends on the instance is printed as a warning and exits 0.
 */
export function schemaValidateCommand(arg: string | undefined, opts: { dir?: string } = {}) {
  const dir = arg || opts.dir || './schema';
  if (!existsSync(dir)) {
    console.error(`No schema directory at ${dir}`);
    process.exit(1);
  }
  const { errors, warnings } = validateSchemaFiles(readSchemaDir(dir), { expressionRefusal });
  for (const w of warnings) console.log(`warning  ${w.file}: ${w.message}`);
  for (const e of errors) console.error(`error    ${e.file}: ${e.message}`);
  if (errors.length) {
    console.error(`\n${errors.length} error(s) in ${dir}; plan and apply would refuse it.`);
    process.exit(1);
  }
  console.log(`${dir} is valid` + (warnings.length ? `, ${warnings.length} warning(s)` : ''));
}

/**
 * `zveltio schema apply` — make the instance match the files (RFC step 3).
 * Shows the plan and asks, unless `--yes`. The engine refuses the whole plan
 * when it holds a step apply cannot run yet, so nothing is half-applied. A
 * destructive step needs its migration in `migrations/` and `--allow-destructive`.
 */
export async function schemaApplyCommand(opts: {
  dir?: string;
  url?: string;
  totp?: EngineTarget['totp'];
  yes?: boolean;
  allowDestructive?: boolean;
}) {
  const dir = opts.dir || './schema';
  const engineUrl = engineUrlOf(opts.url);
  const files = readSchemaDir(dir);
  const plan = await postSchema(engineUrl, opts.totp, 'plan', files);
  if (!plan.length) {
    console.log(`No changes: the instance matches ${dir}`);
    return;
  }
  printSteps(plan);
  if (plan.some((s) => s.destructive) && !opts.allowDestructive) {
    console.error(
      '\nThe plan has destructive steps; nothing was changed. Rerun with --allow-destructive.',
    );
    process.exit(1);
  }
  if (!opts.yes) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise<string>((resolve) =>
      rl.question('\nApply these changes? Type "yes" to continue: ', resolve),
    );
    rl.close();
    if (answer.trim().toLowerCase() !== 'yes') {
      console.log('Cancelled; nothing was changed.');
      return;
    }
  }
  const applied = await postSchema(engineUrl, opts.totp, 'apply', files, opts.allowDestructive);
  console.log(`Applied ${applied.length} change(s).`);
}
