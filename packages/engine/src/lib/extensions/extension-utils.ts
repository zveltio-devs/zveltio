/**
 * Pure utilities used by the extension loader.
 *
 * Extracted from `extension-loader.ts` (PR #5) so the main loader file
 * is closer to its core responsibilities — install/register/unload —
 * and the helpers below can be unit-tested in isolation.
 *
 * Contents:
 *   - `inMemoryMutex` / `withExtensionLock` — same-process + cross-replica
 *     locking primitives used to serialise extension lifecycle ops.
 *   - `fetchWithRetry` — exponential-ish retry for transient HTTP errors.
 *   - `isPathInsideBase` — guard for path-traversal before filesystem
 *     writes.
 *   - `parseMigrationSql` / `ParsedMigration` — splits an extension's
 *     `.sql` file into UP + DOWN halves on the `-- DOWN` marker.
 *   - `directorySizeBytes` — recursive size sum, used by quota checks.
 *   - `ownedPrefixFor` — an extension's `zv_<ext>_` table namespace.
 *
 * Every export here is also re-exported from `extension-loader.ts` so
 * existing import sites (`import { ... } from './extension-loader.js'`)
 * keep working without code changes.
 */

import { withAdvisoryLock } from '../../db/advisory-lock.js';
import type { Database } from '../../db/index.js';
import { existsSync } from 'node:fs';
import { join, resolve, sep } from 'path';

// ── Lifecycle mutex (same-process) ───────────────────────────────────────────
//
// In-flight extension operations are tracked here so a second concurrent
// install/uninstall/enable for the SAME extension serialises behind the
// first one. The map self-cleans when the in-flight Promise settles
// (see `inMemoryMutex` finally block).
//
// Trade-off: when a wrapped operation runs an external long task (download,
// npm install) it holds one transaction open for that duration (the cross-replica
// pg_advisory_xact_lock lives in it — see withExtensionLock). That pins one
// connection, but only for an infrequent admin action, and it
// is the price of a lock that CANNOT leak — see the incident note on
// withExtensionLock. The pool default of 10 connections has headroom.
const extensionLifecycleLocks = new Map<string, Promise<unknown>>();

/** The last caller queued on an extension's lock: a new value means another caller is waiting. */
export const _lockTailForTests = (name: string) => extensionLifecycleLocks.get(`ext:${name}`);

/**
 * Pure same-process mutex keyed by string. Concurrent calls with the same key
 * are serialized; different keys run in parallel. The map self-cleans when no
 * call is in flight for a key.
 *
 * Exported for tests; production callers should prefer withExtensionLock which
 * layers on the Postgres advisory lock for cross-replica safety.
 */
export async function inMemoryMutex<T>(key: string, fn: () => Promise<T>): Promise<T> {
  // Chain onto the tail and register BEFORE awaiting anything. Awaiting the
  // prior first let every caller that arrived while it ran read the same
  // prior, wake together and run concurrently — three callers, two at once.
  const prior = extensionLifecycleLocks.get(key) ?? Promise.resolve();
  const current = prior
    .catch(() => {
      /* swallow — not our concern */
    })
    .then(fn);
  extensionLifecycleLocks.set(key, current);
  try {
    return await current;
  } finally {
    if (extensionLifecycleLocks.get(key) === current) {
      extensionLifecycleLocks.delete(key);
    }
  }
}

/**
 * Serialise lifecycle operations for an extension across both the
 * current process AND other engine replicas. Wraps `inMemoryMutex`
 * (which handles intra-process re-entry) around a Postgres
 * **transaction-scoped** `pg_advisory_xact_lock` (which fences other replicas).
 *
 * Why xact-scoped and NOT a session-level `pg_advisory_lock` on a reserved
 * connection: beta.25 tried the session-level form to avoid holding an open
 * transaction during the (multi-second) download/npm-install. It LEAKED in
 * production — under any interruption (e.g. two enables in a dependency chain
 * each holding their own lock, so neither `finally` ran, or a client that
 * disconnected mid-op) the pooled connection returned to the pool still holding
 * the session lock, and every later enable deadlocked. A real incident: 29
 * granted advisory locks stranded on idle pool connections, enables blocked 15+
 * minutes. `pg_advisory_xact_lock` cannot leak: Postgres releases it when the
 * transaction ends — commit OR rollback OR connection reset — which always
 * happens before the connection can be reused. `fn` opens its own transactions
 * on the pool; the only cost of the holder transaction (`withAdvisoryLock`) is
 * pinning one connection for the op's duration, which is negligible for an
 * infrequent admin action and vastly preferable to a cross-replica deadlock.
 * The holder outlives the pool's 60s idle-in-transaction timeout, which used to
 * end it mid-install: the lock dropped and the finished install answered with
 * a COMMIT error.
 *
 * DO NOT switch this back to a session-level lock without a mechanism that
 * DESTROYS the connection on release (so a leaked lock dies with it) — the
 * pooled session lock is a footgun.
 *
 * `hashtext` returns int4; `pg_advisory_xact_lock` accepts int8 — Postgres
 * implicitly widens. Different extension names hash to different keys
 * (collisions are theoretically possible but harmless — at worst two
 * unrelated extensions would serialize each other).
 */
