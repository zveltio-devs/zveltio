import { ZveltioClient } from '@zveltio/sdk';
import { SyncManager } from '@zveltio/sdk';
import { stepUp } from './step-up.svelte.js';
import { namedTenant } from './tenant.js';

export const ENGINE_URL: string =
  import.meta.env.PUBLIC_ENGINE_URL ||
  (typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000');

// A step-up the engine asks for opens the dialog; a cancel rejects the call.
export const client = new ZveltioClient({
  baseUrl: ENGINE_URL,
  onStepUpRequired: (action) => stepUp.token(action),
  tenant: namedTenant,
});

export const sync = new SyncManager(client, {
  syncInterval: 5000,
  maxRetries: 5,
  onConflict: (_local, server) => server, // Server wins by default
});

let started: Promise<void> | null = null;

/** Start the sync and its socket, once, when the workspace has its unit. */
export function initZveltio(): Promise<void> {
  started ??= sync.start(ENGINE_URL);
  return started;
}
