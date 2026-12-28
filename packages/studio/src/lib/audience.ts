/**
 * Who Studio is for (ADR 0006). Someone who administers nothing works in the
 * App: Studio sends them there, except to their account page and to the screens
 * the App does not have. What decides access is the engine, on every call; this
 * only keeps people off screens that would refuse them.
 */
import type { View } from '@zveltio/sdk/view';
import { appPath, type ExtensionMeta, findPage, menuPage } from '@zveltio/ui/view/pages';
import { api, currentTenantSlug, setCurrentTenantSlug } from './api.js';
import { auth } from './auth.svelte.js';
import { codeScreen } from './code-screens.js';
import { extensions, initExtensions } from './extensions.svelte.js';
import { buildExtensionNav, buildNavModel } from './nav-model.js';

/** Studio's own screens everyone keeps: the App has no passkeys and no CLI confirmation. */
const FOR_EVERYONE = new Set(['account', 'cli-sign-in']);

/** Whether the engine lets the caller administer a unit; any answer but a 403 counts as yes. */
async function administersUnit(slug: string | null): Promise<boolean> {
  try {
    const headers: Record<string, string> = slug ? { 'x-tenant-slug': slug } : {};
    // The smallest read behind the unit administrator's gate.
    const res = await api.fetch('/api/api-keys?limit=1', { headers });
    return res.status !== 403;
  } catch {
    return true;
  }
}

/** The current unit, or another of theirs: Studio is where they switch to it. */
async function administersAny(): Promise<boolean> {
  if (await administersUnit(currentTenantSlug())) return true;
  const { tenants } = await api
    .get<{ tenants?: { slug: string }[] }>('/api/tenants/me')
    .catch(() => ({ tenants: [] }));
  const others = (tenants ?? []).map((t) => t.slug).filter((s) => s !== currentTenantSlug());
  const yes = (await Promise.all(others.map(administersUnit))).includes(true);
  // Their only unit, and not the one the engine answers from: with nothing to
  // choose from there is no switcher, and every screen showed another unit's refusals.
  if (yes && tenants?.length === 1) setCurrentTenantSlug(others[0] ?? null);
  return yes;
}

/**
 * Whether the engine lets the caller administer the installation from where they
 * stand: its schema, accounts and rules are not a unit administrator's. Any
 * answer but a 403 counts as yes.
 */
async function administersInstance(): Promise<boolean> {
  try {
    return (await api.fetch('/api/users?limit=1')).status !== 403;
  } catch {
    return true;
  }
}

let known: { user: string; administers: boolean; instance: boolean } | null = null;

/**
 * Whether the signed-in person administers any unit, and whether the whole
 * installation; asked once per person (changing the unit reloads Studio).
 */
export async function administers(): Promise<{ administers: boolean; instance: boolean }> {
  const user = (auth.user as { id?: string } | null)?.id ?? '';
  if (known?.user !== user) {
    const yes = await administersAny();
    // The menu below is read off what this person may use, not the one before.
    if (!yes) await initExtensions();
    known = { user, administers: yes, instance: yes && (await administersInstance()) };
  }
  return known;
}

/** Whether the person can use a page the App lacks, or has as a plain form where Studio ships a screen. */
function needsStudio(meta: ExtensionMeta): boolean {
  const pages = meta.studio?.pages?.filter(
    (p) => !appPath(p) || codeScreen(meta.name, (p.schema as View | undefined)?.id),
  );
  return !!menuPage({ ...meta, studio: { pages } }, extensions.mayRead, extensions.mayRun);
}

/**
 * Where Studio sends someone who administers nothing and asks for `slug`, a
 * path inside Studio; `null` when they may have it. Their first menu entry when
 * they have a screen only Studio draws, else the App.
 */
export function elsewhere(slug: string): string | null {
  const active = extensions.meta.filter((x) => extensions.isActive(x.name));
  if (FOR_EVERYONE.has(slug) || findPage(active, slug, '/admin/')) return null;
  // A page that is code has no schema, so `findPage` passes over it.
  if (active.some((x) => x.studio?.pages?.some((p) => p.path === `/admin/${slug}`))) return null;
  if (!active.some(needsStudio)) return '/app';
  const first = buildExtensionNav(extensions)[0] ?? buildNavModel(extensions, false)[0]?.items[0];
  return first?.href ?? '/app';
}
