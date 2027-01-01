import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  type Bytes,
  dirBytes,
  makeUpload,
  parseS3,
  runAdoptFiles,
  s3Bytes,
  safeSourceError,
  type SrcFile,
  type Upload,
} from './adopt-files.js';
import { loadKeyMap, tenantSlug } from './adopt-data.js';

const reply = (status: number, json: unknown) => ({
  status,
  json: json as never,
  text: JSON.stringify(json),
});

let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'zv-adopt-files-'));
  mkdirSync(join(dir, 'b'));
  writeFileSync(join(dir, 'b', 'a.txt'), 'AAA');
  writeFileSync(join(dir, 'b', 'big.bin'), 'x'.repeat(100));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** What is read of a file, two bytes at a time. */
const read = async (b: Awaited<ReturnType<Bytes>>) => {
  let text = '';
  for (let i = 0; i < b!.size; i += 2) text += await b!.slice(i, i + 2).text();
  return text;
};

interface Row {
  id: string;
  tenant: string;
  collection: string;
  source_key: string;
  record_id: string;
  row_hash?: string | null;
}
/** An engine: key maps per tenant (header), folders, and uploads that name their id first. */
function engine(
  seed: { tenant?: string; collection: string; source_key: string; record_id: string }[] = [],
  opts: {
    /** The key map refuses every write, or only the ones that take marks off. */
    failKeyMap?: 'all' | 'marks';
    maxBytes?: number;
    uploadStatus?: number;
    /** Opened, and the connection is lost before the bytes. */
    uploadThrows?: string;
  } = {},
) {
  const km: Row[] = seed.map((r, i) => ({ tenant: '', id: `S${i}`, ...r }));
  const uploads: { name: string; owner?: string; folderId?: string; isPublic?: boolean }[] = [];
  const open = new Set<string>();
  const stored = new Set<string>();
  const shown: string[] = [];
  const folders: { id: string; name: string; parent_id: string | null }[] = [];
  let n = 0;
  const call = async (method: string, path: string, body?: any, tenant?: string) => {
    if (path.startsWith('/api/storage/folders')) {
      if (method === 'GET') return reply(200, { folders });
      const folder = { id: `D${folders.length + 1}`, ...body };
      folders.push(folder);
      return reply(201, { folder });
    }
    if (path.startsWith('/api/storage/')) {
      shown.push(`${path.split('/').pop()} ${body.visibility}`);
      return reply(200, { file: {} });
    }
    if (method === 'GET') {
      const p = new URL(`http://x${path}`).searchParams;
      return reply(200, {
        records: km.filter(
          (r) => r.collection === p.get('collection[eq]') && r.tenant === (tenant ?? ''),
        ),
      });
    }
    if (opts.failKeyMap === 'all') return reply(500, { detail: 'boom' });
    if (method === 'POST') {
      const records = body.records.map((r: object) => ({
        id: `K${km.length}`,
        tenant: tenant ?? '',
        ...r,
      }));
      km.push(...records);
      return reply(201, { records });
    }
    if (path.endsWith('/bulk')) {
      if (opts.failKeyMap) return reply(500, { detail: 'boom' });
      for (const r of body.records) Object.assign(km.find((k) => k.id === r.id)!, r);
    } else Object.assign(km.find((k) => k.id === path.split('/').pop())!, body);
    return reply(200, { records: [] });
  };
  const upload: Upload = async (blob, { resume, onOpened, ...as }) => {
    if (opts.uploadStatus) {
      uploads.push(as);
      return reply(opts.uploadStatus, { detail: 'no' });
    }
    if (opts.maxBytes && blob.size > opts.maxBytes)
      return reply(413, { detail: 'File too large. Maximum allowed size is 0 MB.' });
    let id = resume && (open.has(resume) || stored.has(resume)) ? resume : '';
    if (!id) {
      id = `F${++n}`;
      await onOpened(id);
      open.add(id);
    }
    if (opts.uploadThrows === as.name) throw new Error('net');
    if (!stored.has(id)) uploads.push(as);
    stored.add(id);
    return reply(201, { file: { id } });
  };
  return { call, upload, km, uploads, folders, open, stored, shown, opts };
}
const file = (key: string, owner: string | null, path = 'b/a.txt', name = 'a.txt'): SrcFile => ({
  key,
  path,
  name,
  owner,
  folder: [],
  public: false,
});
const srcOf = (all: SrcFile[]) => ({
  async page(after: string | null, limit: number) {
    return all.filter((f) => after === null || f.key > after).slice(0, limit);
  },
});
const users = (...p: [string, string][]) =>
  p.map(([source_key, record_id]) => ({
    collection: 'auth.users',
    source_key,
    record_id,
  }));
