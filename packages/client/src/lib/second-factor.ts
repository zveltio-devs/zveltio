import { afterSignIn } from './guards.js';

export const SECOND_FACTOR_PAGE = '/auth/second-factor';

/** Did the engine refuse a session without the second factor it demands (ADR 0087)? */
export async function secondFactorRefused(res: Response): Promise<boolean> {
  if (res.status !== 403) return false;
  const body = (await res
    .clone()
    .json()
    .catch(() => null)) as { code?: unknown } | null;
  return (
    body?.code === 'second_factor_required' || body?.code === 'second_factor_enrollment_required'
  );
}

/**
 * Take the person to the page where they add or confirm the second factor, and
 * back afterwards, whichever request met the refusal: the SDK, better-auth's
 * client, a page's load. All of them send through `window.fetch`, SvelteKit's
 * own included, so it is told once here. The page is left, so no caller gets an
 * answer: a guard would read this 403 as "not signed in" and loop.
 */
export function watchSecondFactor(win: Window & typeof globalThis = window): void {
  const send = win.fetch;
  win.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await send.call(win, input, init);
    const { pathname, search, href } = win.location;
    if (pathname === SECOND_FACTOR_PAGE || !(await secondFactorRefused(res))) return res;
    const back = pathname.startsWith('/auth/') ? afterSignIn(new URL(href)) : pathname + search;
    win.location.assign(`${SECOND_FACTOR_PAGE}?returnTo=${encodeURIComponent(back)}`);
    return new Promise<never>(() => {});
  }) as typeof fetch;
}
