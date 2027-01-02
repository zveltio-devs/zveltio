/** What the workspace keeps in the browser for when there is no connection (ADR 0006 §6). */

/** The engine's answers: the person's own data. */
export const ANSWERS = 'zveltio-answers';
/** The App's own files, one cache for each build. */
export const SHELL_PREFIX = 'zveltio-shell-';

/**
 * Go to a page of the workspace by a full load. A browser hands the worker only
 * the pages that were loaded under its scope: one reached from the sign-in page
 * without a load was never the worker's, and nothing it read was kept.
 */
export const openWorkspace = (path: string): void => window.location.assign(path);

/**
 * Start the worker that opens the workspace without a connection, for `/app` only.
 * On the first visit it takes the page over after the page has read its data, so
 * `readAgain` asks for that once more, for the worker to keep.
 */
export function keepWorkspace(readAgain: () => unknown): void {
  if (import.meta.env.DEV || !('serviceWorker' in navigator)) return;
  if (!navigator.serviceWorker.controller)
    navigator.serviceWorker.addEventListener('controllerchange', () => void readAgain(), {
      once: true,
    });
  // Refused in a private window or over plain http: the workspace works as before.
  navigator.serviceWorker.register('/service-worker.js', { scope: '/app' }).catch(() => {});
}

/** Delete the kept answers: the next person at this browser must not find them. */
export async function forgetWorkspace(): Promise<void> {
  if (typeof caches !== 'undefined') await caches.delete(ANSWERS).catch(() => {});
}