const go = (e: ReturnType<typeof engine>, all: SrcFile[], extra: object = {}) =>
  runAdoptFiles({
    call: e.call,
    upload: e.upload,
    src: srcOf(all),
    bytes: dirBytes(dir),
    key: 'storage.objects',
    usersKey: 'auth.users',
    batch: 2,
    ...extra,
  });

describe('--tenant', () => {
  it('is a slug or an id, and nothing else', () => {
    const tenants = [{ id: 't-1', slug: 'acme' }];
    expect(tenantSlug(tenants, 'acme')).toBe('acme');
    expect(tenantSlug(tenants, 't-1')).toBe('acme');
    expect(tenantSlug(tenants, 'acmee')).toBeNull();
  });
});

describe('adopt files', () => {
  it('uploads as the mapped owner, none for a null owner, and records the engine id in the key map', async () => {
    const e = engine(users(['u1', 'E1']));
    const rep = await go(e, [file('f1', 'u1'), file('f2', null), file('f3', 'u1')]);
    expect(rep).toMatchObject({ copied: 3, refused: [], failed: false });
    expect(e.uploads.map((u) => u.owner)).toEqual(['E1', undefined, 'E1']);
    expect(
      e.km
        .filter((r) => r.collection === 'storage.objects')
        .map((r) => [r.source_key, r.record_id]),
    ).toEqual([
      ['f1', 'F1'],
      ['f2', 'F2'],
      ['f3', 'F3'],
    ]);
  });

  it('refuses a file whose owner has no mapping, names it, and goes on', async () => {
    const e = engine(users(['u1', 'E1']));
    const rep = await go(e, [file('f1', 'u9'), file('f2', 'u1')]);
    expect(rep.copied).toBe(1);
    expect(rep.refused[0]).toContain('f1: owner u9 has no mapping in auth.users');
    expect(rep.refused[0]).toContain('adopt users');
    expect(rep.failed).toBe(true);
    expect(e.uploads.length).toBe(1);
  });

  it('refuses a file with no bytes, and one whose path leaves the directory', async () => {
    const e = engine();
    const rep = await go(e, [
      file('f1', null, 'b/missing.txt'),
      file('f2', null, '../../etc/passwd'),
      file('f3', null),
    ]);
    expect(rep.copied).toBe(1);
    expect(rep.refused[0]).toContain('f1: no bytes at b/missing.txt');
    expect(rep.refused[1]).toContain('f2: path outside');
    expect(e.uploads.length).toBe(1);
  });

  it('a re-run uploads nothing twice', async () => {
    const e = engine();
    const all = [file('f1', null), file('f2', null), file('f3', null)];
    await go(e, all);
    const again = await go(e, all);
    expect(again).toMatchObject({ copied: 0, skipped: 3, failed: false });
    expect(e.uploads.length).toBe(3);
  });

  it('refuses a file already copied into another tenant, uploads nothing for it', async () => {
    const e = engine([
      { tenant: 'b', collection: 'storage.objects', source_key: 'f1', record_id: 'OLD' },
    ]);
    const rep = await go(e, [file('f1', null), file('f2', null)], {
      tenant: 'a',
      tenants: [
        { id: 'ta', slug: 'a' },
        { id: 'tb', slug: 'b' },
      ],
    });
    expect(rep.refused).toEqual(['f1: already copied in tenant b, now going to a']);
    expect(rep.copied).toBe(1);
    expect(e.uploads.length).toBe(1);
  });

  it('refuses a file above the engine limit by name and goes on', async () => {
    const e = engine([], { maxBytes: 10 });
    const rep = await go(e, [file('f1', null, 'b/big.bin', 'big.bin'), file('f2', null)]);
    expect(rep.copied).toBe(1);
    expect(rep.refused[0]).toContain('f1 (big.bin): 413 File too large');
    expect(e.km.some((r) => r.source_key === 'f1')).toBe(false);
  });

  it('stops at the first refusal that holds for every file', async () => {
    const e = engine([], { uploadStatus: 403 });
    const rep = await go(e, [file('f1', null), file('f2', null)]);
    expect(rep.failed).toBe(true);
    expect(rep.notes[0]).toContain('stopped at f1');
    expect(e.uploads.length).toBe(1);
  });

  it('stops when the key map cannot keep an upload, before any byte of it', async () => {
    const e = engine([], { failKeyMap: 'all' });
    const rep = await go(e, [file('f1', null), file('f2', null)]);
    expect(rep.failed).toBe(true);
    expect(rep.notes).toEqual(['key map write for f1 failed (500 boom); run it again']);
    expect([e.uploads.length, e.stored.size]).toEqual([0, 0]);
  });

  it('a file is not in the key map until it is whole, and the next run finishes it', async () => {
    const e = engine([], { uploadThrows: 'a.txt' });
    const all = [file('f1', null), file('f2', null, 'b/big.bin', 'big.bin')];
    const rep = await go(e, all);
    expect(rep.refused).toEqual(['f1 (a.txt): upload failed (Error); run it again']);
    expect(rep.copied).toBe(1);
    const map = await loadKeyMap(e.call, 'storage.objects');
    expect([map.has('f1'), map.get('f2')]).toEqual([false, 'F2']);
    e.opts.uploadThrows = undefined;
    expect(await go(e, all)).toMatchObject({ copied: 1, skipped: 1, failed: false });
    expect(e.km.map((r) => [r.source_key, r.record_id, r.row_hash])).toEqual([
      ['f1', 'F1', null],
      ['f2', 'F2', null],
    ]);
  });

  it('a run that stopped with files stored and still marked uploads none of them again', async () => {
    const e = engine([], { failKeyMap: 'marks' });
    const all = [file('f1', null), file('f2', null), file('f3', null)];
    const rep = await go(e, all);
    expect(rep.notes[0]).toContain('the files are stored');
    expect(rep.failed).toBe(true);
    e.opts.failKeyMap = undefined;
    expect(await go(e, all)).toMatchObject({ copied: 3, failed: false });
    expect(e.uploads.length).toBe(3);
  });

  it('opens an upload anew when the engine has let go of it, in the same key map row', async () => {
    const e = engine([], { uploadThrows: 'a.txt' });
    await go(e, [file('f1', null)]);
    e.open.clear();
    e.opts.uploadThrows = undefined;
    expect((await go(e, [file('f1', null)])).copied).toBe(1);
    expect(e.km.map((r) => [r.record_id, r.row_hash])).toEqual([['F2', null]]);
  });

  it('puts each file in its folder, made once, and keeps a public bucket public', async () => {
    const e = engine();
    e.folders.push({ id: 'D1', name: 'photos', parent_id: null });
    const rep = await go(e, [
      { ...file('f1', null), folder: ['photos', 'a', 'b'], public: true },
      { ...file('f2', null), folder: ['photos', '', 'a '] },
      file('f3', null),
    ]);
    expect(rep).toMatchObject({ copied: 3, public: 1, failed: false });
    expect(e.folders.map((f) => [f.id, f.name, f.parent_id])).toEqual([
      ['D1', 'photos', null],
      ['D2', 'a', 'D1'],
      ['D3', 'b', 'D2'],
    ]);
    expect(e.uploads.map((u) => [u.folderId, u.isPublic])).toEqual([
      ['D3', true],
      ['D2', false],
      [undefined, false],
    ]);
    expect(e.shown).toEqual([]);
  });

  it('shows the files to the tenant when asked', async () => {
    const e = engine();
    expect((await go(e, [file('f1', null)], { visibility: 'tenant' })).failed).toBe(false);
    expect(e.shown).toEqual(['F1 tenant']);
  });
});