export async function withExtensionLock<T>(
  db: Database,
  name: string,
  fn: () => Promise<T>,
  /** Bounds the wait for another replica's holder (`withAdvisoryLock`). */
  opts: { maxWait?: string } = {},
): Promise<T> {
  const key = `ext:${name}`;
  return inMemoryMutex(key, () => withAdvisoryLock(db, key, fn, opts));
}

// ── Network ──────────────────────────────────────────────────────────────────

/**
 * `fetch` with exponential-ish backoff for transient (5xx + 429)
 * failures. 4xx are returned immediately because retrying won't fix
 * a client error. Network errors retry up to 3 attempts (500 ms,
 * 2 s, 5 s); the last error surfaces if all attempts fail.
 *
 * Used by the marketplace catalog + tarball download paths.
 */
export async function fetchWithRetry(url: string, init: RequestInit): Promise<Response> {
  const delays = [500, 2000, 5000];
  let lastError: Error | undefined;
  for (let attempt = 0; attempt < delays.length; attempt++) {
    try {
      const res = await fetch(url, init);
      if (!res.ok && res.status >= 400 && res.status < 500 && res.status !== 429) {
        return res;
      }
      if (!res.ok && attempt < delays.length - 1) {
        await Bun.sleep(delays[attempt]);
        continue;
      }
      return res;
    } catch (err) {
      lastError = err as Error;
      if (attempt < delays.length - 1) {
        await Bun.sleep(delays[attempt]);
        continue;
      }
    }
  }
  throw lastError ?? new Error(`fetchWithRetry exhausted retries for ${url}`);
}

// ── Filesystem safety ────────────────────────────────────────────────────────

/**
 * Returns true iff `target` resolves to a path strictly inside `base`.
 * Used before destructive filesystem operations to prevent path-traversal
 * attacks (e.g. an extension named "../../../etc" trying to escape
 * EXTENSIONS_DIR).
 *
 * Both paths are resolved to absolute form before comparison; we also reject
 * the case where they resolve to the exact same path (you should not delete
 * the base directory itself).
 */
export function isPathInsideBase(base: string, target: string): boolean {
  // Synchronous on purpose. It was async (for a lazy `path` import), and
  // `if (!isPathInsideBase(...))` without an await negates a Promise — always
  // false — so the approve-capabilities guard never refused anything.
  const safeBase = resolve(base);
  const safeTarget = resolve(target);
  if (safeTarget === safeBase) return false;
  // Ensure base ends with a separator before the prefix check so
  // resolve('/foo') vs resolve('/foobar') is not a false match.
  const baseWithSep = safeBase.endsWith(sep) ? safeBase : safeBase + sep;
  return safeTarget.startsWith(baseWithSep);
}

// ── SQL parsing ──────────────────────────────────────────────────────────────

/**
 * Parsed SQL migration with separated UP / DOWN sections.
 *
 * The DOWN section starts at the first line that is EXACTLY `-- DOWN` (case
 * insensitive, trailing whitespace allowed). Everything before the marker is
 * UP; everything after the marker line is DOWN. If the marker is absent, the
 * whole file is UP and DOWN is null.
 */
export interface ParsedMigration {
  up: string;
  down: string | null;
}

export function parseMigrationSql(raw: string): ParsedMigration {
  // `\s*$`, not `\b`. This used to accept any line STARTING with `-- DOWN`, so
  // a comment like
  //
  //     -- DOWN: manual rollback required
  //
  // ended the UP section there and silently discarded every statement after
  // it — the extension installs, reports success, and has half a schema. The
  // engine's own runner (`db/migrations/index.ts:213`) has always used the
  // anchored form; the two parsers disagreeing about one marker is the whole
  // defect.
  //
  // Not hypothetical phrasing: the engine's `001_initial.sql:1207` contains
  // exactly that line, and running these two rules over it gives a schema of
  // 61 tables under one and 113 under the other. No extension uses the loose
  // form today, which is why nothing has broken yet.
  const downIdx = raw.search(/^--\s*DOWN\s*$/im);
  if (downIdx < 0) {
    return { up: raw.trim(), down: null };
  }
  const up = raw.slice(0, downIdx).trim();
  // Skip the marker line itself, keep everything after the next newline.
  const downSection = raw.slice(downIdx);
  const firstNewline = downSection.indexOf('\n');
  const downBody = firstNewline >= 0 ? downSection.slice(firstNewline + 1).trim() : '';
  return { up, down: downBody.length > 0 ? downBody : null };
}

// ── Directory size (quota check) ─────────────────────────────────────────────

/**
 * Compute the total size of a directory recursively, in bytes.
 * Returns 0 if the directory does not exist or any traversal fails.
 */
export async function directorySizeBytes(dir: string): Promise<number> {
  if (!existsSync(dir)) return 0;
  let total = 0;
  try {
    const { readdir, stat } = await import('fs/promises');
    const stack: string[] = [dir];
    while (stack.length > 0) {
      const current = stack.pop()!;
      const entries = await readdir(current, { withFileTypes: true });
      for (const entry of entries) {
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile()) {
          const st = await stat(full);
          total += st.size;
        }
      }
    }
  } catch {
    // Permission or transient FS errors — be lenient. A check that can't read
    // the directory shouldn't block install; better than false-positive quotas.
  }
  return total;
}

/** `zv_` + the extension name with non-alphanumerics folded to `_`: its own table namespace. */
export function ownedPrefixFor(extName: string): string {
  return `zv_${extName.replace(/[^a-z0-9]/gi, '_')}_`;
}
