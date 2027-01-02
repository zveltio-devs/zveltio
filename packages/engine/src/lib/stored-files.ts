/**
 * Stored files: the one path that writes, reads and deletes them.
 *
 * `/api/storage` (routes/storage.ts) and a job's `host.files` (ADR 0032,
 * lib/extensions/file-grants.ts) both come through here, so a file reaches the store
 * by one set of checks — size, quota, folder, SVG sanitising, content sniffing
 * — is read and deleted by one visibility rule (`media-visibility.ts`), and goes
 * back to a browser by one rule, `servedAs` (ADR 0033): any type is stored,
 * only the inline types are displayed, everything else is a download. A second door with its own copy of these checks is
 * how the quota once had a hole (`storage-quota.ts`).
 *
 * Who acts is a `FileActor` (`fileActorOf`): the request's user, or the user
 * who handed a job its files. Nothing here reads a request.
 */

import { sql } from 'kysely';
import type { Database } from '../db/index.js';
import {
  apiKeyRowId,
  checkAccess,
  DDLManager,
  isApiKeyPrincipal,
  ownedFileFields,
  type RequestUser,
  rowAuthorId,
} from './data/index.js';
import { type FileVisibility, mayDeleteFile, mayReadFile } from './media-visibility.js';
import { getStorage, isPublicKey } from './storage/index.js';
import { tuning } from './tuning.js';
import { checkStorageQuota } from './storage-quota.js';
import {
  DEFAULT_TENANT_ID,
  insertUnitOf,
  inWriteUnit,
  isTenantAdmin,
  membershipStanding,
  requireInstanceAdmin,
  runWithDomain,
  tenantAdmits,
} from './tenancy/index.js';

// Extract image width/height from raw bytes — avoids pulling in `image-size`
// or similar. Supports PNG (IHDR chunk), JPEG (SOF markers), GIF89a/GIF87a,
// and WebP (VP8/VP8L/VP8X).
function extractImageDimensions(
  buffer: Buffer,
  mimeType: string,
): { width?: number; height?: number } {
  try {
    if (mimeType === 'image/png') {
      // PNG: IHDR chunk at bytes 8-28; width at 16-19 (BE), height at 20-23 (BE).
      if (buffer.length >= 24) {
        return {
          width: buffer.readUInt32BE(16),
          height: buffer.readUInt32BE(20),
        };
      }
    } else if (mimeType === 'image/jpeg' || mimeType === 'image/jpg') {
      // JPEG: scan for SOF0-SOF3 markers (0xFF 0xC0..0xC3), skipping other segments.
      let i = 2;
      while (i < buffer.length - 8) {
        if (buffer[i] !== 0xff) break;
        const marker = buffer[i + 1];
        if (marker >= 0xc0 && marker <= 0xc3) {
          return {
            height: buffer.readUInt16BE(i + 5),
            width: buffer.readUInt16BE(i + 7),
          };
        }
        const segLen = buffer.readUInt16BE(i + 2);
        if (segLen < 2) break; // malformed
        i += 2 + segLen;
      }
    } else if (mimeType === 'image/gif') {
      // GIF: logical screen descriptor at bytes 6-9 (LE).
      if (buffer.length >= 10) {
        return {
          width: buffer.readUInt16LE(6),
          height: buffer.readUInt16LE(8),
        };
      }
    } else if (mimeType === 'image/webp') {
      // WebP: RIFF header, then WEBP FourCC, then VP8/VP8L/VP8X chunk.
      if (
        buffer.length >= 30 &&
        buffer.toString('ascii', 0, 4) === 'RIFF' &&
        buffer.toString('ascii', 8, 12) === 'WEBP'
      ) {
        const chunkType = buffer.toString('ascii', 12, 16);
        if (chunkType === 'VP8 ' && buffer.length >= 30) {
          // Lossy VP8: 14-bit width/height at bytes 26-29 (LE), as they are; only
          // the other two kinds store them minus 1.
          return {
            width: buffer.readUInt16LE(26) & 0x3fff,
            height: buffer.readUInt16LE(28) & 0x3fff,
          };
        } else if (chunkType === 'VP8L' && buffer.length >= 26 && buffer[20] === 0x2f) {
          // Lossless VP8L: packed 28-bit fields (14 bits each) starting at byte 21.
          const bits = buffer.readUInt32LE(21);
          return {
            width: (bits & 0x3fff) + 1,
            height: ((bits >> 14) & 0x3fff) + 1,
          };
        } else if (chunkType === 'VP8X' && buffer.length >= 30) {
          // Extended VP8X: 24-bit LE width-1 at bytes 24-26, height-1 at 27-29.
          const w = buffer.readUIntLE(24, 3) + 1;
          const h = buffer.readUIntLE(27, 3) + 1;
          return { width: w, height: h };
        }
      }
    }
  } catch {
    /* parsing error — skip, leave dimensions undefined */
  }
  return {};
}

/**
 * Strip script/event-handler nodes out of an SVG string.
 *
 * An SVG with `<script>` or `<foreignObject>` content executes when the
 * browser renders it inline. Even an `<img src="...svg">` can run scripts
 * if the SVG is served from the same origin. We delete the dangerous
 * subtrees and scrub every `on*` attribute before storage.
 *
 * We deliberately use a regex sweep rather than parsing the SVG: bringing
 * in a DOM parser on every upload is heavy, and the cases we need to kill
 * are stable. False positives (e.g. an SVG with a `<title>` that happens
 * to contain the literal word "script") are not destructive — the worst
 * case is a stripped attribute, not a corrupted file.
 */
