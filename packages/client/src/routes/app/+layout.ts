import { error } from '@sveltejs/kit';
import type { LayoutLoad } from './$types';
import { requireUser } from '#lib/guards.js';
import { m } from '#lib/i18n.svelte.js';
import { loadLook } from '#lib/site-look.js';
import { knowCollections, readWaiting } from '#lib/offline-writes.svelte.js';
import { enterUnit, heldUnit, namedTenant, workspaceFetch } from '#lib/tenant.js';
import { ownWorkspace } from '#lib/workspace-owner.js';
import { initZveltio, sync } from '#lib/zveltio.js';

const ENGINE_URL: string =
  import.meta.env.PUBLIC_ENGINE_URL ||
  (typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000');

/** One collection as `GET /api/data` lists it: what the caller may read and see. */
export interface WorkspaceCollection {
  name: string;
  display_name: string | null;
  singular_name: string | null;
  icon: string | null;
  translations?: unknown;
  /** Its records live in another system. */
  source_type?: 'virtual';
  fields: Array<{
    name: string;
    type: string;
    label: string | null;
    description: string | null;
    required: boolean;
    options: Record<string, unknown> | null;
    translations?: unknown;
    readonly?: boolean;
  }>;
  /** What the caller may write but never read back. */
  write_only_fields?: Array<{
    name: string;
    type: string;
    label: string | null;
    description: string | null;
    required: boolean;
    translations?: unknown;
  }>;
}

// The workspace is an SPA and is never indexed (ADR 0006 §3).
export const ssr = false;

/**
 * The workspace (ADR 0006): every signed-in user, and the navigation the engine
 * answers for them — `GET /api/data` lists only the collections they may read,
 * with only the fields they may see. Runs in the browser; see `#lib/guards.ts`.
 */
export const load: LayoutLoad = async ({ fetch: send, url, untrack, parent }) => {
  // First: everything below is asked in the unit it settles.
  const own = await enterUnit(send).catch(() => null);
  const fetch = workspaceFetch(send);
  // Untracked: the guard reads the URL only for its `returnTo`, and tracking it
  // re-ran this load — `/api/me` and `/api/data` again — on every navigation.
  const { user } = await requireUser(
    fetch,
    untrack(() => new URL(url)),
  );
  if (!own) error(503, m['app.units_failed']());
  // Before anything is drawn or synced. Asked again, so that the worker keeps
  // these two for the person now here: without them the workspace does not open
  // without a connection.
  if (await ownWorkspace(user.id))
    for (const path of ['/api/tenants/me', '/api/me'])
      await fetch(`${ENGINE_URL}${path}`, { credentials: 'include' }).catch(() => {});
  // What waits for a unit this person is no longer in goes to no other one.
  const held = heldUnit();
  if (held && held !== own.unit?.slug) await sync.clearLocalData().catch(() => {});
  // Before the pages read: they show what waits to be sent over the engine's answer.
  await initZveltio().catch(() => {});
  await readWaiting();
  // A failed list is not an empty one: the shell still renders, but says the
  // list could not be loaded, and a collection URL answers 503, not 404.
  let collections: WorkspaceCollection[] = [];
  let collectionsFailed = false;
  try {
    const res = await fetch(`${ENGINE_URL}/api/data`, { credentials: 'include' });
    if (res.ok)
      collections = ((await res.json()) as { collections: WorkspaceCollection[] }).collections;
    else collectionsFailed = true;
  } catch {
    collectionsFailed = true;
  }
  knowCollections(collections);
  // The root layout has the address's look; a unit named here has its own.
  const { theme, tokens, dates } = await (namedTenant() ? loadLook(fetch) : parent());
  return {
    user,
    ...own,
    collections,
    collectionsFailed,
    engineUrl: ENGINE_URL,
    theme,
    tokens,
    dates,
  };
};
