import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  dirBytes,
  makeUpload,
  parseS3,
  runAdoptFiles,
  s3Bytes,
  safeSourceError,
  type SrcFile,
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

/** An engine: key maps per tenant (header), an upload that stores and answers an id. */
function engine(
  seed: { tenant?: string; collection: string; source_key: string; record_id: string }[] = [],
  opts: {
    failKeyMap?: boolean;
    maxBytes?: number;
    uploadStatus?: number;
    uploadThrows?: string;
    noId?: boolean;
    /** The key map row is committed, then the answer is a 500. */
    commitThen500?: boolean;
    kmThrows?: boolean;
    deleteThrows?: boolean;
    idPrefix?: string;
  } = {},
) {
  const km = [...seed.map((r) => ({ tenant: r.tenant ?? '', ...r }))];
  const uploads: { name: string; owner?: string; size: number }[] = [];
  const deleted: string[] = [];
  let n = 0;
  const call = async (method: string, path: string, body?: any, tenant?: string) => {
    if (method === 'DELETE') {
      if (opts.deleteThrows) throw new Error('net');
      deleted.push(path);
      return reply(200, {});
    }
    if (method === 'GET') {
      const p = new URL(`http://x${path}`).searchParams;
      const all = km.filter(
        (r) => r.collection === p.get('collection[eq]') && r.tenant === (tenant ?? ''),
      );
      return reply(200, { records: all });
    }
    if (opts.kmThrows) throw new Error('net');
    if (opts.commitThen500) {
      for (const r of body.records) km.push({ tenant: tenant ?? '', ...r });
      return reply(500, { title: 'Internal Server Error', detail: 'boom' });
    }
    if (opts.failKeyMap) return reply(500, { title: 'Internal Server Error', detail: 'boom' });
    for (const r of body.records) km.push({ tenant: tenant ?? '', ...r });
    return reply(201, { records: [] });
  };
  const upload = async (blob: Blob, name: string, owner?: string) => {
    if (opts.uploadThrows === name) throw new Error('net');
    uploads.push({ name, owner, size: blob.size });
    if (opts.noId) return reply(201, { file: {} });
    if (opts.uploadStatus) return reply(opts.uploadStatus, { title: 'Refused', detail: 'no' });
    if (opts.maxBytes && blob.size > opts.maxBytes)
      return reply(413, { detail: 'File too large. Maximum allowed size is 0 MB.' });
    return reply(201, { file: { id: `${opts.idPrefix ?? ''}F${++n}` } });
  };
  return { call, upload, km, uploads, deleted };
}
const file = (key: string, owner: string | null, path = 'b/a.txt', name = 'a.txt'): SrcFile => ({
  key,
  path,
  name,
  owner,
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

  it('removes the stored file again when the key map write fails', async () => {
    const e = engine([], { failKeyMap: true });
    const rep = await go(e, [file('f1', null)]);
    expect(rep.failed).toBe(true);
    expect(e.deleted).toEqual(['/api/storage/F1']);
    expect(rep.notes[0]).toContain('removed again');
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
      expect(await (await bytes('b/a.txt'))!.text()).toBe('AAA');
      const e = engine();
      const rep = await go(e, [file('f1', null, 'b/link.txt'), file('f2', null)]);
      expect(rep.refused[0]).toContain('f1: b/link.txt is not a regular file');
      expect(e.uploads.length).toBe(1);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('sends an S3 object as the form part, through the real upload', async () => {
    let got = '';
    const s3 = Bun.serve({
      port: 0,
      fetch: () => new Response('S3BYTES', { headers: { 'content-length': '7' } }),
    });
    const eng = Bun.serve({
      port: 0,
      async fetch(req) {
        got = await ((await req.formData()).get('file') as File).text();
        return Response.json({ file: { id: 'F1' } }, { status: 201 });
      },
    });
    try {
      const client = new Bun.S3Client({
        bucket: 'bkt',
        endpoint: `http://localhost:${s3.port}`,
        accessKeyId: 'k',
        secretAccessKey: 's',
      });
      const blob = await s3Bytes(client, '')('a.bin');
      const r = await makeUpload(`http://localhost:${eng.port}`, 'K')(blob!, 'a.bin');
      expect(r.status).toBe(201);
      expect(got).toBe('S3BYTES');
    } finally {
      s3.stop(true);
      eng.stop(true);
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

  it('a network failure on the upload refuses that file as unknown outcome and goes on', async () => {
    const e = engine([], { uploadThrows: 'a.txt' });
    const rep = await go(e, [file('f1', null), file('f2', null, 'b/big.bin', 'big.bin')]);
    expect(rep.refused[0]).toContain('f1 (a.txt): upload failed');
    expect(rep.refused[0]).toContain('may be stored');
    expect(rep.copied).toBe(1);
  });

  it('stops on a 201 without a file id, naming the file', async () => {
    const e = engine([], { noId: true });
    const rep = await go(e, [file('f1', null), file('f2', null)]);
    expect(rep.failed).toBe(true);
    expect(rep.notes[0]).toContain('f1 answered 201 without a file id');
    expect(e.uploads.length).toBe(1);
  });

  it('keeps the file when the key map write failed after it committed', async () => {
    const e = engine([], { commitThen500: true });
    const rep = await go(e, [file('f1', null)]);
    expect(e.deleted).toEqual([]);
    expect(rep).toMatchObject({ copied: 1, failed: false });
  });

  it('encodes the file id in the rollback path', async () => {
    const e = engine([], { failKeyMap: true, idPrefix: 'a/' });
    await go(e, [file('f1', null)]);
    expect(e.deleted).toEqual(['/api/storage/a%2FF1']);
  });

  it('reports the engine file id as orphaned when the key map write and the delete both fail', async () => {
    const e = engine([], { kmThrows: true, deleteThrows: true });
    const rep = await go(e, [file('f1', null)]);
    expect(rep.failed).toBe(true);
    expect(rep.notes[0]).toContain('engine file F1 is orphaned');
  });

  it('says what failed on a source error, with its code or class only', () => {
    const dsn = new Error('postgres://u:pw@h/db');
    expect(safeSourceError('x', Object.assign(dsn, { code: '28P01' }))).toBe('x: 28P01');
    expect(safeSourceError('x', new TypeError('postgres://u:pw@h/db'))).toBe('x: TypeError');
  });
});

describe('adopt files: the real upload', () => {
  it('sends the file, its name and owner as multipart with the key and tenant, and waits out a 429', async () => {
    const seen: { auth: string | null; tenant: string | null; owner: unknown; name: string }[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const f = await req.formData();
        seen.push({
          auth: req.headers.get('authorization'),
          tenant: req.headers.get('x-tenant-slug'),
          owner: f.get('owner'),
          name: (f.get('file') as File).name,
        });
        return seen.length === 1
          ? new Response('{}', { status: 429 })
          : Response.json({ file: { id: 'F1' } }, { status: 201 });
      },
    });
    try {
      const up = makeUpload(`http://localhost:${server.port}`, 'K', 'acme', 1);
      const r = await up(Bun.file(join(dir, 'b', 'a.txt')), 'Report.txt', 'E1');
      expect(r.status).toBe(201);
      expect(seen.length).toBe(2);
      expect(seen[1]).toEqual({
        auth: 'Bearer K',
        tenant: 'acme',
        owner: 'E1',
        name: 'Report.txt',
      });
    } finally {
      server.stop(true);
    }
  });

  it('sends a large file in parts, for its owner, and answers a refusal as one', async () => {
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
      const large = new Blob([new Uint8Array(9 * 1024 * 1024)]);
      const up = makeUpload(`http://localhost:${server.port}`, 'K', 'acme', 1);
      const r = await up(large, 'film.mp4', 'E1');
      expect(r.status).toBe(201);
      expect(r.json?.file?.id).toBe('F2');
      expect(meta).toBe(`filename ${btoa('film.mp4')},owner ${btoa('E1')}`);
      expect(seen.map((s) => s.method)).toEqual(['POST', 'PATCH', 'GET']);
      expect(seen.every((s) => s.auth === 'Bearer K' && s.tenant === 'acme')).toBe(true);
      full = true;
      const refused = await up(large, 'film.mp4');
      expect(refused.status).toBe(413);
      expect(refused.text).toContain('Storage quota exceeded');
    } finally {
      server.stop(true);
    }
  });
});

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
          ? new Response('AAA', { headers: { 'content-length': '3' } })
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
      expect(await (await bytes('b/a.txt'))!.text()).toBe('AAA');
      expect(await bytes('b/none.txt')).toBeNull();
      await expect(bytes('../x')).rejects.toThrow('outside');
    } finally {
      server.stop(true);
    }
  });
});