/**
 * Schemes an SVG link may carry. Anything else — including anything this
 * function cannot confidently read — becomes `#`.
 */
function isSafeSvgUrl(raw: string): boolean {
  // Decode what a browser decodes before it resolves the scheme: HTML entities
  // (numeric and the few named ones that matter) and control characters, which
  // are ignored inside a scheme.
  const decoded = raw
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);?/g, (_m, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&colon;/gi, ':')
    .replace(/&NewLine;/gi, '\n')
    .replace(/&Tab;/gi, '\t')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
    .replace(/[\u0000-\u0020\u00a0\ufeff]/g, '')
    .toLowerCase();
  if (decoded === '') return true;
  // Relative, fragment and root-relative references carry no scheme at all.
  if (/^[#/.?]/.test(decoded)) return true;
  const scheme = /^([a-z][a-z0-9+.-]*):/.exec(decoded);
  if (!scheme) return true; // a bare path such as `logo.png`
  return scheme[1] === 'http' || scheme[1] === 'https' || scheme[1] === 'mailto';
}

/** Exported for the regression suite — the sweep is the whole defence for SVG. */
export function sanitizeSvgString(svg: string): string {
  let s = svg;
  // Strip <script>...</script>
  s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  // Strip <script .../> self-closing
  s = s.replace(/<script\b[^>]*\/>/gi, '');
  // Strip <foreignObject> — can embed arbitrary HTML, including <iframe>
  s = s.replace(/<foreignObject\b[^>]*>[\s\S]*?<\/foreignObject>/gi, '');
  // Strip all on* event handler attributes (onload, onclick, …)
  s = s.replace(/\s+on[a-zA-Z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/g, '');
  // Every href is checked against an ALLOWLIST of schemes rather than a list of
  // bad ones. The denylist here matched the literal strings `javascript:`,
  // `data:` and `vbscript:`, and an SVG carrying
  // `xlink:href="java&#10;script:alert(1)"` went through untouched — the browser
  // decodes the entity, the regex does not. Measured, with the three payloads
  // below surviving byte for byte. A denylist over an open namespace is the
  // shape this codebase has been bitten by repeatedly; this is the same fix.
  s = s.replace(
    /(\bhref|\bxlink:href)\s*=\s*("|')([^"']*)\2/gi,
    (whole, attr: string, quote: string, value: string) =>
      isSafeSvgUrl(value) ? whole : `${attr}=${quote}#${quote}`,
  );
  // SMIL can set an attribute the sanitiser just cleaned: `<set
  // attributeName="xlink:href" to="javascript:…">` and the `<animate>` form of
  // it both re-point a link at script AFTER load, so neither is reachable by
  // looking at href attributes. Only the animations that target a URL attribute
  // are removed; an ordinary animated SVG keeps working.
  s = s.replace(
    /<(set|animate|animateTransform|animateMotion)\b[^>]*\battributeName\s*=\s*("|')\s*(?:xlink:)?href\s*\2[^>]*>(?:[\s\S]*?<\/\1\s*>)?/gi,
    '',
  );
  // Strip <use href="data:..."> — Chrome and Firefox both allow script:
  // execution through external SVG references.
  s = s.replace(
    /<use\b[^>]*\b(?:href|xlink:href)\s*=\s*(?:"|')\s*(?:javascript|data|vbscript):/gi,
    '<use ',
  );
  return s;
}

const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/plain',
  csv: 'text/csv',
  json: 'application/json',
  xml: 'application/xml',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  avi: 'video/x-msvideo',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  zip: 'application/zip',
  tar: 'application/x-tar',
  gz: 'application/gzip',
  '7z': 'application/x-7z-compressed',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ppt: 'application/vnd.ms-powerpoint',
};

/** Extensions whose bytes carry a signature `detectMimeFromMagic` reads: bytes without it are not that type. */
const SIGNED_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'gif',
  'webp',
  'pdf',
  'zip',
  'xlsx',
  'docx',
  'pptx',
]);

/**
 * Detect a file's real MIME from its magic bytes, ignoring the
 * client-supplied `file.type`. A user can rename `evil.html` to `safe.png`
 * and trick the browser into rendering it as HTML if we trust the header;
 * checking the actual bytes catches that. Falls back to the extension's type
 * when the format has no signature we read (e.g. plain text formats); an
 * extension that has one but whose bytes lack it gets null.
 */
function detectMimeFromMagic(buf: Buffer, ext: string): string | null {
  if (buf.length >= 4) {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)
      return 'image/png';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38)
      return 'image/gif';
    if (buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46)
      return 'application/pdf';
    if (buf[0] === 0x50 && buf[1] === 0x4b) return MIME_BY_EXT[ext] ?? 'application/zip';
    // RIFF is WebP, WAV or AVI: only the WEBP FourCC says image.
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP')
      return 'image/webp';
  }
  return SIGNED_EXTENSIONS.has(ext) ? null : (MIME_BY_EXT[ext] ?? null);
}

/**
 * The extensions a browser may display (inline). Any other file is stored but
 * only ever served as a download (`servedAs`, ADR 0033).
 */
const INLINE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'gif',
  'webp',
  'avif',
  'svg',
  'pdf',
  'txt',
  'md',
  'csv',
  'xlsx',
  'xls',
  'docx',
  'doc',
  'pptx',
  'ppt',
  'mp4',
  'webm',
  'mov',
  'avi',
  'mp3',
  'wav',
  'ogg',
  'flac',
  'zip',
  'tar',
  'gz',
  '7z',
  'json',
  // Not 'xml': an XML document with an XHTML or SVG root runs script, and S3
  // cannot send the CSP that would stop it (owner, 2026-11-10). A download.
]);
/** The types those extensions are recorded as: a file is inline only under one of them. */
const INLINE_TYPES = new Set([...INLINE_EXTENSIONS].map((e) => MIME_BY_EXT[e]));