describe('adopt files: review fixes', () => {
  it('refuses a symlink to a file outside the directory, a link in the path and a FIFO', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'zv-outside-'));
    writeFileSync(join(outside, 'secret'), 'S');
    symlinkSync(join(outside, 'secret'), join(dir, 'b', 'link.txt'));
    symlinkSync(outside, join(dir, 'linkdir'));
    Bun.spawnSync(['mkfifo', join(dir, 'b', 'pipe')]);
    try {
      const bytes = dirBytes(dir);
      await expect(bytes('b/link.txt')).rejects.toThrow('not a regular file');
      await expect(bytes('b/pipe')).rejects.toThrow('not a regular file');
      await expect(bytes('linkdir/secret')).rejects.toThrow('outside the directory');
      expect(await read(await bytes('b/a.txt'))).toBe('AAA');
      const e = engine();
      const rep = await go(e, [file('f1', null, 'b/link.txt'), file('f2', null)]);
      expect(rep.refused[0]).toContain('f1: b/link.txt is not a regular file');
      expect(e.uploads.length).toBe(1);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('reads a key map whose pages the engine caps at 100', async () => {
    const all = Array.from({ length: 250 }, (_, i) => ({
      source_key: `k${i}`,
      record_id: `r${i}`,
    }));
    const capped = async (_m: string, path: string) => {
      const from = Number(new URL(`http://x${path}`).searchParams.get('cursor'));
      const next = from + 100 < all.length ? { next_cursor: String(from + 100) } : {};
      return reply(200, { records: all.slice(from, from + 100), ...next });
    };
    const map = await loadKeyMap(capped, 'c');
    expect(all.every((r) => map.get(r.source_key) === r.record_id)).toBe(true);
    map.delete('k249');
    expect([map.has('k249'), map.get('k249')]).toEqual([false, undefined]);
  });

  it('refuses a file whose owner is not a member of the target tenant', async () => {
    const e = engine(users(['u1', 'E1'], ['u2', 'E2']));
    const rep = await go(e, [file('f1', 'u1'), file('f2', 'u2')], {
      tenant: 'a',
      tenants: [{ id: 'ta', slug: 'a' }],
      members: async () => new Set(['E1']),
    });
    expect(rep.copied).toBe(1);
    expect(rep.refused[0]).toContain('f2: owner u2 is not a member of tenant a');
    expect(rep.refused[0]).toContain('adopt users --tenant a');
  });

  it('says what failed on a source error, with its code or class only', () => {
    const dsn = new Error('postgres://u:pw@h/db');
    expect(safeSourceError('x', Object.assign(dsn, { code: '28P01' }))).toBe('x: 28P01');
    expect(safeSourceError('x', new TypeError('postgres://u:pw@h/db'))).toBe('x: TypeError');
  });
});

