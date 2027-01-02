#!/usr/bin/env bun
/**
 * Live probe of the extensions' views (ADR 0042).
 *
 * It enables every extension that has Studio pages on a running engine and reads,
 * through the data API, each of its own collections its views name. A view's
 * names are checked without an engine (`check-extension-views`); this proves the
 * engine serves what they name.
 *
 * Failure model (so the gate is meaningful but not flaky):
 *   HARD (exit 1): a collection answers 404, 5xx, or 2xx without `records`.
 *   SOFT (warn):   any other 4xx, and an extension that cannot be enabled here
 *                  (a Postgres extension the image does not ship).
 *
 * Usage: BASE_URL=… bun scripts/probe-extension-views.ts [extensions-root]
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { SIBLING_ROOT } from './lib/require-sibling.js';
import { steppedUpFetch } from '../packages/engine/src/testing/step-up.ts';

const EXT_ROOT = process.argv[2] ?? SIBLING_ROOT;
const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:3000';
const EMAIL = process.env.TEST_EMAIL ?? 'admin@zveltio.com';
const PASS = process.env.TEST_PASS ?? 'Test-4821-pass';

function findManifests(dir: string, acc: string[] = []): string[] {
  for (const ent of readdirSync(dir)) {
    if (ent === 'node_modules' || ent.startsWith('.')) continue;
    const p = join(dir, ent);
    if (statSync(p).isDirectory()) findManifests(p, acc);
    else if (ent === 'manifest.json') acc.push(p);
  }
  return acc;
}

async function signIn(): Promise<string> {
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASS }),
  });
  const cookie = res.headers.get('set-cookie')?.split(';')[0] ?? '';
  if (!cookie) throw new Error('sign-in failed');
  return cookie;
}

/** Every collection a view reads, wherever it is named. */
function collectionsOf(node: unknown, acc: Set<string>): Set<string> {
  if (Array.isArray(node)) for (const x of node) collectionsOf(x, acc);
  else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (k === 'collection' && typeof v === 'string') acc.add(v);
      else collectionsOf(v, acc);
    }
  }
  return acc;
}

const cookie = await signIn();
// The god steps up every extension mutation (lib/step-up.ts) with a soft
// passkey. PROBE_PASSKEY_FILE lets the next probe against the same engine reuse
// the passkey this one enrolled: a second factor would itself need a step-up.
const godFetch = await steppedUpFetch(
  BASE,
  cookie,
  PASS,
  process.env.BETTER_AUTH_URL ?? BASE,
  process.env.PROBE_PASSKEY_FILE,
);
const headers = { Cookie: cookie };

type Sev = 'OK' | 'HARD' | 'SOFT';
type Row = { name: string; collection: string; status: number; sev: Sev; note: string };
const rows: Row[] = [];

type Todo = { name: string; collections: string[]; refusal?: { status: number; reason: string } };
const todo: Todo[] = [];
// Declared dependencies by extension name, for every manifest in the catalogue.
const dependsOn = new Map<string, string[]>();

for (const manifestPath of findManifests(EXT_ROOT).sort()) {
  const dir = dirname(manifestPath);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const name = manifest.name;
  dependsOn.set(
    name,
    // A dependency is a name or { name, minVersion }.
    (Array.isArray(manifest.dependencies) ? manifest.dependencies : []).map((d: unknown) =>
      typeof d === 'string' ? d : (d as { name: string }).name,
    ),
  );
  const named = new Set<string>();
  for (const p of manifest.studio?.pages ?? []) {
    const file = join(dir, 'studio', String(p?.schema));
    if (p?.schema && existsSync(file)) {
      collectionsOf(JSON.parse(readFileSync(file, 'utf8')), named);
    }
  }
  const own: string[] = manifest.collections ?? [];
  const collections = own.filter((c) => named.has(c));
  if (collections.length > 0) todo.push({ name, collections });
}