/** A name's extension, lowercased; '' for none (or an implausibly long one). */
const extensionOf = (name: string): string => {
  const dot = name.lastIndexOf('.');
  const ext =
    dot < 0
      ? ''
      : name
          .slice(dot + 1)
          .toLowerCase()
          .replace(/[^a-z0-9]/g, '');
  return ext.length <= 16 ? ext : '';
};

/** How a stored file goes to a browser. */
export interface ServedAs {
  inline: boolean;
  contentType: string;
  /** `attachment; filename…` for a download, absent inline. */
  disposition?: string;
  /** Every header the response carries for it, Content-Type included. */
  headers: Record<string, string>;
}

/** `attachment` with the name in RFC 6266 form: an ASCII fallback, then RFC 8187 UTF-8. */
const attachment = (name: string): string => {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_') || 'download';
  const utf8 = encodeURIComponent(name).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
};

/**
 * How a file named `name`, recorded as `mimetype`, is served (ADR 0033). Every
 * path that serves stored bytes or a URL to them asks this. Inline only when
 * its extension is one a browser may display AND its recorded type is that
 * kind (the recorded type comes from the bytes, `storeFile`): a `.png` whose
 * bytes are HTML is recorded as neither and goes as a download. Anything else
 * is `application/octet-stream`, `attachment`, `nosniff` and a CSP `sandbox`,
 * so no stored byte ever runs as a document on the engine's origin.
 */
export function servedAs(name: string, mimetype: string | null | undefined): ServedAs {
  const type = (mimetype ?? '').split(';')[0]!.trim().toLowerCase();
  if (INLINE_EXTENSIONS.has(extensionOf(name)) && INLINE_TYPES.has(type)) {
    const headers: Record<string, string> = {
      'Content-Type': type,
      'X-Content-Type-Options': 'nosniff',
    };
    // An SVG opened directly is a document on this origin, and
    // can carry a script. Not every type: `sandbox`
    // would break the browser's PDF viewer.
    if (type.endsWith('xml')) {
      headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
    }
    return { inline: true, contentType: type, headers };
  }
  const disposition = attachment(name);
  return {
    inline: false,
    contentType: 'application/octet-stream',
    disposition,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': disposition,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': 'sandbox',
    },
  };
}

/** A client's content type, when it is one (`type/subtype`); recorded only for an unknown extension. */
const MIME_SHAPE = /^[a-z0-9][\w.+-]*\/[\w.+-]+$/i;

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Who acts on stored files. */
export interface FileActor {
  /** The tenant the request or job acts in. */
  tenantId: string;
  /** Compared with the uploader (`media-visibility`): a user id, or a member key's `apikey:<uuid>`. */
  principalId: string;
  /** The `"user"` row a new file is recorded as (`created_by`), and whose quota it counts against. */
  author: string | null;
  /** A member key's own row (`created_by_api_key`), so it finds its private uploads again. */
  apiKeyRow: string | null;
  /** Reads and deletes every file of the tenant: a tenant admin. */
  seesAll: boolean;
}

/**
 * `user` as `/api/storage` takes them in `tenantId`: files are recorded, and
 * counted against a quota, as a key's issuer; a key finds its own private
 * uploads through its row. A key is never a tenant admin itself; its exemption
 * is `rls_bypass`, the data path's rule, and only while its issuer is one. A
 * failed lookup sees no more than its own.
 */
export async function fileActorOf(
  user: Pick<RequestUser, 'id' | 'rlsBypass' | 'authorUserId'>,
  tenantId: string,
): Promise<FileActor> {
  const key = isApiKeyPrincipal(user);
  // The session's own question, asked of the issuer in this tenant.
  const admin = key ? (user.rlsBypass === true && user.authorUserId) || null : user.id;
  return {
    tenantId,
    principalId: user.id,
    author: rowAuthorId(user),
    apiKeyRow: key ? apiKeyRowId(user.id) : null,
    seesAll: admin ? await isTenantAdmin(admin).catch(() => false) : false,
  };
}

/**
 * ADR 0075 decision 9: the unit a request in `requestUnit` names for a file
 * (`tenant_id` of `/api/storage`, `tenantId` of an extension's `host.files.put`),
 * as an insert names its row's (`insertUnitOf`, answered from the request's write
 * set: no query). null for none, empty or the own unit: the request as always.
 * Another unit of the person's write set: that unit. false for any other unit,
 * whoever asks: refused (`unit_not_writable`) before anything is stored.
 * `collection` (`uploadCollection`) also opens the owner unit of a live
 * `read_write` share of it (ADR 0080 decision 7), for a file its rows will own.
 */
export const fileUnitOf = (
  requestUnit: string,
  named: unknown,
  collection: string | null = null,
): string | null | false => insertUnitOf(requestUnit, named === '' ? null : named, collection);

/**
 * The collection a request names beside `tenant_id`, when a file may be stored
 * for its rows: one with a field that owns its file, and that the caller creates
 * or changes records in. Else null, which opens no more than no collection does:
 * the answer is the one for a unit that is not theirs to write.
 */
