import { existsSync, statSync } from 'fs';
import { lstat, realpath } from 'fs/promises';
import { sep } from 'path';
import { containedPath, type FilesTable, readPostgres } from './adopt.js';
import {
  type Call,
  KEY_MAP,
  type KeyMap,
  loadKeyMap,
  UNFINISHED,
  type Unfinished,
  makeCall,
  retry429,
  openRun,
  type Reply,
  type StoredFile,
  tenantSlug,
  why,
} from './adopt-data.js';
import type { ZveltioApiError } from '@zveltio/sdk';
import { type UploadBytes, uploadInParts } from '@zveltio/sdk/upload';
import { engineFetch, engineUrlOf } from '../lib/engine-session.js';

/**
 * `zveltio adopt files` (ADR 0054 slice 3b3): copy the files of a Supabase
 * `storage.objects` or a Directus `directus_files` into the engine through
 * `/api/storage/uploads`, each in its folder, public when its bucket was, and
 * recorded as the engine user the source owner maps to (`owner`, an instance
 * administrator's key with `rls_bypass`). The bytes come from a directory or an
 * S3 bucket, a part at a time. The key map (`byod_key_map`, collection = the
 * source files table) holds source id -> engine file id in the tenant the file
 * went to, so a re-run uploads nothing twice and `adopt data` writes a `file`
 * field from it. The source is read only.
 *
 * The engine names an upload before it has a byte of it, and the file keeps that
 * id. The id goes into the key map at once, marked `UNFINISHED`, and the mark is
 * taken off when the file is whole. Wherever a run stops, the next one asks the
 * engine about the marked ones: it finishes them, or finds them whole.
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
  /** The folders it is in, the outermost first. */
  folder: string[];
  /** Anyone with its address could read it. */
  public: boolean;
}
export interface FileSrc {
  /** Files with a key after `after`, ordered by key text. */
  page(after: string | null, limit: number): Promise<SrcFile[]>;
}
/** The file's bytes, read as they are sent: null when it is not there; throws when its path is refused. */
export type Bytes = (path: string) => Promise<UploadBytes | null>;
export interface UploadAs {
  name: string;
  owner?: string;
  folderId?: string;
  isPublic?: boolean;
  /** The upload an earlier run opened for this file. */
  resume?: string;
  /** When that run was about to open it. */
  since?: string;
  /** Keeps the id of an upload just opened; the upload is given up when it throws. */
  onOpened: (id: string) => Promise<void>;
}
export type Upload = (file: UploadBytes, as: UploadAs) => Promise<Reply>;

const q = (id: string) => `"${id.replace(/"/g, '""')}"`;

/** A PostgreSQL error can carry the host or the DSN: say what failed, with its code or class only. */
export const safeSourceError = (phase: string, e: unknown) =>
  `${phase}: ${(e as { code?: string })?.code ?? (e instanceof Error ? e.name : 'error')}`;

/** The path of every Directus folder, by its id. */
async function directusFolders(sql: Bun.SQL, schema: string): Promise<Map<string, string[]>> {
  const rows = (await sql.begin('read only', (tx) =>
    tx.unsafe(
      `SELECT "id"::text AS id, "name"::text AS name, "parent"::text AS parent
         FROM ${q(schema)}."directus_folders"`,
    ),
  )) as { id: string; name: string; parent: string | null }[];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const paths = new Map<string, string[]>();
  for (const r of rows) {
    const path: string[] = [];
    const seen = new Set<string>();
    for (let at = byId.get(r.id); at && !seen.has(at.id); at = byId.get(at.parent ?? '')) {
      seen.add(at.id);
      path.unshift(at.name);
    }
    paths.set(r.id, path);
  }
  return paths;
}

