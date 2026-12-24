/**
 * `storage/cloud`'s `FileUpload`: a small file in one request, a large one in
 * parts, and a refusal the person can read. It sent every file whole and wrote a
 * failure to the console alone.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import FileUpload from './ext/storage/cloud/FileUpload.svelte';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

function engine(answer: (call: string, init: RequestInit) => Response) {
  const calls: string[] = [];
  globalThis.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
    const call = `${init.method} ${url}`;
    calls.push(call);
    return answer(call, init);
  }) as never;
  return calls;
}

const input = () => screen.getByLabelText(/click or drag/i);

it('sends a small file in one request, to the engine it is given', async () => {
  const calls = engine(() => json({ file: { id: 'f1', url: '/signed' } }, 201));
  const onUploaded = vi.fn();
  render(FileUpload, { engineUrl: 'https://api.test', folderId: 'd1', onUploaded });
  await fireEvent.change(input(), { target: { files: [new File(['x'], 'a.txt')] } });
  await waitFor(() => expect(onUploaded).toHaveBeenCalledWith({ id: 'f1', url: '/signed' }));
  expect(calls).toEqual(['POST https://api.test/api/storage/upload']);
});

it('sends a large dropped file in parts and hands over a URL', async () => {
  const calls = engine((call, init) => {
    if (call.startsWith('POST'))
      return new Response(null, { status: 201, headers: { location: '/api/storage/uploads/u1' } });
    if (call.startsWith('PATCH')) {
      const end = Number(new Headers(init.headers).get('upload-offset')) + (init.body as Blob).size;
      return new Response(null, { status: 204, headers: { 'upload-offset': String(end) } });
    }
    return call.endsWith('/signed-url') ? json({ url: '/signed' }) : json({ file: { id: 'u1' } });
  });
  const onUploaded = vi.fn();
  render(FileUpload, { onUploaded });
  const large = new File([new Uint8Array(17 * 1024 * 1024)], 'film.mp4');
  await fireEvent.drop(input().closest('label')!, { dataTransfer: { files: [large] } });
  await waitFor(() => expect(onUploaded).toHaveBeenCalledWith({ id: 'u1', url: '/signed' }));
  const at = window.location.origin;
  expect(calls).toEqual([
    `POST ${at}/api/storage/uploads`,
    `PATCH ${at}/api/storage/uploads/u1`,
    `PATCH ${at}/api/storage/uploads/u1`,
    `GET ${at}/api/storage/u1`,
    `GET ${at}/api/storage/u1/signed-url`,
  ]);
});

it('says why the engine refused a file', async () => {
  engine(() =>
    json(
      { code: 'payload_too_large', title: 'Payload Too Large', detail: 'Storage quota exceeded' },
      413,
    ),
  );
  render(FileUpload, {});
  await fireEvent.change(input(), { target: { files: [new File(['x'], 'a.txt')] } });
  expect((await screen.findByRole('alert')).textContent).toBe('Storage quota exceeded');
});