export async function uploadCollection(
  db: Database,
  user: Parameters<typeof checkAccess>[1],
  named: string | null | undefined,
): Promise<string | null> {
  if (!named) return null;
  const def = await DDLManager.getCollection(db, named).catch(() => null);
  if (!def || ownedFileFields(def).length === 0) return null;
  for (const action of ['update', 'create']) {
    if (await checkAccess(db, user, def.name, action)) return def.name;
  }
  return null;
}

/**
 * `actor` acting in `unit` (`fileUnitOf`): in another unit of the write set, as
 * no tenant admin of it (`seesAll` is the own unit's answer).
 */
export const actorInUnit = (actor: FileActor, unit: string | null): FileActor =>
  unit ? { ...actor, tenantId: unit, seesAll: false } : actor;

/**
 * Why `actor` may not store a file as `owner`'s (`storeFile`'s `owner`), or null.
 * For an import (`zveltio adopt`, ADR 0054), which keeps who owned each file.
 * Only an instance administrator (ADR 0054: who runs an import) who sees every
 * file here — a key of theirs only with `rls_bypass`, as for reading — and only
 * for a person this tenant admits, so no file lands where its owner cannot reach it.
 */
export async function storeForRefusal(
  db: Database,
  user: Pick<RequestUser, 'id' | 'authorUserId'>,
  actor: FileActor,
  owner: string,
): Promise<FileRefusal | null> {
  const person = isApiKeyPrincipal(user) ? user.authorUserId : user.id;
  // Asked in the root tenant: that is where the instance role lives, whichever tenant this is.
  const instanceAdmin =
    !!person && (await runWithDomain(DEFAULT_TENANT_ID, () => requireInstanceAdmin(person)));
  if (!actor.seesAll || !instanceAdmin) {
    return {
      status: 403,
      body: { error: "Only an instance administrator stores a file on a user's behalf" },
    };
  }
  const exists = await db
    .selectFrom('user')
    .select('id')
    .where('id', '=', owner)
    .executeTakeFirst();
  if (
    !exists ||
    !tenantAdmits(actor.tenantId, await membershipStanding(db, owner, actor.tenantId))
  ) {
    return { status: 422, body: { error: 'owner is not a member of this tenant' } };
  }
  return null;
}

/** A refusal, as `/api/storage` answers it. */
export interface FileRefusal {
  status: 400 | 403 | 404 | 409 | 413 | 415 | 422 | 500 | 502 | 503;
  body: { error: string } & Record<string, unknown>;
}

type ZvMediaFile = Awaited<ReturnType<typeof selectFile>>;
/** A `zv_media_files` row. */
export type StoredFile = NonNullable<ZvMediaFile>;

const selectFile = (db: Database, tenantId: string, id: string) =>
  db
    .selectFrom('zv_media_files')
    .selectAll()
    .where('id', '=', id)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();

/**
 * A folder named in a write must be one this tenant can see. The foreign key is
 * checked by Postgres outside row-level security, so it accepted another
 * tenant's folder id: the new row hung under B's folder, and the 201-versus-
 * error answer told A which of B's folder ids exist.
 */
export const folderVisible = async (db: Database, tenantId: string, id: unknown) =>
  typeof id === 'string' &&
  UUID_RE.test(id) &&
  Boolean(
    await db
      .selectFrom('zv_media_folders')
      .select('id')
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst(),
  );

/**
 * Folder `id` of the actor's tenant when they may rename or delete it: whoever
 * made it, or a tenant admin, as for a file. Every member lists the folders, so
 * one they may not touch is a 403, not a 404.
 */
async function ownFolder(
  db: Database,
  actor: FileActor,
  id: string,
): Promise<{ ok: true } | FileRefusal> {
  const folder = UUID_RE.test(id)
    ? await db
        .selectFrom('zv_media_folders')
        .select('created_by')
        .where('id', '=', id)
        .where('tenant_id', '=', actor.tenantId)
        .forUpdate()
        .executeTakeFirst()
    : undefined;
  if (!folder) return { status: 404, body: { error: 'Folder not found' } };
  if (!actor.seesAll && folder.created_by !== actor.principalId) {
    return { status: 403, body: { error: 'Forbidden' } };
  }
  return { ok: true };
}

/** Whether folder `id` is `inside`, or anywhere under it. */
async function folderWithin(db: Database, tenantId: string, id: string, inside: string) {
  const { rows } = await sql<{ id: string }>`
    WITH RECURSIVE up AS (
      SELECT id, parent_id FROM zv_media_folders WHERE id = ${id}::uuid AND tenant_id = ${tenantId}::uuid
      UNION
      SELECT f.id, f.parent_id FROM zv_media_folders f JOIN up ON f.id = up.parent_id
       WHERE f.tenant_id = ${tenantId}::uuid
    )
    SELECT id FROM up WHERE id = ${inside}::uuid`.execute(db);
  return rows.length > 0;
}

/**
 * Rename folder `id`, or move it with all it holds under `parentId` (null: the
 * top level). Moves in one tenant wait for each other: two at once, each fine
 * alone, could put two folders inside one another, out of every listing.
 */
export async function changeFolder(
  db: Database,
  actor: FileActor,
  id: string,
  change: { name?: string; parentId?: string | null },
) {
  const { name, parentId } = change;
  if (parentId != null) {
    await sql`SELECT pg_advisory_xact_lock(hashtext(${`zveltio:folders:${actor.tenantId}`}))`.execute(
      db,
    );
  }
  const found = await ownFolder(db, actor, id);
  if (!('ok' in found)) return found;
  if (parentId != null) {
    if (!(await folderVisible(db, actor.tenantId, parentId))) {
      return { status: 404 as const, body: { error: 'Folder not found' } };
    }
    if (await folderWithin(db, actor.tenantId, parentId, id)) {
      return { status: 409 as const, body: { error: 'A folder cannot be moved into itself' } };
    }
  }
  const folder = await db
    .updateTable('zv_media_folders')
    .set({ name, parent_id: parentId, updated_at: new Date() })
    .where('id', '=', id)
    .where('tenant_id', '=', actor.tenantId)
    .returningAll()
    .executeTakeFirstOrThrow();
  return { folder };
}

