/**
 * What this process does (DR-22, owner 2026-12-05): `ZVELTIO_ROLE=all|api|worker`.
 *
 *  - `all` (default): everything, as before.
 *  - `api`: serves HTTP and can enqueue jobs; consumes none, runs no scheduler.
 *  - `worker`: consumes jobs and runs the schedulers; HTTP answers health probes only.
 *
 * Read from the environment on every call (a string compare), so a test can
 * flip it; an unknown value throws, which at boot refuses to start.
 */
export type EngineRole = 'all' | 'api' | 'worker';

export function parseEngineRole(raw: string | undefined): EngineRole {
  const v = (raw ?? '').trim();
  if (v === '') return 'all';
  if (v === 'all' || v === 'api' || v === 'worker') return v;
  throw new Error(`ZVELTIO_ROLE="${raw}" is not one of all, api, worker.`);
}

export const engineRole = (): EngineRole => parseEngineRole(process.env.ZVELTIO_ROLE);

/** Whether this process consumes jobs and runs schedulers (`all` and `worker`). */
export const runsBackgroundWork = (): boolean => engineRole() !== 'api';
