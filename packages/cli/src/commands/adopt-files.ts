import { existsSync, statSync } from 'fs';
import { lstat, realpath } from 'fs/promises';
import { sep } from 'path';
import { containedPath, type FilesTable, readPostgres } from './adopt.js';
import {
  type Call,
  KEY_MAP,
  loadKeyMap,
  makeCall,
  openRun,
  type Reply,
  tenantSlug,
  why,
} from './adopt-data.js';
import type { ZveltioApiError } from '@zveltio/sdk';
import { goesInParts, uploadInParts } from '@zveltio/sdk/upload';
import { engineFetch } from '../lib/engine-session.js';

/**
 * `zveltio adopt files` (ADR 0054 slice 3b3): copy the files of a Supabase
 * `storage.objects` or a Directus `directus_files` into the engine through
 * `POST /api/storage/upload`, or in parts for a large one, each recorded as the engine user the source
 * owner maps to (`owner`, an instance administrator's key with `rls_bypass`).
 * The bytes come from a directory or an S3 bucket, one file at a time. The key
 * map (`byod_key_map`, collection = the source files table) holds source id ->
 * engine file id in the tenant the file went to, so a re-run uploads nothing
 * twice and `adopt data` writes a `file` field from it. The source is read only.
 */

// ── Source ──────────────────────────────────────────────────────────────────

export interface SrcFile {
  key: string;
  /** Under the bytes' root: Supabase `<bucket_id>/<name>`, Directus `filename_disk`. */
  path: string;
  /** The name the engine shows: the original / download name. */
  name: string;
  /** The source owner (a users key), null when the file has none. */
  owner: string | null;
}
export interface FileSrc {
  /** Files with a key after `after`, ordered by key text. */
  page(after: string | null, limit: number): Promise<SrcFile[]>;
}
/** The file's bytes: null when it is not there; throws when its path is refused. */
export type Bytes = (path: string) => Promise<Blob | null>;
export type Upload = (blob: Blob, name: string, owner?: string) => Promise<Reply>;

const q = (id: string) => `"${id.replace(/"/g, '""')}"`;

/** A PostgreSQL error can carry the host or the DSN: say what failed, with its code or class only. */
export const safeSourceError = (phase: string, e: unknown) =>
  `${phase}: ${(e as { code?: string })?.code ?? (e instanceof Error ? e.name : 'error')}`;

/** One short read-only transaction per page: the connection is not held open across the uploads. */
export function pgFileSource(sql: Bun.SQL, f: FilesTable): FileSrc {
  return {
    async page(after, limit) {
      const where = after === null ? '' : `WHERE ${q(f.idCol)}::text > $1`;
      let rows: { k: string; path: string | null; name: string | null; owner: string | null }[];
      try {
        rows = (await sql.begin('read only', (tx) =>
          tx.unsafe(
            `SELECT ${q(f.idCol)}::text AS k, ${f.pathExpr} AS path, ${f.nameExpr} AS name, ${f.ownerExpr ?? 'NULL'} AS owner
           FROM ${q(f.schema)}.${q(f.table)} ${where} ORDER BY ${q(f.idCol)}::text LIMIT ${limit}`,
            after === null ? [] : [after],
          ),
        )) as typeof rows;
      } catch (e) {
        throw new Error(safeSourceError('source query failed', e));
      }
      return rows.map((r) => ({
        key: r.k,
        path: r.path ?? '',
        name: r.name || r.k,
        owner: r.owner || null,
      }));
    },
  };
}

/**
 * A directory: `Bun.file` is read when the upload sends it, not before. Only a
 * regular file whose real path is inside the real directory is sent: a link,
 * FIFO or device is refused (a link in the tree would otherwise upload any file
 * of the host).
 */
export function dirBytes(dir: string): Bytes {
  let root: Promise<string> | undefined;
  return async (path) => {
    const target = containedPath(dir, path); // throws on a path that leaves `dir`
    const st = await lstat(target).catch((e: { code?: string }) => {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
      throw e;
    });
    if (!st) return null;
    if (!st.isFile()) throw new Error(`${path} is not a regular file (link, FIFO or device)`);
    root ??= realpath(dir);
    const base = await root;
    const real = await realpath(target);
    if (!real.startsWith(base.endsWith(sep) ? base : base + sep))
      throw new Error(`path outside the directory: ${path}`);
    return Bun.file(real);
  };
}

