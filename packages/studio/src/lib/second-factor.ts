import { resolve } from '$app/paths';

/**
 * Take the person to the page where they add or confirm the second factor the
 * instance demands (ADR 0087), and back here afterwards. False on that page
 * itself, whose own refusals are its to show.
 *
 * A document load, not `goto`: it ends whatever this page was still loading, and
 * works before the router has started.
 */
export function leaveForSecondFactor(): boolean {
  const page = resolve('second-factor');
  const { pathname, search } = window.location;
  if (pathname === page) return false;
  // From a sign-in page, on to where that one was going.
  const from = /\/login\/?$/.test(pathname)
    ? new URLSearchParams(search).get('redirect')
    : pathname + search;
  window.location.assign(from ? `${page}?${new URLSearchParams({ redirect: from })}` : page);
  return true;
}