// Enable in passes. The catalogue is walked alphabetically, so an extension
// that requires another one (ecommerce/store needs operations/inventory,
// finance/banking needs finance/invoicing) is reached before its dependency and
// refused with 422 "Missing required extensions". A single pass reported that
// as SOFT, and those extensions were never probed at all. Retrying
// the refusals once everything else is on lets dependencies land first; a pass
// that enables nothing new ends it.
//
// The passes only reach extensions that have a view of a collection, so a dependency
// without one (content/document-templates, hr/employees, finance/invoicing)
// was never enabled and its dependents never probed. Enable every declared
// dependency of a probed extension first, deepest first; one that fails here
// shows up as the dependent's refusal below.
const enabledDeps = new Set<string>();
async function enableDeps(name: string): Promise<void> {
  for (const dep of dependsOn.get(name) ?? []) {
    if (enabledDeps.has(dep)) continue;
    enabledDeps.add(dep);
    await enableDeps(dep);
    await godFetch(`/api/marketplace/${encodeURIComponent(dep)}/enable`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: '{}',
    });
  }
}
for (const { name } of todo) await enableDeps(name);

let queue = todo;
while (queue.length > 0) {
  const refused: Todo[] = [];
  for (const { name, collections } of queue) {
    // Enable the extension before probing. An enable failure is a SOFT result,
    // not a contract failure: in CI it usually means a missing Postgres
    // extension (postgis / pg_trgm) the image doesn't ship — an environment
    // limitation, not a broken extension. The gate hard-fails only on an
    // extension that enabled but whose collections are not served.
    const enc = encodeURIComponent(name);
    const enableRes = await godFetch(`/api/marketplace/${enc}/enable`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: '{}',
    });
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const enableBody = (await enableRes.json().catch(() => ({}))) as any;
    if (!enableBody?.success) {
      // H-13 made every non-2xx an RFC 9457 problem+json envelope, where the
      // human-readable reason lives in `detail` — reading only error/message
      // (the pre-H-13 shape) silently printed an empty note, which is exactly
      // when the note matters. Keep the legacy keys as a fallback.
      const reason = (enableBody?.detail ?? enableBody?.error ?? enableBody?.message ?? '')
        .toString()
        .slice(0, 120);
      refused.push({ name, collections, refusal: { status: enableRes.status, reason } });
      continue;
    }

    for (const collection of collections) {
      const res = await fetch(`${BASE}/api/data/${collection}?limit=1`, { headers });
      const text = await res.text();
      let records: unknown;
      try {
        records = (JSON.parse(text) as { records?: unknown }).records;
      } catch {
        // Not JSON: reported below as an answer without `records`.
      }
      const sev: Sev =
        res.status === 404 || res.status >= 500 || (res.ok && !Array.isArray(records))
          ? 'HARD'
          : res.ok
            ? 'OK'
            : 'SOFT';
      const note = sev === 'OK' ? '' : text.slice(0, 100).replace(/\s+/g, ' ');
      rows.push({ name, collection, status: res.status, sev, note });
    }
  }
  if (refused.length < queue.length) {
    queue = refused;
    continue;
  }
  for (const { name, refusal } of refused) {
    rows.push({
      name,
      collection: '-',
      status: refusal?.status ?? 0,
      sev: 'SOFT',
      note: `enable failed (env/deps?): ${refusal?.reason ?? ''}`,
    });
  }
  break;
}

const hard = rows.filter((r) => r.sev === 'HARD');
const soft = rows.filter((r) => r.sev === 'SOFT');
const ok = rows.filter((r) => r.sev === 'OK');

console.log(`\n=== Live probe of the collections extension views name (${rows.length}) ===`);
console.log(`OK: ${ok.length} | HARD fail: ${hard.length} | SOFT warn: ${soft.length}\n`);
for (const r of rows) {
  console.log(`${r.sev}\t${r.status}\t${r.name}\t${r.collection}\t${r.note}`);
}
if (hard.length) {
  console.log(`\n--- HARD FAILURES (${hard.length}) ---`);
  for (const r of hard) console.log(`  ${r.name}\t${r.collection}\t${r.note}`);
}

// Every row SOFT means nothing was probed: an engine whose enable route refuses
// every extension would otherwise pass this gate with 50 warnings.
if (ok.length === 0) {
  console.log('\n--- NO COLLECTION WAS PROBED --- every extension was refused or soft-failed.');
  process.exit(1);
}
process.exit(hard.length > 0 ? 1 : 0);