/**
 * Delete a folder and nothing in it: its files and its folders go to the top
 * level. The foreign key does it for the files, a colleague's private ones
 * included, which this actor may neither see nor write; for the folders it
 * would delete them, so they are moved first.
 */
export async function removeFolder(
  db: Database,
  actor: FileActor,
  id: string,
): Promise<{ ok: true } | FileRefusal> {
  const found = await ownFolder(db, actor, id);
  if (!('ok' in found)) return found;
  await db
    .updateTable('zv_media_folders')
    .set({ parent_id: null })
    .where('parent_id', '=', id)
    .where('tenant_id', '=', actor.tenantId)
    .execute();
  await db
    .deleteFrom('zv_media_folders')
    .where('id', '=', id)
    .where('tenant_id', '=', actor.tenantId)
    .execute();
  return { ok: true };
}

/**
 * The file `id` when `actor` may read it, else null. Null, not a refusal, for
 * one that exists but is not theirs: whether a colleague's private file exists
 * is itself something they did not share.
 */
export async function readableFile(
  db: Database,
  actor: FileActor,
  id: string,
): Promise<NonNullable<ZvMediaFile> | null> {
  if (!UUID_RE.test(id)) return null;
  const file = await selectFile(db, actor.tenantId, id);
  if (file)
    return mayReadFile(file, actor.principalId, actor.seesAll, actor.tenantId) ? file : null;
  // ADR 0074 §5, ADR 0075 decision 4: another unit's shared file follows a row
  // the caller can read that owns it (a tree row, or a child's row under a
  // subtree reach), read only, for as long as the row holds it. Asked by name
  // (migration 145): the reach that admits the file's row is not enough alone.
  return (
    (await db
      .selectFrom('zv_media_files')
      .selectAll()
      .where('id', '=', id)
      .where('visibility', '=', 'tenant')
      .where(sql<boolean>`zveltio_file_in_row(id, false)`)
      .executeTakeFirst()) ?? null
  );
}

/** The largest single file, the `max_upload_size_mb` setting (default 50 MB). */
export const maxUploadBytes = (): number => tuning('max_upload_size_mb') * 1024 * 1024;

/** The largest file one request may carry whole (`max_request_upload_size_mb`, ADR 0083 d11). */
export const maxRequestUploadBytes = (): number =>
  Math.min(maxUploadBytes(), tuning('max_request_upload_size_mb') * 1024 * 1024);

/** The refusal of a file over `maxBytes`. */
export const tooLarge = (maxBytes: number): FileRefusal => ({
  status: 413,
  body: {
    error: `File too large. Maximum allowed size is ${Math.round(maxBytes / 1024 / 1024)} MB.`,
  },
});

/** What a file is, by its name and its bytes: how it is recorded, stored and served. */
export interface FileKind {
  /** What to store: the bytes given, or an SVG's once cleaned. */
  bytes: Buffer;
  mimetype: string;
  served: ServedAs;
  storagePath: string;
  width?: number;
  height?: number;
}

/**
 * What the file `name` is. `buffer` is the whole file for an SVG, which is
 * cleaned; for any other, its first part is enough (ADR 0083 d7).
 */
export function fileKind(
  name: string,
  buffer: Buffer,
  isPublic: boolean,
  typeHint?: string | null,
): FileKind | FileRefusal {
  // Any type is stored (ADR 0033); `servedAs` decides how it goes back out.
  const rawExt = extensionOf(name);

  // SVG sanitization — an SVG with embedded <script> or <foreignObject>
  // executes JavaScript when the browser renders it from our origin,
  // which is XSS. We strip script/handler nodes server-side before the
  // file is ever written to storage. Rejecting outright would break the
  // common "upload your company logo" path, so we sanitize instead.
  let bytes = buffer;
  let mimetype: string | null = null;
  if (rawExt === 'svg') {
    try {
      const raw = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
      bytes = Buffer.from(sanitizeSvgString(raw), 'utf-8');
      mimetype = 'image/svg+xml';
    } catch (err) {
      return { status: 400, body: { error: `SVG could not be parsed: ${(err as Error).message}` } };
    }
  }

  // Magic-bytes detection — the client's content type is recorded only for an
  // extension we know nothing of (served as a download whatever it says); the
  // type we record otherwise comes from the content, so a renamed `.png` is
  // never recorded, nor served, as an image.
  if (!mimetype) {
    const hint = (typeHint ?? '').split(';')[0]!.trim().toLowerCase();
    mimetype =
      detectMimeFromMagic(buffer, rawExt) ??
      (!MIME_BY_EXT[rawExt] && hint && MIME_SHAPE.test(hint) ? hint : undefined) ??
      'application/octet-stream';
  }
  const served = servedAs(name, mimetype);

  // A download keeps no extension in its key: a store that guesses a type from
  // the key (SeaweedFS answers `page.html` as text/html whatever it was stored
  // as) has nothing to guess from, and `/files` reads the key as a download.
  const filename =
    served.inline && rawExt ? `${crypto.randomUUID()}.${rawExt}` : crypto.randomUUID();
  const storagePath = `${isPublic ? 'public/' : ''}uploads/${new Date().getFullYear()}/${filename}`;
  const dims = mimetype.startsWith('image/') ? extractImageDimensions(bytes, mimetype) : {};
  return { bytes, mimetype, served, storagePath, ...dims };
}