/** An S3 bucket through Bun's own client; one object is read at a time. */
export function s3Bytes(client: Bun.S3Client, prefix: string): Bytes {
  return async (path) => {
    if (path.split('/').includes('..')) throw new Error(`path outside the bucket prefix: ${path}`);
    const f = client.file(prefix + path);
    // An S3File as a form part sends an empty body (proved by the test), so the object is read
    // into one Blob, streamed in: no second copy of the bytes.
    return (await f.exists()) ? await new Response(f.stream()).blob() : null;
  };
}

/** `s3://bucket[/prefix]` -> its parts, or null for a directory. */
export function parseS3(spec: string): { bucket: string; prefix: string } | null {
  const m = /^s3:\/\/([^/]+)(?:\/(.*))?$/i.exec(spec);
  if (!m) return null;
  const p = m[2] ?? '';
  return { bucket: m[1], prefix: p && !p.endsWith('/') ? `${p}/` : p };
}

// ── HTTP ────────────────────────────────────────────────────────────────────

/** The write rate limit is 60 a minute: wait it out (`ms` between tries) instead of failing a file. */
export async function retry429<T extends { status: number }>(
  f: () => Promise<T>,
  ms = 5000,
  tries = 14,
): Promise<T> {
  let r = await f();
  for (let i = 0; i < tries && r.status === 429; i++) {
    await new Promise((ok) => setTimeout(ok, ms));
    r = await f();
  }
  return r;
}