/** One short read-only transaction per page: the connection is not held open across the uploads. */
export function pgFileSource(sql: Bun.SQL, f: FilesTable): FileSrc {
  let folders: Map<string, string[]> | undefined;
  return {
    async page(after, limit) {
      const where = after === null ? '' : `WHERE ${q(f.idCol)}::text > $1`;
      let rows: {
        k: string;
        path: string | null;
        name: string | null;
        owner: string | null;
        folder: string | null;
        public: boolean;
      }[];
      try {
        if (f.folders === 'directus_folders') folders ??= await directusFolders(sql, f.schema);
        rows = (await sql.begin('read only', (tx) =>
          tx.unsafe(
            `SELECT ${q(f.idCol)}::text AS k, ${f.pathExpr} AS path, ${f.nameExpr} AS name, ${f.ownerExpr ?? 'NULL'} AS owner,
                    ${folders ? '"folder"::text' : 'NULL'} AS folder, ${f.publicExpr ?? 'false'} AS public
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
        folder:
          f.folders === 'path'
            ? (r.path ?? '').split('/').slice(0, -1)
            : (folders?.get(r.folder ?? '') ?? []),
        public: r.public,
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

/** An S3 bucket through Bun's own client: an object is read a range at a time, as it is sent. */
export function s3Bytes(client: Bun.S3Client, prefix: string): Bytes {
  return async (path) => {
    if (path.split('/').includes('..')) throw new Error(`path outside the bucket prefix: ${path}`);
    const f = client.file(prefix + path);
    if (!(await f.exists())) return null;
    const { size, type } = await f.stat();
    return { size, type, slice: (from, to) => f.slice(from, to) };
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

export function makeUpload(url: string, key: string, tenant?: string, ms?: number): Upload {
  const auth = {
    Authorization: `Bearer ${key}`,
    ...(tenant ? { 'x-tenant-slug': tenant } : {}),
  };
  return async (file, as) => {
    // An upload in parts has at least one byte.
    if (file.size === 0) return emptyFile(url, auth, file.type, as, ms);
    try {
      const json = await uploadInParts(
        async (path, init) =>
          fetch(url + path, {
            ...init,
            // A range of an S3 object is a stream of no known length: read before it is sent.
            body: init.body && (await init.body.arrayBuffer()),
            headers: { ...auth, ...init.headers },
          }),
        file,
        { ...as, retryMs: ms },
      );
      return { status: 201, json, text: '' } as Reply;
    } catch (e) {
      if (!(e instanceof Error && 'problem' in e)) throw e;
      const { status, problem } = e as ZveltioApiError;
      return { status, json: problem as never, text: JSON.stringify(problem) };
    }
  };
}

/**
 * An empty file goes in one request, so its id is known only from the answer. The
 * key map has a row for it before that, and a run that finds the row looks in the
 * folder for the file of a request whose answer was lost.
 */
async function emptyFile(
  url: string,
  headers: Record<string, string>,
  type: string,
  as: UploadAs,
  ms?: number,
): Promise<Reply> {
  const send = (path: string, init: RequestInit = {}) =>
    retry429(async () => {
      const res = await fetch(url + path, { ...init, headers });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {}
      const retryAfter = Number(res.headers.get('retry-after')) || undefined;
      return { status: res.status, json, text, ...(retryAfter ? { retryAfter } : {}) };
    }, ms);

  let r: Reply | undefined;
  if (as.resume) {
    const folder = as.folderId ? `&folder_id=${as.folderId}` : '';
    const there = await send(`/api/storage?limit=200${folder}`);
    const file = there.json?.files?.find(
      (f: StoredFile) =>
        f.original_name === as.name &&
        Number(f.size) === 0 &&
        Date.parse(f.created_at ?? '') >= Date.parse(as.since ?? '') &&
        (!as.owner || f.created_by === as.owner),
    );
    if (file) r = { status: 201, json: { file }, text: '' };
  } else await as.onOpened(crypto.randomUUID());
  if (!r) {
    const form = new FormData();
    form.append('file', new Blob([], { type }), as.name);
    if (as.owner) form.append('owner', as.owner);
    if (as.folderId) form.append('folder_id', as.folderId);
    if (as.isPublic) form.append('public', 'true');
    r = await send('/api/storage/upload', { method: 'POST', body: form });
  }
  if (r.status === 201 && r.json?.file?.id) await as.onOpened(r.json.file.id);
  return r;
}

/** The engine folder at a path, made when it is not there. Folders of the same name are one. */
function folderFinder(call: Call): (path: string[]) => Promise<string | undefined> {
  let known: Map<string, string> | undefined;
  const at = (parent: string | null, name: string) => `${parent ?? ''}/${name}`;
  return async (path) => {
    // A folder's name has to be one: `a//b` of an object's name is `a/b`.
    const names = path.map((n) => n.trim()).filter((n) => n !== '');
    if (!names.length) return undefined;
    if (!known) {
      const r = await call('GET', '/api/storage/folders');
      if (r.status !== 200) throw new Error(`cannot list the folders: ${why(r)}`);
      known = new Map(r.json?.folders?.map((f) => [at(f.parent_id, f.name), f.id]));
    }
    let parent: string | null = null;
    for (const name of names) {
      let id = known.get(at(parent, name));
      if (!id) {
        const body = { name, parent_id: parent };
        const r: Reply = await call('POST', '/api/storage/folders', body);
        id = r.json?.folder?.id;
        if (r.status !== 201 || !id)
          throw new Error(`cannot make the folder ${names.join('/')}: ${why(r)}`);
        known.set(at(parent, name), id);
      }
      parent = id;
    }
    return parent ?? undefined;
  };
}

// ── The run ─────────────────────────────────────────────────────────────────

export interface FilesReport {
  copied: number;
  /** Of them, those anyone with the address can read, as in the source. */
  public: number;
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
  /** Who sees a file that is not public: its owner alone (`personal`), or the whole tenant. */
  visibility?: 'personal' | 'tenant';
  /** The engine's tenants, to refuse a file already copied into another. */
  tenants?: { id: string; slug: string }[];
  /** User ids that are members of a tenant (by tenant id); an owner who is not one is refused. */
  members?: (tenantId: string) => Promise<Set<string>>;
}

/** What ends the run: it holds for every file after this one too. */
class Stop extends Error {}

export async function runAdoptFiles(o: Opts): Promise<FilesReport> {
  const rep: FilesReport = {
    copied: 0,
    public: 0,
    skipped: 0,
    refused: [],
    notes: [],
    failed: false,
  };
  const stop = (m: string) => {
    rep.notes.push(m);
    rep.failed = true;
  };
  const users = o.usersKey ? await loadKeyMap(o.call, o.usersKey) : new Map<string, string>();
  const unfinished = new Map<string, Unfinished>();
  const keymap = await loadKeyMap(o.call, o.key, undefined, unfinished);
  const folderAt = folderFinder(o.call);
  const others = new Map<string, KeyMap>();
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

  /** Keeps an upload's id in the key map, before its bytes. */
  const keep = async (key: string, upload: string) => {
    const had = unfinished.get(key);
    const r = await (had
      ? o.call('PATCH', `/api/data/${KEY_MAP}/${had.row}`, { record_id: upload })
      : o.call('POST', `/api/data/${KEY_MAP}/bulk`, {
          records: [
            { collection: o.key, source_key: key, record_id: upload, row_hash: UNFINISHED },
          ],
        })
    ).catch(() => null);
    const row = had?.row ?? r?.json?.records?.[0]?.id;
    if (!r || r.status >= 300 || !row)
      throw new Stop(`key map write for ${key} failed (${r ? why(r) : 'no answer'}); run it again`);
    unfinished.set(key, { ...had, row, upload });
  };
  /** The files of a page that are whole: their marks are taken off together. */
  let done: string[] = [];
  const settle = async () => {
    if (!done.length) return;
    const records = done.map((k) => ({ id: unfinished.get(k)!.row, row_hash: null }));
    const r = await o.call('PATCH', `/api/data/${KEY_MAP}/bulk`, { records }).catch(() => null);
    if (r?.status !== 200)
      throw new Stop(
        `the files are stored, and the key map could not say so (${r ? why(r) : 'no answer'}); run it again`,
      );
    for (const k of done) {
      keymap.set(k, unfinished.get(k)!.upload);
      unfinished.delete(k);
    }
    done = [];
  };

  try {
    await everyFile();
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    stop(e.message);
  }
  await settle().catch((e: Error) => stop(e.message));
  if (rep.refused.length) rep.failed = true;
  return rep;

  async function everyFile() {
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
        let file: UploadBytes | null;
        let folderId: string | undefined;
        try {
          file = await o.bytes(r.path);
          if (file) folderId = await folderAt(r.folder);
        } catch (e) {
          rep.refused.push(`${r.key}: ${e instanceof Error ? e.message : String(e)}`);
          continue;
        }
        if (!file) {
          rep.refused.push(`${r.key}: no bytes at ${r.path}`);
          continue;
        }
        let up: Reply;
        try {
          up = await o.upload(file, {
            name: r.name,
            owner,
            folderId,
            isPublic: r.public,
            resume: unfinished.get(r.key)?.upload,
            since: unfinished.get(r.key)?.since,
            onOpened: (id) => keep(r.key, id),
          });
        } catch (e) {
          if (e instanceof Stop) throw e;
          rep.refused.push(
            `${r.key} (${r.name}): upload failed (${e instanceof Error ? e.name : 'error'}); run it again`,
          );
          continue;
        }
        if (up.status === 401 || up.status === 403 || up.status === 503)
          throw new Stop(`upload refused for every file (${why(up)}); stopped at ${r.key}`);
        const id = up.json?.file?.id;
        if (up.status !== 201 || !id) {
          rep.refused.push(`${r.key} (${r.name}): ${why(up)}`);
          continue;
        }
        if (o.visibility === 'tenant') {
          const path = `/api/storage/${encodeURIComponent(id)}`;
          const seen = await o.call('PATCH', path, { visibility: 'tenant' }).catch(() => null);
          if (seen?.status !== 200) {
            rep.refused.push(
              `${r.key} (${r.name}): stored, and not shown to the tenant (${seen ? why(seen) : 'no answer'}); run it again`,
            );
            continue;
          }
        }
        done.push(r.key);
        rep.copied++;
        if (r.public) rep.public++;
      }
      await settle();
      if (rows.length < o.batch) break;
    }
  }
}

export async function adoptFilesCommand(opts: {
  source?: string;
  schema?: string;
  files?: string;
  url?: string;
  tenant?: string;
  visibility?: string;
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

  const visibility = opts.visibility ?? 'personal';
  if (visibility !== 'personal' && visibility !== 'tenant')
    return fail(
      '--visibility is personal (a file is seen by its owner) or tenant (by everyone in it)',
    );

  const url = engineUrlOf(opts.url);
  const key = process.env.ZVELTIO_API_KEY || '';
  const call = makeCall(url, key, opts.tenant);
  const probe = await call('GET', `/api/data/${KEY_MAP}?limit=1&row_hash[is_null]=true`);
  if (probe.status === 404)
    fail(`The ${KEY_MAP} collection does not exist: install developer/byod 2.2.0 or later.`);
  if (probe.status !== 200)
    fail(
      `Cannot read ${KEY_MAP} (${why(probe)}): adopt files needs developer/byod 2.2.0 or later (the row_hash field).`,
    );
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
        call,
        upload: makeUpload(url, key, opts.tenant),
        src: pgFileSource(root, files),
        // Credentials and endpoint: the S3_* / AWS_* environment, which Bun reads.
        bytes: s3
          ? s3Bytes(new Bun.S3Client({ bucket: s3.bucket }), s3.prefix)
          : dirBytes(opts.files as string),
        key: files.key,
        usersKey: intro.users?.key ?? null,
        batch: 100,
        visibility,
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
    `files: copied ${rep.copied} (public ${rep.public}), skipped (already mapped) ${rep.skipped}, refused ${rep.refused.length}`,
  );
  if (visibility === 'personal' && rep.copied > rep.public)
    console.log(
      '  A file that is not public is seen by its owner and the administrators; --visibility tenant shows each to everyone in its tenant.',
    );
  for (const n of rep.notes) console.log(`  ${n}`);
  for (const x of rep.refused.slice(0, 50)) console.log(`  refused ${x}`);
  if (rep.refused.length > 50) console.log(`  ... ${rep.refused.length - 50} more`);
  if (rep.failed) process.exit(1);
}