/** Whether `name` is an SVG, which is stored only once read whole (`fileKind`). */
export const isSvgName = (name: string): boolean => extensionOf(name) === 'svg';

/** The `zv_media_files` row of a file whose bytes are stored. */
export async function recordFile(
  db: Database,
  actor: FileActor,
  input: {
    id?: string;
    name: string;
    folderId: string | null;
    isPublic: boolean;
    owner?: string;
    mimetype: string;
    width?: number | null;
    height?: number | null;
    size: number;
    storagePath: string;
    url: string | null;
  },
): Promise<StoredFile> {
  const row = await db
    .insertInto('zv_media_files')
    .values({
      ...(input.id ? { id: input.id } : {}),
      folder_id: input.folderId,
      filename: input.storagePath.slice(input.storagePath.lastIndexOf('/') + 1),
      original_name: input.name,
      mimetype: input.mimetype,
      size: input.size,
      storage_path: input.storagePath,
      url: input.url,
      width: input.width,
      height: input.height,
      created_by: actor.author,
      created_by_api_key: actor.apiKeyRow,
      tenant_id: actor.tenantId,
      // A public upload is served from a bare URL with no authentication at
      // all, so hiding it from a listing would be theatre — and it is what a
      // record's file/image field stores, since a private signed URL expires
      // in an hour. A private upload belongs to whoever made it.
      visibility: input.isPublic ? ('tenant' as const) : ('personal' as const),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  // Inserted as the uploader's, as migration 115 requires of every upload, then
  // handed to `owner` by the UPDATE its policy grants whoever sees every file.
  const file = input.owner
    ? await db
        .updateTable('zv_media_files')
        .set({ created_by: input.owner, created_by_api_key: null })
        .where('id', '=', row.id)
        .returningAll()
        .executeTakeFirstOrThrow()
    : row;
  storedIn.set(db, (storedIn.get(db) ?? new Set<string>()).add(file.id));
  return file;
}

/**
 * Store `bytes` as a new file named `name`, recorded as `actor`'s, in its
 * tenant. Private (served only through a signed, expiring URL) unless
 * `isPublic`, which stores it under the public namespace with a bare URL.
 * `typeHint` is the client's content type, used only when neither the bytes
 * nor the extension say what the file is. `id` is the new row's, when the caller
 * must know it ahead (a job's put: its job id, ADR 0032).
 */
export async function storeFile(
  db: Database,
  actor: FileActor,
  input: {
    name: string;
    bytes: Uint8Array;
    folderId?: string | null;
    isPublic?: boolean;
    typeHint?: string;
    id?: string;
    /** Recorded as this user's, which `storeForRefusal` allowed. */
    owner?: string;
  },
): Promise<{ file: NonNullable<ZvMediaFile> } | FileRefusal> {
  const { name, folderId, isPublic = false } = input;
  const buffer = Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength);
  const maxBytes = maxUploadBytes();
  if (buffer.length > maxBytes) return tooLarge(maxBytes);

  // The cumulative quota, a different question from the size of one file.
  const quota = await checkStorageQuota(
    db,
    actor.tenantId,
    input.owner ?? actor.author,
    buffer.length,
  );
  if (!quota.ok) {
    return {
      status: 413,
      body: {
        error: 'Storage quota exceeded',
        used_bytes: quota.usedBytes,
        quota_bytes: quota.quotaBytes,
      },
    };
  }

  // Before anything is stored: a refused folder must not leave an object behind.
  if (folderId && !(await folderVisible(db, actor.tenantId, folderId))) {
    return { status: 404, body: { error: 'Folder not found' } };
  }

  const kind = fileKind(name, buffer, isPublic, input.typeHint);
  if ('status' in kind) return kind;
  const { bytes: safeBytes, served, storagePath } = kind;

  const storage = getStorage();
  // Only a public file has an address that lasts. A private one is reached
  // through GET /api/storage/:id/signed-url, which signs a link when asked.
  const url = isPublic && storage.isConfigured() ? storage.publicUrl(storagePath) : null;
  if (storage.isConfigured()) {
    try {
      // The object carries how it is served, so a store serving it straight
      // (a public bucket URL, any presigned GET) answers as `servedAs` does.
      await storage.put(storagePath, safeBytes, {
        contentType: served.contentType,
        contentDisposition: served.disposition,
      });
    } catch (err) {
      // The driver's text names the store (endpoint, bucket); the caller gets none of it.
      console.error('storage: upload failed', storagePath, err);
      return { status: 502, body: { error: 'Storage upload failed' } };
    }
  }

  const insert = recordFile(db, actor, {
    id: input.id,
    name,
    folderId: folderId || null,
    isPublic,
    owner: input.owner,
    mimetype: kind.mimetype,
    width: kind.width,
    height: kind.height,
    size: safeBytes.length,
    storagePath,
    url,
  });
  // A refused row must not leave its bytes behind, where nothing records them.
  const file = await insert.catch(async (err: unknown) => {
    if (storage.isConfigured()) {
      await storage
        .delete(storagePath)
        .catch((e) => console.error('storage: cleanup', storagePath, e));
    }
    throw err;
  });
  return { file };
}

/**
 * `storeFile` in `unit` (`fileUnitOf`): null stores in the request's unit as
 * always; another unit of the write set gets the file, its folder, its quota
 * count and its row in that unit's window (`inWriteUnit`), so that unit's rows
 * may own it (`claimRefusal`).
 * ponytail: the window is held across the blob put (an S3 round trip
 * included), so nothing else runs on this transaction meanwhile; upgrade: put
 * the bytes first, outside the window, insert the row in it, and delete the
 * blob when the insert fails.
 */
export function storeFileInUnit(
  db: Database,
  requestUnit: string,
  unit: string | null,
  actor: FileActor,
  input: Parameters<typeof storeFile>[2],
  collection: string | null = null,
): ReturnType<typeof storeFile> {
  return inWriteUnit(db, requestUnit, unit, collection, () =>
    storeFile(db, actorInUnit(actor, unit), input),
  );
}

/** The files each transaction stored (`storeFile`), for `claimableFile`. */
const storedIn = new WeakMap<object, Set<string>>();

/**
 * The file `id` when `actor` may delete it, or change it: its uploader,
 * or a tenant admin (`mayDeleteFile`). A file the actor cannot read is 404, as
 * `readableFile` answers: a 403 would tell them it exists. One they can read
 * but not delete is 403.
 */
async function deletableFile(
  db: Database,
  actor: FileActor,
  id: string,
): Promise<{ file: StoredFile } | FileRefusal> {
  const file = UUID_RE.test(id) ? await selectFile(db, actor.tenantId, id) : undefined;
  if (!file || !mayReadFile(file, actor.principalId, actor.seesAll, actor.tenantId)) {
    return { status: 404, body: { error: 'File not found' } };
  }
  if (!mayDeleteFile(file, actor.principalId, actor.seesAll, actor.tenantId)) {
    return { status: 403, body: { error: 'Forbidden' } };
  }
  return { file };
}

/** What `changeFile` may change; an absent member stays as it is. */
export interface FileChange {
  visibility?: FileVisibility;
  /** null: the top level. */
  folderId?: string | null;
  name?: string;
}

/**
 * Change who sees file `id` (`media-visibility.ts`), its folder or its name:
 * whoever may delete it, `deletableFile`. All of it or nothing.
 *
 * A file in a public namespace stays `tenant`: its bare URL serves it to anyone,
 * so `personal` would hide it from a listing and from nobody else.
 *
 * A name keeps its extension. `fileKind` read the bytes by the extension the
 * file came with, and `servedAs` displays by the one it has: bytes stored as
 * `x.foo` were never sanitised, and `x.svg` would be displayed.
 */
export async function changeFile(
  db: Database,
  actor: FileActor,
  id: string,
  change: FileChange,
): Promise<{ file: StoredFile } | FileRefusal> {
  const found = await deletableFile(db, actor, id);
  if (!('file' in found)) return found;
  const { visibility, folderId, name } = change;
  if (visibility === 'personal' && isPublicKey(found.file.storage_path)) {
    return {
      status: 409,
      body: { error: 'A public file is served to anyone from its URL; it cannot be made personal' },
    };
  }
  if (folderId != null && !(await folderVisible(db, actor.tenantId, folderId))) {
    return { status: 404, body: { error: 'Folder not found' } };
  }
  const ext = extensionOf(found.file.original_name);
  if (name !== undefined && extensionOf(name) !== ext) {
    return {
      status: 400,
      body: {
        error: ext
          ? `The name must still end in .${ext}`
          : 'The name must stay without an extension',
      },
    };
  }
  const file = await db
    .updateTable('zv_media_files')
    .set({ visibility, folder_id: folderId, original_name: name, updated_at: new Date() })
    .where('id', '=', found.file.id)
    .where('tenant_id', '=', actor.tenantId)
    .returningAll()
    .executeTakeFirstOrThrow();
  return { file };
}

/**
 * Delete file `id`, under `deletableFile`.
 *
 * The row goes first, so a row a policy skips (another unit's, outside its
 * window) deletes nothing and is answered 404, its bytes untouched. Without
 * `bytesLater` the bytes go next, in the same transaction: when that fails it
 * throws, the transaction rolls the row back, and the row stays as the only
 * record that would let anyone find bytes the signed URL from upload still
 * serves. With `bytesLater` the bytes are handed to it, to remove once the
 * row's transaction commits (ADR 0034).
 */
export async function removeFile(
  db: Database,
  actor: FileActor,
  id: string,
  bytesLater?: (remove: () => Promise<void>) => void,
): Promise<{ ok: true } | FileRefusal> {
  const found = await deletableFile(db, actor, id);
  if (!('file' in found)) return found;
  const { file } = found;
  const storage = getStorage();
  const gone = await db
    .deleteFrom('zv_media_files')
    .where('id', '=', file.id)
    .where('tenant_id', '=', actor.tenantId)
    .executeTakeFirst();
  // A policy that skipped the row (another unit's, outside its window) deletes
  // nothing and raises nothing: never answered as a delete.
  if (!gone || Number(gone.numDeletedRows) === 0) {
    return { status: 404, body: { error: 'File not found' } };
  }
  // Only once the row is gone: a skipped delete must not take the bytes with it.
  if (!storage.isConfigured()) return { ok: true };
  const path = file.storage_path;
  if (bytesLater) {
    bytesLater(() => storage.delete(path));
    return { ok: true };
  }
  try {
    await storage.delete(path);
  } catch (err) {
    console.error('storage: delete failed', id, err);
    // Thrown, not answered: the caller's transaction rolls the row back.
    throw new Error('Failed to delete file from storage');
  }
  return { ok: true };
}

/**
 * Whether `actor` may hand file `id` to a row that then owns it (ADR 0061
 * decision 2): they could delete it (`deletableFile`), as the row will. A key
 * that may not delete stored files (`keyMayDelete` false) hands over only a file
 * `db`, its request's transaction, stored for it (ADR 0052 `put`).
 */
export async function claimableFile(
  db: Database,
  actor: FileActor,
  id: string,
  keyMayDelete: boolean,
): Promise<boolean> {
  if (!('file' in (await deletableFile(db, actor, id)))) return false;
  return keyMayDelete || storedIn.get(db)?.has(id) === true;
}

/**
 * Delete files `ids` of `tenantId`, which a row owned and no longer holds (ADR
 * 0061 decision 2). No check here: the row's own rules decided who may delete
 * or change it, and its writer was checked when each file entered it
 * (`claimableFile`). The row first, the bytes handed to `bytesLater` once it is
 * gone, as `removeFile` does. Migration 115 lets only the uploader or a tenant
 * admin delete a file, so the statement runs with `zveltio.files_all` on.
 *
 * ponytail: a transaction-local window, as `withEngineColumns` opens one: a
 * statement the same request runs concurrently on this transaction sees every
 * file of the tenant while it is open. A SECURITY DEFINER function if that matters.
 */
export async function releaseFiles(
  db: Database,
  tenantId: string,
  ids: readonly string[],
  bytesLater: (remove: () => Promise<void>) => void,
): Promise<void> {
  if (ids.length === 0) return;
  const gone = await withEveryFile(db, () =>
    db
      .deleteFrom('zv_media_files')
      .where('id', 'in', [...ids])
      .where('tenant_id', '=', tenantId)
      .returning('storage_path')
      .execute(),
  );
  removeBytesLater(gone, bytesLater);
}

/** Run `fn` on `db`, a transaction, with `zveltio.files_all` on: it reaches every file of the tenant. */
async function withEveryFile<T>(db: Database, fn: () => Promise<T>): Promise<T> {
  const window = (db as unknown as { isTransaction?: boolean }).isTransaction === true;
  const prev = window
    ? ((
        await sql<{ v: string | null }>`
          SELECT current_setting('zveltio.files_all', true) AS v`.execute(db)
      ).rows[0]?.v ?? '')
    : '';
  if (window) await sql`SELECT set_config('zveltio.files_all', 'on', true)`.execute(db);
  try {
    return await fn();
  } finally {
    // An aborted transaction fails this too, and its rollback discards the setting.
    if (window) {
      await sql`SELECT set_config('zveltio.files_all', ${prev}, true)`
        .execute(db)
        .catch(() => undefined);
    }
  }
}

function removeBytesLater(
  gone: readonly { storage_path: string }[],
  bytesLater: (remove: () => Promise<void>) => void,
): void {
  const storage = getStorage();
  if (!storage.isConfigured()) return;
  for (const { storage_path: path } of gone) bytesLater(() => storage.delete(path));
}

/** The folders of `tenantId` at `path`, names from the top joined by `/`: two may share a name. */
async function foldersAt(db: Database, tenantId: string, path: string): Promise<string[]> {
  const names = path.split('/').filter((n) => n !== '');
  if (names.length === 0) return [];
  const all = await db
    .selectFrom('zv_media_folders')
    .select(['id', 'name', 'parent_id'])
    .where('tenant_id', '=', tenantId)
    .execute();
  let level: (string | null)[] = [null];
  for (const name of names) {
    level = all.filter((f) => f.name === name && level.includes(f.parent_id)).map((f) => f.id);
  }
  return level as string[];
}

/** Files one `expireFiles` call removes at most: the rest are the next call's. */
export const EXPIRE_BATCH = 500;

/**
 * Delete the files of `tenantId` directly in the folder at `rule.folder` that
 * were stored more than `rule.olderThanDays` days ago, oldest first, whoever
 * uploaded them (ADR 0091): a retention rule's work, never a request's. `null`
 * when there is no such folder. A file in a subfolder, or in no folder, is never
 * reached. Rows first, bytes through `bytesLater`, as `releaseFiles`.
 */
export async function expireFiles(
  db: Database,
  tenantId: string,
  rule: { folder: string; olderThanDays: number; extension?: string },
  bytesLater: (remove: () => Promise<void>) => void,
): Promise<{ ids: string[]; more: boolean } | null> {
  const folders = await foldersAt(db, tenantId, rule.folder);
  if (folders.length === 0) return null;
  const gone = await withEveryFile(db, () =>
    db
      .deleteFrom('zv_media_files')
      .where('tenant_id', '=', tenantId)
      .where('id', 'in', (eb) => {
        let old = eb
          .selectFrom('zv_media_files')
          .select('id')
          .where('tenant_id', '=', tenantId)
          .where('folder_id', 'in', folders)
          .where(
            'created_at',
            '<',
            sql<Date>`now() - make_interval(days => ${rule.olderThanDays}::int)`,
          );
        if (rule.extension !== undefined) {
          const suffix = `.${rule.extension.toLowerCase()}`;
          old = old.where(sql<boolean>`right(lower(original_name), ${suffix.length}) = ${suffix}`);
        }
        return old.orderBy('created_at').limit(EXPIRE_BATCH);
      })
      .returning(['id', 'storage_path'])
      .execute(),
  );
  removeBytesLater(gone, bytesLater);
  return { ids: gone.map((f) => f.id), more: gone.length === EXPIRE_BATCH };
}
