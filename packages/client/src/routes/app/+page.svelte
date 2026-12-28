<script lang="ts">
import { dateTimeText } from '@zveltio/ui/dates';
import { localized } from '@zveltio/ui/fields';
import { homePages } from '@zveltio/ui/view/pages';
import ViewPage from '@zveltio/ui/view/ViewPage.svelte';
import { extensions } from '#lib/extensions.svelte.js';
import { i18n, m } from '#lib/i18n.svelte.js';
import { workspaceFetch } from '#lib/tenant.js';
import { labelText } from '#lib/view-host.svelte.js';
/**
 * Employee dashboard — the signed-in user's personalised home in the client app.
 *
 * Data comes from the engine's own routes (ADR 0065): the user's layout row in
 * `dashboard_layouts` (data API, owner-only), the public settings, `/health` and
 * the tenant overview. The overview answers only the tenant's administrator, so a
 * 403 hides the admin widgets: the engine's rule is the visibility rule. The
 * figures are the extensions' own views, the pages they mark `home`.
 */
import {
  Users,
  Database,
  Activity,
  ShieldCheck,
  Lock,
  ScrollText,
  Server,
  HardDriveDownload,
  CircleCheck,
  TriangleAlert,
  SlidersHorizontal,
  RotateCcw,
} from '@lucide/svelte';
import type { PageData } from './$types';
import type { Layout } from './+page.js';

let { data }: { data: PageData } = $props();

type AuditRow = {
  event_type?: string;
  resource_type?: string;
  resource_id?: string;
  created_at: string;
};
type WidgetData = {
  welcome?: { organization?: string };
  health?: { ok?: boolean };
  people?: { total?: number; admins?: number };
  data?: { records_estimate?: number | null; collections?: number };
  activity?: { today?: number; recent?: AuditRow[] };
  trust?: { encryption?: boolean; last_backup?: string | null };
};
type Dashboard = {
  widgets: string[];
  available: string[];
  personalized: boolean;
  catalog: Array<{ id: string; removable: boolean }>;
  data: WidgetData;
};

/** Catalog order is display order; `welcome` cannot be hidden; `admin` ones need the overview. */
const CATALOG = [
  { id: 'welcome', removable: false, admin: false },
  { id: 'health', removable: true, admin: true },
  { id: 'people', removable: true, admin: true },
  { id: 'data', removable: true, admin: true },
  { id: 'activity', removable: true, admin: true },
  { id: 'trust', removable: true, admin: false },
];

/** Each extension's figures: a widget named by its page's address. */
const figures = $derived.by(() => {
  const readable = new Set(data.collections.map((c) => c.name));
  return homePages(
    extensions.list ?? [],
    (c) => readable.has(c),
    (a) => extensions.run.has(a),
  );
});

const LABELS: Record<string, () => string> = {
  welcome: () => m['dash.widget_welcome'](),
  health: () => m['dash.widget_health'](),
  people: () => m['dash.widget_people'](),
  data: () => m['dash.widget_data'](),
  activity: () => m['dash.widget_activity'](),
  trust: () => m['dash.widget_trust'](),
};

/**
 * The layout row is owned locally because a save replaces it. Re-seeded when the
 * loader hands fresh `data` (navigating back reuses the component).
 */
let layout = $state<Layout | null>(null);
$effect(() => {
  layout = data.layout;
});
const dash = $derived.by<Dashboard | null>(() => {
  if (!data.loaded) return null;
  const ov = data.overview;
  const catalog = [
    CATALOG[0],
    ...figures.map((f) => ({ id: f.page.path, removable: true, admin: false })),
    ...CATALOG.slice(1),
  ];
  const visible = catalog.filter((w) => !w.admin || ov);
  const chosen = layout?.widgets;
  const widgets = visible
    .filter((w) => !w.removable || !Array.isArray(chosen) || chosen.includes(w.id))
    .map((w) => w.id);
  return {
    widgets,
    available: visible.map((w) => w.id),
    personalized: Array.isArray(chosen),
    catalog: catalog.map(({ id, removable }) => ({ id, removable })),
    data: {
      welcome: data.organization ? { organization: data.organization } : undefined,
      health: { ok: data.healthOk },
      people: ov?.members,
      data: ov?.data,
      activity: ov?.activity,
      trust: ov ? { encryption: ov.encryption, last_backup: ov.last_backup } : undefined,
    },
  };
});
let editing = $state(false);
let saving = $state(false);
let saveError = $state<string | null>(null);
let draft = $state<Record<string, boolean>>({});

