/** What the workspace keeps in the browser for when there is no connection (ADR 0006 §6). */

/** The engine's answers: the person's own data. */
export const ANSWERS = 'zveltio-answers';
/** The App's own files, one cache for each build. */
export const SHELL_PREFIX = 'zveltio-shell-';

/** Start the worker that opens the workspace without a connection, for `/app` only. */
export function keepWorkspace(): void {
  if (import.meta.env.DEV || !('serviceWorker' in navigator)) return;
  // Refused in a private window or over plain http: the workspace works as before.
  navigator.serviceWorker.register('/service-worker.js', { scope: '/app' }).catch(() => {});
}

/** Delete the kept answers: the next person at this browser must not find them. */
export async function forgetWorkspace(): Promise<void> {
  if (typeof caches !== 'undefined') await caches.delete(ANSWERS).catch(() => {});
}
