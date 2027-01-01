import type { HandleFetch } from '@sveltejs/kit/hooks';
import sanitizeHtml from 'sanitize-html';
import { HTML_RULES } from '#lib/ext/content/pages/html-rules.js';
import { useServerSanitizer } from '#lib/ext/content/pages/sanitize.js';
import { i18n } from '#lib/i18n.svelte.js';
import { secondFactorRefused } from '#lib/second-factor.js';

/**
 * There is no DOM here for DOMPurify, so authored HTML goes through the sanitizer
 * the engine publishes it with. Only this module, which no browser loads, has it.
 */
useServerSanitizer((html) => sanitizeHtml(html, HTML_RULES));

/** A public page is rendered here in the base language, which must have been read. */
export const init = () => i18n.ready;

/**
 * A server-side `load` that calls the engine API on this origin is answered by
 * the engine in-process (ADR 0005), with the visitor's own credentials, rather
 * than over the network back to the public URL.
 *
 * A session the engine refuses for want of a second factor (ADR 0087) sees the
 * public site as a visitor does; the workspace asks it for the factor.
 */
export const handleFetch: HandleFetch = async ({ event, request, fetch }) => {
  const url = new URL(request.url);
  if (
    event.platform?.engineFetch &&
    url.origin === event.url.origin &&
    /^\/(api|ext)\//.test(url.pathname)
  ) {
    const res = await event.platform.engineFetch(request);
    if (request.method !== 'GET' || !(await secondFactorRefused(res))) return res;
    const asVisitor = new Headers(request.headers);
    asVisitor.delete('cookie');
    return event.platform.engineFetch(new Request(request.url, { headers: asVisitor }));
  }
  return fetch(request);
};