const nf = $derived(new Intl.NumberFormat(i18n.locale));
const fmtNum = (n: number | null | undefined) => nf.format(n ?? 0);
const fmtDateTime = (v: string | null | undefined) =>
  dateTimeText(v, { ...data.dates, locale: i18n.locale });

/** Save the caller's own row: PATCH it, or create it (`widgets: null` resets to the default). */
async function mutate(widgets: string[] | null) {
  saving = true;
  try {
    const api = `${data.engineUrl}/api/data/dashboard_layouts`;
    const res = layout
      ? await workspaceFetch(fetch)(`${api}/${encodeURIComponent(layout.id)}`, {
          method: 'PATCH',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ widgets }),
        })
      : widgets === null
        ? null
        : await workspaceFetch(fetch)(api, {
            method: 'POST',
            credentials: 'include',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ scope: 'user', owner: data.user?.id, widgets }),
          });
    if (res && !res.ok) {
      // Leaving the editor open is the whole point: it closed on failure too,
      // so a rejected layout change looked exactly like a saved one.
      saveError = m['dash.save_failed']({ status: res.status });
      return;
    }
    if (res) layout = { id: layout?.id ?? ((await res.json()) as { id: string }).id, widgets };
    saveError = null;
    editing = false;
  } finally {
    saving = false;
  }
}

function startEditing() {
  if (!dash) return;
  const shown = new Set(dash.widgets);
  // A widget the caller cannot see stays chosen: it must survive a save made before they could.
  const hidden = (id: string) => !dash!.available.includes(id);
  draft = Object.fromEntries(dash.catalog.map((w) => [w.id, shown.has(w.id) || hidden(w.id)]));
  editing = true;
}
const saveEditing = () => dash && mutate(dash.catalog.filter((w) => draft[w.id]).map((w) => w.id));

function describe(e: AuditRow): string {
  const verb = String(e.event_type ?? '')
    .replace(/[._]/g, ' ')
    .replace(/\b\w/g, (m) => m.toUpperCase());
  return (
    verb +
    (e.resource_type ? ` — ${e.resource_type}${e.resource_id ? ` ${e.resource_id}` : ''}` : '')
  );
}

const greeting = (name: string) => {
  const h = new Date().getHours();
  const key = h < 12 ? 'dash.good_morning' : h < 18 ? 'dash.good_afternoon' : 'dash.good_evening';
  return m[key]({ name });
};
const orgName = $derived(dash?.data?.welcome?.organization ?? m['dash.your_org']());
const choosable = $derived(
  dash
    ? dash.catalog.filter((w) => dash!.widgets.includes(w.id) || dash!.available.includes(w.id))
    : [],
);
const labelOf = (id: string) =>
  LABELS[id]?.() ?? labelText(figures.find((f) => f.page.path === id)?.page.label ?? id);
const has = (id: string) => !!dash?.widgets.includes(id);
</script>

<svelte:head><title>{data.theme?.app_name || import.meta.env.PUBLIC_APP_NAME || 'Zveltio'}</title></svelte:head>