describe('adopt files: the real upload', () => {
  it('sends an empty file whole, with the key and tenant, and waits out a 429', async () => {
    const seen: unknown[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const f = await req.formData();
        seen.push([
          new URL(req.url).pathname,
          req.headers.get('authorization'),
          req.headers.get('x-tenant-slug'),
          ...['owner', 'folder_id', 'public'].map((k) => f.get(k)),
          (f.get('file') as File).name,
        ]);
        return seen.length === 1
          ? new Response('{}', { status: 429 })
          : Response.json({ file: { id: 'F1' } }, { status: 201 });
      },
    });
    try {
      const ids: string[] = [];
      const up = makeUpload(`http://localhost:${server.port}`, 'K', 'acme', 1);
      const r = await up(new Blob([]), {
        name: 'Empty.txt',
        owner: 'E1',
        folderId: 'D1',
        isPublic: true,
        onOpened: async (id) => void ids.push(id),
      });
      expect(r.status).toBe(201);
      expect(seen.length).toBe(2);
      expect(seen[1]).toEqual([
        '/api/storage/upload',
        'Bearer K',
        'acme',
        'E1',
        'D1',
        'true',
        'Empty.txt',
      ]);
      expect(ids).toEqual([expect.stringMatching(/^[0-9a-f-]{36}$/), 'F1']);
    } finally {
      server.stop(true);
    }
  });

  it('sends a file in parts, for its owner, and answers a refusal as one', async () => {
    const seen: { method: string; auth: string | null; tenant: string | null }[] = [];
    let meta = '';
    let full = false;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const h = req.headers;
        seen.push({
          method: req.method,
          auth: h.get('authorization'),
          tenant: h.get('x-tenant-slug'),
        });
        if (req.method === 'POST') {
          meta = h.get('upload-metadata') ?? '';
          if (full)
            return Response.json(
              {
                title: 'Payload Too Large',
                code: 'quota_exceeded',
                detail: 'Storage quota exceeded',
              },
              { status: 413 },
            );
          return new Response(null, {
            status: 201,
            headers: { location: '/api/storage/uploads/F2' },
          });
        }
        if (req.method === 'GET') return Response.json({ file: { id: 'F2' } });
        const end = Number(h.get('upload-offset')) + (await req.arrayBuffer()).byteLength;
        return new Response(null, { status: 204, headers: { 'upload-offset': String(end) } });
      },
    });
    try {
      const small = Bun.file(join(dir, 'b', 'a.txt'));
      const up = makeUpload(`http://localhost:${server.port}`, 'K', 'acme', 1);
      const ids: string[] = [];
      const as = {
        name: 'Report.txt',
        owner: 'E1',
        onOpened: async (id: string) => void ids.push(id),
      };
      const r = await up(small, as);
      expect(r.status).toBe(201);
      expect([r.json?.file?.id, ...ids]).toEqual(['F2', 'F2']);
      expect(meta.split(',').sort()).toEqual([
        `filename ${btoa('Report.txt')}`,
        `filetype ${btoa(small.type)}`,
        `owner ${btoa('E1')}`,
      ]);
      expect(seen.map((s) => s.method)).toEqual(['POST', 'PATCH', 'GET']);
      expect(seen.every((s) => s.auth === 'Bearer K' && s.tenant === 'acme')).toBe(true);
      full = true;
      const refused = await up(small, as);
      expect(refused.status).toBe(413);
      expect(refused.text).toContain('Storage quota exceeded');
    } finally {
      server.stop(true);
    }
  });
});

