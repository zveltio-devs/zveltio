/** What the workspace's service worker keeps, apart from the worker so that it can be tested. */

/** The workspace, and no public page beside it (`/app` and below, never `/apple`). */
export const inWorkspace = (path: string): boolean => /^\/app(\/|$)/.test(path);

/**
 * Whether an answer to a workspace page may be kept for when there is no
 * connection: a read of the engine that was answered. Never who is signed in
 * (`/api/auth`), a list of keys, or an answer the engine marks `no-store`.
 */
export function keepsAnswer(method: string, path: string, res: Response): boolean {
  // A refusal is an answer too: a page that was told "not yours" draws without it.
  if (method !== 'GET' || ![200, 403, 404].includes(res.status)) return false;
  if (!/^\/(api|ext)\//.test(path)) return false;
  if (/^\/api\/(auth|admin|api-keys|me\/api-keys)(\/|$)/.test(path)) return false;
  if (/\bno-store\b/i.test(res.headers.get('cache-control') ?? '')) return false;
  return /^application\/([\w.-]+\+)?json\b/i.test(res.headers.get('content-type') ?? '');
}

/**
 * The name an answer is kept under. The unit is part of it: the same address
 * answers other records in another unit, and the request says which in a header
 * that `Cache` does not look at.
 */
export function answerKey(url: string, headers: Headers): string {
  const key = new URL(url);
  const unit = headers.get('x-tenant-slug');
  if (unit) key.searchParams.set('__unit', unit);
  return key.href;
}
