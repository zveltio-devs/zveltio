/**
 * The workspace without a connection (ADR 0006 §6). It opens, and shows the
 * records it showed last.
 *
 * Its scope is `/app`: a public page is never kept, nor what it reads. With a
 * connection every page and every read still comes from the engine, so nobody
 * is shown an old answer while a new one can be had. `forgetWorkspace` in
 * `#lib/offline.ts` deletes the answers when the person signs out or changes
 * unit, and so does this worker when the engine says the session has ended.
 */
import { immutable } from '$app/manifest';
import { self } from '$app/service-worker';
import { version } from '$app/env';
import { ANSWERS, SHELL_PREFIX } from '#lib/offline.js';
import { answerKey, inWorkspace, keepsAnswer } from './rules.js';

const SHELL = `${SHELL_PREFIX}${version}`;
/**
 * The document every page of the workspace starts from. Not a rendered page:
 * those name their files relative to their own address.
 */
const PAGE = '/index.html';
/** Kept answers, the oldest leaving first. */
const MAX_ANSWERS = 300;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL)
      .then((shell) => shell.addAll([...immutable.map((f) => f.path), PAGE]))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys())
        if (name.startsWith(SHELL_PREFIX) && name !== SHELL) await caches.delete(name);
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    if (inWorkspace(url.pathname)) event.respondWith(page(request));
  } else if (url.pathname.startsWith('/_app/immutable/')) {
    event.respondWith(file(request));
  } else if (/^\/(api|ext)\//.test(url.pathname) && !isStream(request)) {
    event.respondWith(answer(request, url, event));
  }
});

/** Events have no end: a copy of one would never finish. */
const isStream = (request: Request) =>
  request.headers.get('accept')?.includes('text/event-stream') ?? false;

async function page(request: Request): Promise<Response> {
  try {
    return await fetch(request);
  } catch (err) {
    const kept = await caches.match(PAGE, { cacheName: SHELL });
    if (kept) return kept;
    throw err;
  }
}

/** Files named by their content: the kept copy is the file. */
async function file(request: Request): Promise<Response> {
  return (await caches.match(request.url, { cacheName: SHELL })) ?? fetch(request);
}

async function answer(request: Request, url: URL, event: FetchEvent): Promise<Response> {
  const key = answerKey(request.url, request.headers);
  try {
    const res = await fetch(request);
    if (url.pathname === '/api/me' && res.status === 401) event.waitUntil(caches.delete(ANSWERS));
    else if (keepsAnswer(request.method, url.pathname, res)) {
      event.waitUntil(keep(key, res.clone(), event.clientId));
    }
    return res;
  } catch (err) {
    const kept = await caches.match(key, { cacheName: ANSWERS });
    if (kept) return kept;
    throw err;
  }
}

async function keep(key: string, res: Response, clientId: string): Promise<void> {
  // The scope is a prefix, so a public page at `/apple` is under it too.
  const client = await self.clients.get(clientId);
  if (!client || !inWorkspace(new URL(client.url).pathname)) return;
  const answers = await caches.open(ANSWERS);
  await answers.delete(key);
  await answers.put(key, res);
  const keys = await answers.keys();
  for (const old of keys.slice(0, Math.max(0, keys.length - MAX_ANSWERS)))
    await answers.delete(old);
}