/** An object store's answer: its size to HEAD, a range of it to GET. */
const s3Object = (req: Request, text: string) => {
  const [, from, to] = /bytes=(\d+)-(\d*)/.exec(req.headers.get('range') ?? '') ?? [];
  if (req.method === 'HEAD' || from === undefined)
    return new Response(text, { headers: { 'content-length': String(text.length) } });
  const part = text.slice(Number(from), to ? Number(to) + 1 : undefined);
  return new Response(part, {
    status: 206,
    headers: { 'content-range': `bytes ${from}-${Number(from) + part.length - 1}/${text.length}` },
  });
};

describe('adopt files: S3', () => {
  it('parses the location', () => {
    expect(parseS3('s3://bkt')).toEqual({ bucket: 'bkt', prefix: '' });
    expect(parseS3('s3://bkt/a/b')).toEqual({ bucket: 'bkt', prefix: 'a/b/' });
    expect(parseS3('/tmp/x')).toBeNull();
  });

  it('reads an object through Bun.S3Client from a fake endpoint, and says null when it is not there', async () => {
    const asked: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        asked.push(`${req.method} ${p}`);
        return p === '/bkt/pre/b/a.txt'
          ? s3Object(req, 'AAABB')
          : new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
      },
    });
    try {
      const client = new Bun.S3Client({
        bucket: 'bkt',
        endpoint: `http://localhost:${server.port}`,
        accessKeyId: 'k',
        secretAccessKey: 's',
      });
      const bytes = s3Bytes(client, 'pre/');
      const f = await bytes('b/a.txt');
      expect(f!.size).toBe(5);
      // Nothing of it is read yet, and then only the ranges asked for.
      expect(asked.some((a) => a.startsWith('GET'))).toBe(false);
      expect(await read(f)).toBe('AAABB');
      expect(asked.filter((a) => a.startsWith('GET')).length).toBe(3);
      expect(await bytes('b/none.txt')).toBeNull();
      await expect(bytes('../x')).rejects.toThrow('outside');
    } finally {
      server.stop(true);
    }
  });
});
