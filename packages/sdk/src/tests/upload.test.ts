/** `uploadInParts`: what it does when requests are lost, refused or told to wait. */

import { describe, expect, it } from 'bun:test';
import { createZveltioClient } from '../client.js';
import { UPLOAD_PART_BYTES, uploadInParts } from '../upload/index.js';

const MB = 1024 * 1024;
const SIZE = 20 * MB;
const blob = new Blob([new Uint8Array(SIZE).map((_, i) => (i >> 12) & 0xff)]);

/** An engine that keeps whole parts, and does `faults[n]` to the n-th PATCH instead. */
function engine(faults: Record<number, (keep: () => Promise<void>) => Promise<Response> | never>) {
  let kept: Uint8Array = new Uint8Array();
  let patches = 0;
  const log: string[] = [];
  const problem = (status: number, headers = {}) =>
    new Response(JSON.stringify({ code: 'x', title: 'X', status, detail: `no ${status}` }), {
      status,
      headers: { 'content-type': 'application/problem+json', ...headers },
    });
  const send = async (
    path: string,
    init: { method: string; headers: Record<string, string>; body?: unknown },
  ) => {
    log.push(init.method);
    if (init.method === 'POST')
      return new Response(null, {
        status: 201,
        headers: { location: '/api/storage/uploads/u1' },
      });
    if (init.method === 'HEAD')
      return new Response(null, {
        headers: { 'upload-offset': String(kept.length), 'upload-length': String(SIZE) },
      });
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    if (init.method === 'GET') return Response.json({ file: { id: path.split('/').pop() } });
    if (Number(init.headers['Upload-Offset']) !== kept.length) return problem(409);
    const body = new Uint8Array(await (init.body as Blob).arrayBuffer());
    const keep = async (n = body.length) => {
      kept = new Uint8Array(await new Blob([kept, body.slice(0, n)] as never).arrayBuffer());
    };
    const fault = faults[patches++];
    if (fault) return fault(() => keep(UPLOAD_PART_BYTES));
    await keep();
    return new Response(null, { status: 204, headers: { 'upload-offset': String(kept.length) } });
  };
  return { send, log, problem, kept: () => kept };
}

describe('uploadInParts', () => {
  it('goes on from what the engine kept when the connection drops', async () => {
    const e = engine({
      0: async (keep) => {
        await keep();
        throw new TypeError('network');
      },
      1: async () => e.problem(423),
    });
    const seen: number[] = [];
    const out = await uploadInParts(e.send, blob, {
      name: 'f.bin',
      retryMs: 1,
      onProgress: (n) => seen.push(n),
    });
    expect(out.file.id).toBe('u1');
    expect(Buffer.compare(e.kept(), new Uint8Array(await blob.arrayBuffer()))).toBe(0);
    expect(e.log).toEqual(['POST', 'PATCH', 'HEAD', 'PATCH', 'HEAD', 'PATCH', 'GET']);
    expect(seen).toEqual([SIZE]);
  });

  it('keeps the query of the address the engine gave, on every step', async () => {
    const e = engine({});
    const query = '?tenant_id=t1&collection=plans';
    const paths: string[] = [];
    await uploadInParts(
      async (path, init) => {
        paths.push(`${init.method} ${path}`);
        if (init.method !== 'POST') return e.send(path, init);
        return new Response(null, {
          status: 201,
          headers: { location: `/api/storage/uploads/u1${query}` },
        });
      },
      blob,
      { name: 'f', tenantId: 't1', collection: 'plans' },
    );
    expect(paths.at(-2)).toBe(`PATCH /api/storage/uploads/u1${query}`);
    expect(paths.at(-1)).toBe(`GET /api/storage/u1${query}`);
  });

  it('gives up on a refusal, with the engine’s reason, and removes the upload', async () => {
    const e = engine({ 0: async () => e.problem(403) });
    await expect(uploadInParts(e.send, blob, { name: 'f' })).rejects.toThrow('no 403');
    expect(e.log).toEqual(['POST', 'PATCH', 'DELETE']);
  });

  it('gives up in the end when nothing gets through, and when it is told to', async () => {
    const down = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [i, async () => e.problem(502)]),
    );
    const e = engine(down);
    await expect(uploadInParts(e.send, blob, { name: 'f', retryMs: 0 })).rejects.toThrow('no 502');
    expect(e.log.at(-1)).toBe('DELETE');

    const stop = new AbortController();
    const e2 = engine({
      0: async () => {
        stop.abort(new Error('changed my mind'));
        return e2.problem(502);
      },
    });
    await expect(uploadInParts(e2.send, blob, { name: 'f', signal: stop.signal })).rejects.toThrow(
      'changed my mind',
    );
    expect(e2.log).toEqual(['POST', 'PATCH', 'DELETE']);
  });

  it('is what client.storage.upload does for a large file, and only for one', async () => {
    const e = engine({});
    const asked: { path: string; headers: Headers }[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        asked.push({ path: `${req.method} ${path}`, headers: req.headers });
        if (path === '/api/storage/upload') return Response.json({ file: { id: 'whole' } });
        const headers = { 'Upload-Offset': req.headers.get('upload-offset') ?? '' };
        return e.send(path, { method: req.method, headers, body: await req.blob() });
      },
    });
    try {
      const client = createZveltioClient({ baseUrl: server.url.origin, apiKey: 'K' });
      const large = await client.storage.upload(new File([blob], 'poză.bin'), 'f1', {
        tenantId: 't1',
      });
      expect(large.file.id).toBe('u1');
      const open = asked[0]!.headers;
      expect(open.get('x-api-key')).toBe('K');
      expect(open.get('upload-length')).toBe(String(SIZE));
      const meta = Object.fromEntries(
        open
          .get('upload-metadata')!
          .split(',')
          .map((p) => p.split(' '))
          .map(([k, v]) => [k, Buffer.from(v!, 'base64').toString()]),
      );
      expect(meta).toEqual({ filename: 'poză.bin', folder_id: 'f1', tenant_id: 't1' });
      expect(asked.find((a) => a.path.startsWith('PATCH'))!.headers.get('content-type')).toBe(
        'application/offset+octet-stream',
      );
      expect((await client.storage.upload(new File(['x'], 'x.txt'))).file.id).toBe('whole');
      const svg = new File([blob], 'map.svg');
      expect((await client.storage.upload(svg)).file.id).toBe('whole');
    } finally {
      server.stop(true);
    }
  });
});
