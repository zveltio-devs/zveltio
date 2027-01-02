/**
 * External anchor of the audit chain heads (ADR 0060 decision 5).
 *
 * The hash chain shows a row changed or removed inside it, but not its newest
 * rows deleted together with their chain entries: what is left is a shorter
 * chain that verifies. So every chain's head (and its current genesis) is
 * written outside the database, to a target only the operator names
 * (`AUDIT_ANCHOR_TARGET`, env only — never the Studio's storage overlay, a row
 * in the very database the anchor guards), and verify compares.
 *
 * One new file or object per write, never one rewritten. Each chain is judged
 * against every anchor in the target, not only the newest (ADR 0060 amendment
 * 2026-11-23): whoever holds the anchor credentials can add a newer anchor, but
 * not remove the older ones an object lock keeps, and an added anchor can only
 * raise what a chain is held to. The writer compares the database with the
 * anchors of the last day and carries forward the anchored head of any chain
 * now behind one or changed, so the engine itself does not anchor the shorter
 * chain, nor a genesis the purge could not have cut.
 *
 * Ids and hashes only: tenant ids, sequence numbers, SHA-256 hex, a timestamp.
 */

import { link, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { type RawBuilder, sql } from 'kysely';
import type { Database } from '../db/index.js';
import { tryAdvisoryLock } from '../db/advisory-lock.js';
import { auditWindows } from './audit-window.js';
import { toJsonb } from './jsonb.js';

export interface ChainLink {
  seq: number;
  /** Hex. */
  hash: string;
}

/** One chain as anchored: its newest entry (the genesis when every entry was cut). */
export interface AnchoredChain {
  /** null: the instance's own chain. */
  tenant_id: string | null;
  head: ChainLink;
  genesis: ChainLink | null;
  /** The chain's retention window then, in days; 0 keeps it all. Absent before 3.0.0-beta.159. */
  days?: number;
}

export interface AnchorFile {
  v: 1;
  at: string;
  chains: AnchoredChain[];
}

/**
 * `ok`: the anchored entry is still on the chain, unchanged. `covered`: the
 * retention purge cut past it, no sooner after the anchor was written than the
 * chain's retention window (`cutWindow`, less an hour of slack), and not dated
 * ahead of now. `behind`: the chain ends before
 * the anchored entry — its newest rows were removed. `changed`: the entry at the
 * anchored seq is gone or hashes differently. `genesis_changed`: the chain's
 * genesis moved back or changed.
 */
export type AnchorStatus = 'ok' | 'covered' | 'behind' | 'changed' | 'genesis_changed';

export type AnchorReport =
  | { configured: false }
  | { configured: true; error: string }
  | {
      configured: true;
      /** When the newest anchor was written; null before the first. */
      at: string | null;
      chains: { tenant_id: string | null; status: AnchorStatus; anchored: ChainLink }[];
    }
  /** The target holds no anchor while the database holds chains. */
  | { configured: true; missing: true };

/** The database side of one chain. */
export interface ChainState {
  head: ChainLink | null;
  /** `cut_ms`: when the database says the cut was made (epoch ms). */
  genesis: (ChainLink & { cut_ms: number }) | null;
  /** Hash of the entry at the anchored seq, null when there is none. */
  atAnchored: string | null;
}

const PREFIX = 'zveltio-audit-anchor-';
const MAX_MS = 9_999_999_999_999;

/**
 * `AUDIT_ANCHOR_INTERVAL_MINUTES`, 5 to 60: rows written since the last anchor
 * are the ones whose removal it cannot show. Sooner than five minutes would make
 * the writer, which compares with every anchor of the last day, read too many.
 */
function intervalMs(): number {
  const raw = process.env.AUDIT_ANCHOR_INTERVAL_MINUTES?.trim() || '60';
  const minutes = /^\d+$/.test(raw) ? Number(raw) : 0;
  if (minutes >= 5 && minutes <= 60) return minutes * 60_000;
  console.error(
    `[audit-anchor] AUDIT_ANCHOR_INTERVAL_MINUTES=${JSON.stringify(raw)} is not a whole ` +
      'number from 5 to 60; the chains are anchored every 60 minutes.',
  );
  return 60 * 60_000;
}

type Target = { kind: 'dir'; dir: string } | { kind: 's3'; client: Bun.S3Client; prefix: string };

/** null when unset; throws when set to something that is not a target. */
export function anchorTarget(): Target | null {
  const raw = process.env.AUDIT_ANCHOR_TARGET?.trim() ?? '';
  if (raw === '') return null;
  if (raw.startsWith('s3://')) {
    const url = new URL(raw);
    if (!url.hostname) throw new Error('AUDIT_ANCHOR_TARGET s3:// names no bucket');
    const path = decodeURIComponent(url.pathname).replace(/^\/+|\/+$/g, '');
    const env = process.env;
    // Own credentials when set, so whoever holds the files store's keys cannot
    // delete anchors; both or neither. Not a write-only account: the writer and
    // verify list and read every anchor first, so it needs list, read and
    // write, and no delete.
    const ownKey = env.AUDIT_ANCHOR_S3_ACCESS_KEY;
    const ownSecret = env.AUDIT_ANCHOR_S3_SECRET_KEY;
    if (!ownKey !== !ownSecret) {
      throw new Error(
        'AUDIT_ANCHOR_S3_ACCESS_KEY and AUDIT_ANCHOR_S3_SECRET_KEY must be set together',
      );
    }
    return {
      kind: 's3',
      prefix: path ? `${path}/` : '',
      client: new Bun.S3Client({
        bucket: url.hostname,
        endpoint: env.S3_ENDPOINT || undefined,
        region: env.S3_REGION || undefined,
        accessKeyId: (ownKey ? ownKey : env.S3_ACCESS_KEY) || undefined,
        secretAccessKey: (ownSecret ? ownSecret : env.S3_SECRET_KEY) || undefined,
      }),
    };
  }
  if (!isAbsolute(raw)) {
    throw new Error(
      `AUDIT_ANCHOR_TARGET=${JSON.stringify(raw)} is neither an absolute directory ` +
        'nor s3://<bucket>/<prefix>',
    );
  }
  return { kind: 'dir', dir: raw };
}

/** Newest first in an ascending listing. */
export const anchorName = (ms: number) =>
  `${PREFIX}${String(MAX_MS - ms).padStart(13, '0')}-${new Date(ms).toISOString().replace(/[-:.]/g, '')}.json`;

/**
 * Every anchor in the target (~8760 a year at one an hour, read in batches),
 * or with `since` (epoch ms) only those its name dates at or after it, and the
 * newest always: names sort newest first.
 */
async function readAnchors(t: Target, since?: number): Promise<AnchorFile[]> {
  let texts: { name: string; read: () => Promise<string>; modified?: string }[];
  if (t.kind === 'dir') {
    // Never created: an absent directory is an unmounted target, and anchoring
    // to the root filesystem in its place would look like it worked.
    const names = await readdir(t.dir).catch((e: NodeJS.ErrnoException) => {
      throw new Error(`AUDIT_ANCHOR_TARGET directory ${t.dir} cannot be read (${e.code})`);
    });
    texts = names
      .filter((n) => n.startsWith(PREFIX) && n.endsWith('.json'))
      .map((n) => ({ name: n, read: () => readFile(join(t.dir, n), 'utf8') }));
  } else {
    texts = [];
    let continuationToken: string | undefined;
    do {
      const page = await t.client.list({ prefix: `${t.prefix}${PREFIX}`, continuationToken });
      for (const o of page.contents ?? []) {
        texts.push({
          name: o.key,
          read: () => t.client.file(o.key).text(),
          modified: o.lastModified,
        });
      }
      if (page.isTruncated && !page.nextContinuationToken) {
        throw new Error('the anchor listing was cut short with no way to continue it');
      }
      continuationToken = page.isTruncated ? page.nextContinuationToken : undefined;
    } while (continuationToken);
  }
  texts.sort((a, b) => (a.name < b.name ? -1 : 1));
  if (since !== undefined) {
    // The name's date, not the file's: a name dated wrong fails verify, which reads all.
    const dated = (n: string) =>
      MAX_MS - Number(n.slice(n.lastIndexOf('/') + 1).slice(PREFIX.length, PREFIX.length + 13));
    texts = texts.filter((f, i) => i === 0 || dated(f.name) >= since);
  }
  const out: AnchorFile[] = [];
  for (let i = 0; i < texts.length; i += 32) {
    const batch = texts.slice(i, i + 32);
    for (const [k, text] of (await Promise.all(batch.map((f) => f.read()))).entries()) {
      // Any malformed anchor fails verify: one written in place of a good one is
      // the tampering this guards against, and it says which file.
      let a: unknown = null;
      try {
        a = JSON.parse(text);
      } catch {}
      const name = batch[k]!.name;
      const at = Date.parse((a as AnchorFile | null)?.at ?? '');
      if (at > Date.now() + SKEW_MS) {
        throw new Error(
          `the audit anchor ${name} is dated in the future: a clock was wrong when it was written, ` +
            'or the engine did not write it. Once you know which, point AUDIT_ANCHOR_TARGET at a ' +
            'new directory or prefix',
        );
      }
      if (!wellFormed(a, name.slice(name.lastIndexOf('/') + 1))) {
        throw new Error(`the audit anchor ${name} is malformed`);
      }
      // Object lock keeps an anchor's version, not its key: a PUT to the same
      // key makes a new current version, which is what a read returns. The
      // store, not the writer, sets LastModified, so a replaced anchor shows a
      // write time long after its own `at`.
      const modified = Date.parse(batch[k]!.modified ?? '');
      if (t.kind === 's3' && !(modified <= Date.parse(a.at) + REPLACED_MS)) {
        throw new Error(
          `the audit anchor ${name} was stored after its own date (replaced), or the store gave no write time`,
        );
      }
      out.push(a);
    }
  }
  return out;
}

const HEX = /^[0-9a-f]{64}$/;
/** A day of clock skew between replicas; an anchor dated later is not one the engine wrote. */
const SKEW_MS = 24 * 60 * 60_000;
/** The engine and the object store clocks may differ by this much; a replacement older than it is caught. */
const REPLACED_MS = 60 * 60_000;
/**
 * The retention purge's shortest window (the database refuses one under a
 * day): it cuts no row younger than this. SLACK_MS: a row is dated at its
 * transaction's start, and the engine's clock and the database's may differ.
 */
const MIN_WINDOW_MS = 24 * 60 * 60_000;
const SLACK_MS = 60 * 60_000;
/** The purge anchors before it cuts, and the anchor goes on being written while it runs. */
const ANCHORED_BEFORE_CUT_MS = 3 * 60 * 60_000;

const isLink = (l: unknown): l is ChainLink =>
  typeof l === 'object' &&
  l !== null &&
  Number.isSafeInteger((l as ChainLink).seq) &&
  (l as ChainLink).seq >= 0 &&
  typeof (l as ChainLink).hash === 'string' &&
  HEX.test((l as ChainLink).hash);

/**
 * The shape the writer writes, under the name it gives it: `at` parses, is not
 * in the future, and is what the name encodes, so the name sorting first is the
 * newest `at`.
 */
function wellFormed(a: unknown, name: string): a is AnchorFile {
  const f = a as AnchorFile | null;
  if (f?.v !== 1 || typeof f.at !== 'string' || !Array.isArray(f.chains)) return false;
  const at = Date.parse(f.at);
  if (!Number.isFinite(at) || at > Date.now() + SKEW_MS || anchorName(at) !== name) return false;
  return f.chains.every(
    (c) =>
      typeof c === 'object' &&
      c !== null &&
      (c.tenant_id === null || typeof c.tenant_id === 'string') &&
      isLink(c.head) &&
      (c.genesis === null || isLink(c.genesis)) &&
      (c.days === undefined || (Number.isSafeInteger(c.days) && c.days >= 0)),
  );
}

/** One chain as some anchor holds it, at the latest time an anchor held it so. */
interface Held {
  chain: AnchoredChain;
  at: number;
}

/**
 * Per chain, what the anchors hold it to: every distinct (head, genesis) any
 * anchor names, each at the latest time an anchor named it — so a cut is
 * `covered` only if made after every anchor that held that head. A chain is
 * judged against each and answers its worst status, so an added anchor (a
 * higher head included) never takes an older one out of the judgment.
 */
function heldTo(anchors: AnchorFile[]): Map<string | null, Held[]> {
  const all = new Map<string | null, Map<string, Held>>();
  for (const a of anchors) {
    const at = Date.parse(a.at);
    for (const c of a.chains) {
      let held = all.get(c.tenant_id);
      if (!held) {
        held = new Map();
        all.set(c.tenant_id, held);
      }
      const key = JSON.stringify([c.head, c.genesis]);
      const was = held.get(key);
      if (!was || at > was.at) held.set(key, { chain: c, at });
    }
  }
  return new Map([...all].map(([t, held]) => [t, [...held.values()]]));
}

async function writeAnchor(t: Target, a: AnchorFile): Promise<string> {
  const name = anchorName(Date.parse(a.at));
  const body = `${JSON.stringify(a)}\n`;
  if (t.kind === 'dir') {
    // Whole or not at all: a temp file outside the name filter, then link(),
    // which refuses an existing name, so no anchor is ever overwritten.
    const tmp = join(t.dir, `.${name}.${crypto.randomUUID()}.tmp`);
    await writeFile(tmp, body, { flag: 'wx' });
    try {
      await link(tmp, join(t.dir, name));
    } finally {
      await unlink(tmp);
    }
    return join(t.dir, name);
  }
  // No conditional PUT in Bun's client: write-once is the bucket's object lock.
  await t.client.write(`${t.prefix}${name}`, body, { type: 'application/json' });
  return `${t.prefix}${name}`;
}

const windowMs = (days: number) => (days === 0 ? Infinity : days * 24 * 60 * 60_000);

/** The longest window the anchors dated in [`from`, `to`] state for a chain (ms), and the newest of them. */
function stated(
  anchors: AnchorFile[],
  tenantId: string | null,
  from: number,
  to: number,
): { window: number; at: number } | null {
  const found = anchors.flatMap((a) => {
    const at = Date.parse(a.at);
    const days = a.chains.find((c) => c.tenant_id === tenantId)?.days;
    return at < from || at > to || days === undefined ? [] : [{ at, window: windowMs(days) }];
  });
  if (found.length === 0) return null;
  return {
    window: Math.max(...found.map((f) => f.window)),
    at: Math.max(...found.map((f) => f.at)),
  };
}

/**
 * Pure: how long after an anchor a cut made at `cutMs` may take the entries that
 * anchor had not seen (ms). The longest window the anchors of the day before the
 * cut state: the purge keeps to the same one (`anchorAuditChains`), so it holds
 * whatever the operator sets later, and an added anchor cannot shorten it. The
 * engine anchors just before it purges, so a cut no anchor precedes is not the
 * purge's. Anchors written before they stated a window hold a cut to the
 * shortest the database admits.
 */
export function cutWindow(tenantId: string | null, cutMs: number, anchors: AnchorFile[]): number {
  const from = cutMs - MIN_WINDOW_MS;
  const before = stated(anchors, tenantId, from, cutMs);
  if (before && before.at >= cutMs - ANCHORED_BEFORE_CUT_MS) {
    return Math.max(MIN_WINDOW_MS, before.window);
  }
  // The engine's clock a little ahead of the database's, and no anchor earlier that day.
  const around = stated(anchors, tenantId, from, cutMs + SLACK_MS);
  if (around && around.at > cutMs) return Math.max(MIN_WINDOW_MS, around.window);
  const aware = anchors.some(
    (a) => Date.parse(a.at) <= cutMs && a.chains.some((c) => c.days !== undefined),
  );
  return aware ? Infinity : MIN_WINDOW_MS;
}

/**
 * Pure: how the database stands against one anchored chain, anchored at
 * `anchoredAt` (epoch ms), judged at `now`. A cut past the anchored head
 * reaches entries the anchor had not yet seen, so rows younger than the
 * anchor: the purge cuts them `window` later at the earliest. A cut row dated
 * sooner, or ahead of now, is not one the purge made (the table owner can
 * write one); the writer carries such a chain forward, so a forged date that
 * passes once `now` reaches it meets a newer anchor that still contradicts it.
 */
export function judgeAnchor(
  anchored: AnchoredChain,
  db: ChainState,
  anchoredAt: number,
  now = Date.now(),
  window = MIN_WINDOW_MS,
): AnchorStatus {
  const ag = anchored.genesis;
  const g = db.genesis;
  if (ag && (!g || g.seq < ag.seq || (g.seq === ag.seq && g.hash !== ag.hash))) {
    return 'genesis_changed';
  }
  const a = anchored.head;
  if (!db.head || db.head.seq < a.seq) return 'behind';
  if (g && g.seq >= a.seq) {
    if (g.seq > a.seq) {
      const purged = g.cut_ms >= anchoredAt + window - SLACK_MS && g.cut_ms <= now + SLACK_MS;
      return purged ? 'covered' : 'changed';
    }
    return g.hash === a.hash ? 'ok' : 'changed';
  }
  return db.atAnchored === a.hash ? 'ok' : 'changed';
}

/**
 * The chains `table` holds, as `SELECT … AS tenant_id` (null is the instance's).
 * One step through the index `(tenant_id, seq)` per chain: a `DISTINCT` read every
 * entry of every chain, each hour and each night.
 */
export function chainsIn(
  table: 'zv_audit_chain' | 'zv_audit_chain_cut',
): RawBuilder<{ tenant_id: string | null }> {
  const t = sql.table(table);
  return sql`
    WITH RECURSIVE chain(tenant_id) AS (
      (SELECT tenant_id FROM ${t} WHERE tenant_id IS NOT NULL ORDER BY tenant_id LIMIT 1)
      UNION ALL
      SELECT (SELECT n.tenant_id FROM ${t} n
               WHERE n.tenant_id > chain.tenant_id ORDER BY n.tenant_id LIMIT 1)
        FROM chain WHERE chain.tenant_id IS NOT NULL
    )
    SELECT tenant_id::text AS tenant_id FROM chain WHERE tenant_id IS NOT NULL
    UNION ALL SELECT NULL WHERE EXISTS (SELECT 1 FROM ${t} WHERE tenant_id IS NULL)`;
}

/** As the table owner: neither chain table is under RLS, the request role holds nothing on them. */
async function chainState(
  db: Database,
  tenantId: string | null,
): Promise<Omit<ChainState, 'atAnchored'>> {
  const own = tenantId === null ? sql`tenant_id IS NULL` : sql`tenant_id = ${tenantId}::uuid`;
  const r = await sql<{
    head: ChainLink | null;
    genesis: ChainState['genesis'];
  }>`
    SELECT
      (SELECT json_build_object('seq', seq, 'hash', encode(hash, 'hex')) FROM zv_audit_chain
        WHERE ${own} ORDER BY seq DESC LIMIT 1) AS head,
      (SELECT json_build_object('seq', seq, 'hash', encode(hash, 'hex'),
                                'cut_ms', extract(epoch FROM cut_at) * 1000)
         FROM zv_audit_chain_cut WHERE ${own} ORDER BY seq DESC LIMIT 1) AS genesis`.execute(db);
  const row = r.rows[0];
  return {
    head: row?.head ?? (row?.genesis ? { seq: row.genesis.seq, hash: row.genesis.hash } : null),
    genesis: row?.genesis ?? null,
  };
}

const holds = (s: AnchorStatus) => s === 'ok' || s === 'covered';

const SEVERITY: Record<AnchorStatus, number> = {
  ok: 0,
  covered: 1,
  behind: 2,
  changed: 3,
  genesis_changed: 4,
};

/** One chain against what the anchors hold it to: its worst status. */
async function judgeChain(
  db: Database,
  tenantId: string | null,
  held: Held[],
  anchors: AnchorFile[],
): Promise<{ status: AnchorStatus; anchored: AnchoredChain }> {
  const state = await chainState(db, tenantId);
  const own = tenantId === null ? sql`tenant_id IS NULL` : sql`tenant_id = ${tenantId}::uuid`;
  const seqs = toJsonb([...new Set(held.map((h) => h.chain.head.seq))]);
  const at = await sql<{ seq: string; hash: string }>`
    SELECT seq::text AS seq, encode(hash, 'hex') AS hash FROM zv_audit_chain
     WHERE ${own}
       AND seq IN (SELECT jsonb_array_elements_text(${seqs})::bigint)`.execute(db);
  const cutMs = state.genesis?.cut_ms;
  const window = cutMs === undefined ? undefined : cutWindow(tenantId, cutMs, anchors);
  const hashAt = new Map(at.rows.map((r) => [Number(r.seq), r.hash]));
  let worst: { status: AnchorStatus; anchored: AnchoredChain } | null = null;
  for (const h of held) {
    const status = judgeAnchor(
      h.chain,
      { ...state, atAnchored: hashAt.get(h.chain.head.seq) ?? null },
      h.at,
      undefined,
      window,
    );
    const rank = SEVERITY[status] - (worst ? SEVERITY[worst.status] : -1);
    if (rank > 0 || (rank === 0 && h.chain.head.seq > worst!.anchored.head.seq)) {
      worst = { status, anchored: h.chain };
    }
  }
  return worst!;
}

/** Verify's side: the database against every anchor. */
export async function verifyAnchor(db: Database): Promise<AnchorReport> {
  try {
    const target = anchorTarget();
    if (!target) return { configured: false };
    const anchors = await readAnchors(target);
    if (anchors.length === 0) {
      // An empty target is not a clean one: a fresh install leaves this at its
      // first write (boot writes at once); emptying the target re-baselines.
      const any = await sql<{ any: boolean }>`
        SELECT EXISTS (SELECT 1 FROM zv_audit_chain)
            OR EXISTS (SELECT 1 FROM zv_audit_chain_cut) AS any`.execute(db);
      return any.rows[0]?.any
        ? { configured: true, missing: true }
        : { configured: true, at: null, chains: [] };
    }
    const chains = [];
    for (const [tenant_id, held] of heldTo(anchors)) {
      const { status, anchored } = await judgeChain(db, tenant_id, held, anchors);
      chains.push({ tenant_id, status, anchored: anchored.head });
    }
    return { configured: true, at: newestAt(anchors), chains };
  } catch (err) {
    return { configured: true, error: (err as Error).message };
  }
}

const newestAt = (anchors: AnchorFile[]) =>
  anchors.reduce((m, a) => (Date.parse(a.at) > Date.parse(m) ? a.at : m), anchors[0]!.at);

export const anchorHolds = (r: AnchorReport): boolean =>
  !('error' in r) &&
  !('missing' in r) &&
  (!('chains' in r) || r.chains.every((c) => holds(c.status)));

/**
 * An anchor dated ahead says its head is younger than it is, and a cut the purge
 * makes on time then reads as one made too soon; one dated behind seems not to
 * precede the cut it was written for. Where the two clocks disagree by more than
 * verify allows, none is written.
 */
async function refuseClockApart(db: Database): Promise<void> {
  const r = await sql<{ ms: number }>`
    SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS ms`.execute(db);
  const apart = Date.now() - r.rows[0]!.ms;
  if (Math.abs(apart) > SLACK_MS) {
    throw new Error(
      `this machine's clock is ${Math.round(Math.abs(apart) / 60_000)} minutes ` +
        `${apart > 0 ? 'ahead of' : 'behind'} the database's: ` +
        'nothing is anchored until they agree',
    );
  }
}

/**
 * Write every chain's head, genesis and window as a new anchor. A chain behind an
 * anchor of the last day or changed against it keeps its anchored values: the evidence stays
 * until the operator, having looked, points AUDIT_ANCHOR_TARGET at a new prefix.
 */
export async function anchorAuditChains(db: Database): Promise<{
  written: boolean;
  at?: string;
  carried?: (string | null)[];
  /** The longest window the anchors of the last day state for a chain, this one
   * included, in days (0 keeps it all): a shorter one is the purge's a day later. */
  purgeDays?: (tenantId: string | null) => number;
}> {
  const target = anchorTarget();
  if (!target) return { written: false };
  await refuseClockApart(db);
  const windowOf = auditWindows();
  // The anchors of the last day (and the newest): verify reads every one, so
  // an added newer anchor cannot hide a cut from it, and reading them all each
  // hour would grow with the target. A day, because a cut past an entry
  // anchored that recently is no purge's; the newest alone may already hold
  // the forged genesis's own seq. Carrying forward keeps the evidence in the
  // newest file too.
  const anchors = await readAnchors(target, Date.now() - MIN_WINDOW_MS - SLACK_MS);
  const prev = heldTo(anchors);
  const listed = await sql<{ tenant_id: string | null }>`
    SELECT tenant_id FROM (${chainsIn('zv_audit_chain')}) c
     UNION SELECT tenant_id FROM (${chainsIn('zv_audit_chain_cut')}) k`.execute(db);
  const tenants = new Set([...listed.rows.map((r) => r.tenant_id), ...prev.keys()]);
  const chains: AnchoredChain[] = [];
  const carried: (string | null)[] = [];
  for (const tenant_id of tenants) {
    const held = prev.get(tenant_id);
    if (held) {
      const { status, anchored } = await judgeChain(db, tenant_id, held, anchors);
      if (!holds(status)) {
        chains.push({ ...anchored, days: windowOf?.(tenant_id) ?? 0 });
        carried.push(tenant_id);
        continue;
      }
    }
    const state = await chainState(db, tenant_id);
    const g = state.genesis;
    if (state.head) {
      chains.push({
        tenant_id,
        head: state.head,
        genesis: g && { seq: g.seq, hash: g.hash },
        days: windowOf?.(tenant_id) ?? 0,
      });
    }
  }
  // Past the newest anchor even if the clock stepped back, or it would sort behind it.
  const last = anchors.length ? Date.parse(newestAt(anchors)) + 1 : 0;
  const at = new Date(Math.max(Date.now(), last)).toISOString();
  const file: AnchorFile = { v: 1, at, chains };
  await writeAnchor(target, file);
  if (carried.length) {
    console.error(
      `[audit-anchor] chain(s) ${carried.map((t) => t ?? 'instance').join(', ')} no longer ` +
        'match the anchors; their anchored head is carried forward. See GET /api/admin/audit/verify.',
    );
  }
  const all = [...anchors, file];
  const purgeDays = (tenantId: string | null) => {
    const window = stated(all, tenantId, Number.NEGATIVE_INFINITY, Infinity)?.window ?? Infinity;
    return window === Infinity ? 0 : window / windowMs(1);
  };
  return { written: true, at, carried, purgeDays };
}

/**
 * Anchor at boot and every hour (`intervalMs`), on one replica at a time. Unset, nothing is
 * scheduled and verify answers `anchor: { configured: false }`.
 */
export function scheduleAuditAnchor(db: Database): () => void {
  try {
    if (!anchorTarget()) {
      console.warn(
        '[audit-anchor] AUDIT_ANCHOR_TARGET is unset: the audit chain heads are not ' +
          'anchored outside the database, and a cut tail would verify.',
      );
      return () => {};
    }
  } catch (err) {
    console.error(`[audit-anchor] ${(err as Error).message}; nothing is anchored.`);
    return () => {};
  }
  const tick = () =>
    tryAdvisoryLock(db, 'zveltio:audit-anchor', () => anchorAuditChains(db)).catch((err) =>
      console.error('[audit-anchor] write failed:', (err as Error).message),
    );
  void tick();
  const timer = setInterval(tick, intervalMs());
  return () => clearInterval(timer);
}