export function makeUpload(url: string, key: string, tenant?: string, ms?: number): Upload {
  const auth = {
    Authorization: `Bearer ${key}`,
    ...(tenant ? { 'x-tenant-slug': tenant } : {}),
  };
  return async (blob, name, owner) => {
    if (goesInParts(blob, name)) {
      try {
        const json = await uploadInParts(
          (path, init) => fetch(url + path, { ...init, headers: { ...auth, ...init.headers } }),
          blob,
          { name, owner, retryMs: ms },
        );
        return { status: 201, json, text: '' } as Reply;
      } catch (e) {
        if (!(e instanceof Error && 'problem' in e)) throw e;
        const { status, problem } = e as ZveltioApiError;
        return { status, json: problem as never, text: JSON.stringify(problem) };
      }
    }
    return retry429(async () => {
      const form = new FormData();
      form.append('file', blob, name);
      if (owner) form.append('owner', owner);
      const res = await fetch(`${url}/api/storage/upload`, {
        method: 'POST',
        headers: auth,
        body: form,
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {}
      return { status: res.status, json, text };
    }, ms);
  };
}

// ── The run ─────────────────────────────────────────────────────────────────

export interface FilesReport {
  copied: number;
  skipped: number;
  refused: string[];
  notes: string[];
  failed: boolean;
}
interface Opts {
  /** The data API (key maps), in `tenant`. */
  call: Call;
  upload: Upload;
  src: FileSrc;
  bytes: Bytes;
  /** The source files table's name in the key map: `storage.objects`. */
  key: string;
  /** The source users table's name in the key map (`auth.users`); null when the source has none. */
  usersKey: string | null;
  batch: number;
  /** Where the files go (slug); the users key map is read there too. */
  tenant?: string;
  /** The engine's tenants, to refuse a file already copied into another. */
  tenants?: { id: string; slug: string }[];
  /** User ids that are members of a tenant (by tenant id); an owner who is not one is refused. */
  members?: (tenantId: string) => Promise<Set<string>>;
}

export async function runAdoptFiles(o: Opts): Promise<FilesReport> {
  const rep: FilesReport = { copied: 0, skipped: 0, refused: [], notes: [], failed: false };
  const stop = (m: string): FilesReport => {
    rep.notes.push(m);
    rep.failed = true;
    return rep;
  };
  const users = o.usersKey ? await loadKeyMap(o.call, o.usersKey) : new Map<string, string>();
  const keymap = await loadKeyMap(o.call, o.key);
  const others = new Map<string, Map<string, string>>();
  const elsewhere = async (key: string) => {
    for (const t of new Set((o.tenants ?? []).map((x) => x.slug))) {
      if (t === o.tenant) continue;
      const m = others.get(t) ?? (await loadKeyMap(o.call, o.key, t));
      others.set(t, m);
      if (m.has(key)) return t;
    }
    return null;
  };

  let memberSet: Set<string> | undefined;
  const isMember = async (userId: string) => {
    const id = o.tenant === undefined ? undefined : o.tenants?.find((t) => t.slug === o.tenant)?.id;
    if (!o.members || id === undefined) return true;
    memberSet ??= await o.members(id);
    return memberSet.has(userId);
  };

  let after: string | null = null;
  for (;;) {
    const rows = await o.src.page(after, o.batch);
    if (!rows.length) break;
    after = rows[rows.length - 1].key;
    for (const r of rows) {
      if (keymap.has(r.key)) {
        rep.skipped++;
        continue;
      }
      const was = await elsewhere(r.key);
      if (was !== null) {
        rep.refused.push(
          `${r.key}: already copied in tenant ${was}, now going to ${o.tenant ?? 'the default tenant'}`,
        );
        continue;
      }
      let owner: string | undefined;
      if (r.owner !== null) {
        owner = users.get(r.owner);
        if (!owner) {
          rep.refused.push(
            `${r.key}: owner ${r.owner} has no mapping in ${o.usersKey ?? 'the source users'}: run \`zveltio adopt users\` first (with the same --tenant)`,
          );
          continue;
        }
        if (!(await isMember(owner))) {
          rep.refused.push(
            `${r.key}: owner ${r.owner} is not a member of tenant ${o.tenant}: run \`zveltio adopt users --tenant ${o.tenant}\` first`,
          );
          continue;
        }
      }
      let blob: Blob | null;
      try {
        blob = await o.bytes(r.path);
      } catch (e) {
        rep.refused.push(`${r.key}: ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
      if (!blob) {
        rep.refused.push(`${r.key}: no bytes at ${r.path}`);
        continue;
      }
      let up: Reply;
      try {
        up = await o.upload(blob, r.name, owner);
      } catch (e) {
        rep.refused.push(
          `${r.key} (${r.name}): upload failed (${e instanceof Error ? e.name : 'error'}); outcome unknown, the file may be stored`,
        );
        continue;
      }
      if (up.status === 401 || up.status === 403 || up.status === 503)
        return stop(`upload refused for every file (${why(up)}); stopped at ${r.key}`);
      if (up.status === 201 && !up.json?.file?.id)
        return stop(`upload of ${r.key} answered 201 without a file id: protocol error, stopped`);
      const id = up.json?.file?.id;
      if (up.status !== 201 || !id) {
        rep.refused.push(`${r.key} (${r.name}): ${why(up)}`);
        continue;
      }
      // ponytail: a crash between the upload and this write leaves a stored file a re-run
      // uploads again. Upgrade: a per-run journal.
      let km: Reply | null = null;
      try {
        km = await o.call('POST', `/api/data/${KEY_MAP}/bulk`, {
          records: [{ collection: o.key, source_key: r.key, record_id: id }],
        });
      } catch {}
      if (km?.status !== 201) {
        // A 5xx or a dropped connection may come after the commit: the row, if there, keeps the file.
        const have = await loadKeyMap(o.call, o.key).catch(() => null);
        if (have?.get(r.key) === id) {
          keymap.set(r.key, id);
          rep.copied++;
          continue;
        }
        const why1 = km ? why(km) : 'no answer';
        if (have === null)
          return stop(
            `key map write for ${r.key} failed (${why1}) and could not be checked: file ${id} may or may not be mapped; check ${o.key} and storage before a re-run`,
          );
        const del = await o
          .call('DELETE', `/api/storage/${encodeURIComponent(id)}`)
          .catch(() => null);
        return stop(
          `key map write failed for ${r.key} (${why1}); ${
            del?.status === 200
              ? 'the file was removed again'
              : `the file could NOT be removed (${del ? why(del) : 'no answer'}): engine file ${id} is orphaned, delete it from storage`
          }`,
        );
      }
      keymap.set(r.key, id);
      rep.copied++;
    }
    if (rows.length < o.batch) break;
  }
  if (rep.refused.length) rep.failed = true;
  return rep;
}

export async function adoptFilesCommand(opts: {
  source?: string;
  schema?: string;
  files?: string;
  url?: string;
  tenant?: string;
}) {
  const fail = (m: string): never => {
    console.error(m);
    process.exit(1);
  };
  const source = opts.source || process.env.ZVELTIO_ADOPT_SOURCE || '';
  if (!source) fail('adopt files needs --source <postgres://…>, or ZVELTIO_ADOPT_SOURCE');
  if (!/^postgres(ql)?:\/\//i.test(source))
    fail(
      'adopt files reads PostgreSQL sources only (Supabase storage.objects, Directus directus_files); SQLite has no standard files table.',
    );
  if (!opts.files) fail('adopt files needs --files <directory | s3://bucket[/prefix]>');
  const s3 = parseS3(opts.files as string);
  if (!s3 && !(existsSync(opts.files as string) && statSync(opts.files as string).isDirectory()))
    fail(`${opts.files} is not a directory`);

  const url = opts.url || process.env.ZVELTIO_URL || 'http://localhost:3000';
  const key = process.env.ZVELTIO_API_KEY || '';
  const call = makeCall(url, key, opts.tenant);
  const retrying: Call = (...a) => retry429(() => call(...a));
  const probe = await call('GET', `/api/data/${KEY_MAP}?limit=1`);
  if (probe.status === 404)
    fail(`The ${KEY_MAP} collection does not exist: install developer/byod 2.1.0 or later.`);
  if (probe.status !== 200) fail(`Cannot read ${KEY_MAP}: ${why(probe)}`);
  const finish = await openRun(call, 'files', `postgres:${opts.schema || 'public'}`, fail);

  // Instance administrator, by session: the tenants a file may already have gone to.
  let tenants: { id: string; slug: string }[];
  try {
    const res = await engineFetch({ url }, '/api/tenants');
    if (!res.ok)
      return fail(
        `Cannot list the tenants (${res.status}): this needs an instance administrator session (zveltio login).`,
      );
    tenants = ((await res.json()) as { tenants: { id: string; slug: string }[] }).tenants;
  } catch (e) {
    return fail(`Cannot list the tenants: ${e instanceof Error ? e.message : String(e)}`);
  }
  const tenant = opts.tenant ? tenantSlug(tenants, opts.tenant) : undefined;
  if (tenant === null) return fail(`${opts.tenant} is not a tenant (id or slug)`);

  let rep: FilesReport;
  try {
    const intro = await readPostgres(source, opts.schema || 'public').catch((e) =>
      fail(`adopt files failed: ${safeSourceError('cannot read the source catalog', e)}`),
    );
    const files = intro.files;
    if (!files)
      return fail(
        'No Supabase storage.objects or Directus directus_files table found in the source.',
      );
    if (files.count === null) return fail(`${files.key} exists but this login cannot read it.`);
    const root = new Bun.SQL(source);
    try {
      rep = await runAdoptFiles({
        call: retrying,
        upload: makeUpload(url, key, opts.tenant),
        src: pgFileSource(root, files),
        // Credentials and endpoint: the S3_* / AWS_* environment, which Bun reads.
        bytes: s3
          ? s3Bytes(new Bun.S3Client({ bucket: s3.bucket }), s3.prefix)
          : dirBytes(opts.files as string),
        key: files.key,
        usersKey: intro.users?.key ?? null,
        batch: 100,
        tenant,
        tenants,
        members: async (tenantId) => {
          const res = await engineFetch(
            { url },
            `/api/tenants/${encodeURIComponent(tenantId)}/members`,
          );
          if (!res.ok)
            throw new Error(`cannot list the members of tenant ${tenantId} (${res.status})`);
          const j = (await res.json()) as { members: { user_id: string }[] };
          return new Set(j.members.map((m) => m.user_id));
        },
      });
    } finally {
      await root.close().catch(() => {});
    }
  } catch (e) {
    // Source errors are already reduced to their code (`pgFileSource`); the rest are engine-side.
    const m = e instanceof Error ? e.message : String(e);
    await finish(null, m);
    return fail(`adopt files failed: ${m}`);
  }
  await finish([rep]);
  console.log(
    `files: copied ${rep.copied}, skipped (already mapped) ${rep.skipped}, refused ${rep.refused.length}`,
  );
  for (const n of rep.notes) console.log(`  ${n}`);
  for (const x of rep.refused.slice(0, 50)) console.log(`  refused ${x}`);
  if (rep.refused.length > 50) console.log(`  ... ${rep.refused.length - 50} more`);
  if (rep.failed) process.exit(1);
}