<div class="max-w-5xl mx-auto space-y-6">
  <div class="flex items-start justify-between gap-4">
    <div>
      <h1 class="text-2xl font-bold">{greeting(data.user?.name ?? '')}</h1>
      <p class="text-base-content/60 text-sm">{m['dash.subtitle']({ org: orgName })}</p>
    </div>
    {#if dash && data.canPersonalize && !editing}
      <button class="btn btn-sm btn-ghost gap-2" onclick={startEditing}>
        <SlidersHorizontal size={16} /> {m['dash.personalize']()}
      </button>
    {/if}
  </div>

  {#if !dash}
    <div class="alert alert-warning">{m['dash.load_failed']()}</div>
  {:else if editing}
    <div class="card bg-base-200 border border-base-300">
      <div class="card-body p-5 space-y-3">
        <h2 class="font-semibold flex items-center gap-2"><SlidersHorizontal size={16} /> {m['dash.personalize_title']()}</h2>
        <p class="text-sm text-base-content/60">{m['dash.personalize_hint']()}</p>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {#each choosable as w (w.id)}
            <label class="flex items-center gap-3 p-2 rounded hover:bg-base-300/40 cursor-pointer">
              <input type="checkbox" class="checkbox checkbox-sm checkbox-primary" bind:checked={draft[w.id]} disabled={!w.removable} />
              <span class="text-sm">{labelOf(w.id)}</span>
              {#if !w.removable}<span class="badge badge-ghost badge-xs">{m['dash.always_on']()}</span>{/if}
            </label>
          {/each}
        </div>
        <div class="flex items-center justify-between pt-2">
          <button class="btn btn-ghost btn-sm gap-2" onclick={() => mutate(null)} disabled={saving}>
            <RotateCcw size={14} /> {m['dash.reset']()}
          </button>
          <div class="flex gap-2">
            {#if saveError}<span class="text-error text-sm mr-auto">{saveError}</span>{/if}
            <button class="btn btn-ghost btn-sm" onclick={() => (editing = false)} disabled={saving}>{m['common.cancel']()}</button>
            <button class="btn btn-primary btn-sm" onclick={saveEditing} disabled={saving}>{saving ? m['common.saving']() : m['common.save']()}</button>
          </div>
        </div>
      </div>
    </div>
  {:else}
    <div class="space-y-4">
      {#if has('health')}
        {#if dash.data.health?.ok}
          <div class="alert bg-success/10 border border-success/30">
            <CircleCheck size={20} class="text-success" />
            <span><strong>{m['status.all_ok']()}</strong></span>
          </div>
        {:else}
          <div class="alert bg-warning/10 border border-warning/40">
            <TriangleAlert size={20} class="text-warning" />
            <span><strong>{m['status.attention']()}</strong> {m['status.service_down']()}</span>
          </div>
        {/if}
      {/if}

      {#each figures.filter((f) => has(f.page.path)) as f (f.page.path)}
        <section class="space-y-3" data-testid="home-figures">
          <h2 class="font-semibold"><a class="link link-hover" href={f.page.path}>{labelText(f.page.label)}</a></h2>
          <ViewPage view={f.view} ext={f.extension.name} pages={f.extension.studio?.pages} />
        </section>
      {/each}

      {#if figures.length === 0 && data.collections.length > 0}
        <nav class="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3" aria-label={m['app.data']()}>
          {#each data.collections as c (c.name)}
            <a
              href="/app/data/{encodeURIComponent(c.name)}"
              class="card bg-base-200 hover:bg-base-300 transition-colors"
            >
              <span class="card-body p-4 flex-row items-center gap-3 font-medium">
                <Database size={18} class="text-primary shrink-0" />
                {localized(c, i18n.locale).display_name}
              </span>
            </a>
          {/each}
        </nav>
      {/if}

      {#if has('people') || has('data') || has('activity')}
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-4">
          {#if has('people')}
            <div class="card bg-base-200"><div class="card-body p-5">
              <div class="flex items-center gap-2 text-base-content/60 text-sm"><Users size={16} /> {m['dash.widget_people']()}</div>
              <p class="text-3xl font-bold tabular-nums">{fmtNum(dash.data.people?.total)}</p>
              <p class="text-xs text-base-content/65">{m['dash.with_full_access']({ count: dash.data.people?.admins ?? 0 })}</p>
            </div></div>
          {/if}
          {#if has('data')}
            <div class="card bg-base-200"><div class="card-body p-5">
              <div class="flex items-center gap-2 text-base-content/60 text-sm"><Database size={16} /> {m['dash.records']()}</div>
              <p class="text-3xl font-bold tabular-nums">~{fmtNum(dash.data.data?.records_estimate)}</p>
              <p class="text-xs text-base-content/65">{m['dash.across_collections']({ count: dash.data.data?.collections ?? 0 })}</p>
            </div></div>
          {/if}
          {#if has('activity')}
            <div class="card bg-base-200"><div class="card-body p-5">
              <div class="flex items-center gap-2 text-base-content/60 text-sm"><Activity size={16} /> {m['dash.activity_today']()}</div>
              <p class="text-3xl font-bold tabular-nums">{fmtNum(dash.data.activity?.today)}</p>
              <p class="text-xs text-base-content/65">{m['dash.recorded_events']()}</p>
            </div></div>
          {/if}
        </div>
      {/if}

      {#if has('activity')}
        <div class="card bg-base-200"><div class="card-body p-5">
          <h2 class="font-semibold flex items-center gap-2"><Activity size={16} /> {m['dash.widget_activity']()}</h2>
          {#if !dash.data.activity?.recent?.length}
            <p class="text-sm text-base-content/65 py-4 text-center">{m['dash.no_activity']()}</p>
          {:else}
            <ul class="divide-y divide-base-300/50 -mx-1">
              {#each dash.data.activity.recent as e (e.created_at)}
                <li class="flex items-center justify-between gap-3 py-2.5 px-1">
                  <span class="text-sm min-w-0 wrap-anywhere">{describe(e)}</span>
                  <span class="text-xs text-base-content/65 whitespace-nowrap tabular-nums">{fmtDateTime(e.created_at)}</span>
                </li>
              {/each}
            </ul>
          {/if}
        </div></div>
      {/if}

      {#if has('trust')}
        <div class="card bg-base-200 border border-primary/20"><div class="card-body p-5">
          <h2 class="font-semibold flex items-center gap-2 text-primary"><ShieldCheck size={16} /> {m['dash.protected']()}</h2>
          <div class="grid grid-cols-2 md:grid-cols-4 gap-4 mt-2">
            {#if dash.data.trust}<div class="flex items-start gap-2.5"><Lock size={18} class={dash.data.trust?.encryption ? 'text-success mt-0.5' : 'text-base-content/55 mt-0.5'} /><div><p class="text-sm font-medium">{m['about.encryption']()}</p><p class="text-xs text-base-content/65">{dash.data.trust?.encryption ? m['about.encrypted_at_rest']() : m['about.not_configured']()}</p></div></div>{/if}
            <div class="flex items-start gap-2.5"><ScrollText size={18} class="text-success mt-0.5" /><div><p class="text-sm font-medium">{m['about.audit_trail']()}</p><p class="text-xs text-base-content/65">{m['about.every_change']()}</p></div></div>
            <div class="flex items-start gap-2.5"><Server size={18} class="text-success mt-0.5" /><div><p class="text-sm font-medium">{m['about.self_hosted']()}</p><p class="text-xs text-base-content/65">{m['about.on_your_infra']()}</p></div></div>
            {#if dash.data.trust}<div class="flex items-start gap-2.5"><HardDriveDownload size={18} class={dash.data.trust?.last_backup ? 'text-success mt-0.5' : 'text-warning mt-0.5'} /><div><p class="text-sm font-medium">{m['about.backups']()}</p><p class="text-xs text-base-content/65">{dash.data.trust?.last_backup ? m['about.last_backup']({ date: fmtDateTime(dash.data.trust.last_backup) }) : m['about.none_yet']()}</p></div></div>{/if}
          </div>
        </div></div>
      {/if}
    </div>

    {#if dash.personalized}
      <p class="text-xs text-base-content/65 text-center">
        {m['dash.personalized_view']()} <button class="link" onclick={() => mutate(null)}>{m['common.reset_default']()}</button>
      </p>
    {/if}
  {/if}
</div>
