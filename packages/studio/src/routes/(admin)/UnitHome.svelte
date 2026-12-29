<script lang="ts">
/**
 * The first screen of someone who administers a unit and not the installation:
 * the unit's own figures, what happened in it and the collections it works with.
 * `InstanceHome.svelte` asks for what the engine refuses them.
 */
import {
  Activity,
  Building2,
  Database,
  Key,
  RefreshCw,
  Settings,
  Users,
  Webhook,
  Workflow,
} from '@lucide/svelte';
import { onMount } from 'svelte';
import { resolve } from '$app/paths';
import { api, collectionsApi } from '#lib/api.js';
import { auth } from '#lib/auth.svelte.js';
import EmptyState from '#lib/components/common/EmptyState.svelte';
import PageHeader from '#lib/components/common/PageHeader.svelte';
import PageSpinner from '#lib/components/common/PageSpinner.svelte';
import SectionCard from '#lib/components/common/SectionCard.svelte';
import Slot from '#lib/components/common/Slot.svelte';
import { i18n, m } from '#lib/i18n.svelte.js';
import { ago } from '#lib/utils/ago.js';
import { eventLabel } from '#lib/utils/audit-events.js';
import { collectionLabel } from '#lib/components/collections/field-helpers.js';

interface Overview {
  members: { total: number };
  activity: { today: number; recent: { id: string; event_type: string; created_at: string }[] };
}

let loading = $state(true);
let overview = $state<Overview | null>(null);
/** The engine's refusal: they administer another unit than the one they stand in. */
let elsewhere = $state(false);
let error = $state('');
let collections = $state<{ name: string }[]>([]);

const figures = $derived(
  overview
    ? [
        { icon: Users, value: overview.members.total, label: m['dashboard.unitMembers']() },
        { icon: Database, value: collections.length, label: m['nav.collections']() },
        { icon: Activity, value: overview.activity.today, label: m['dashboard.changesToday']() },
      ]
    : [],
);

const ACTIONS = [
  { href: resolve(`members`), icon: Users, label: () => m['nav.members']() },
  { href: resolve(`settings`), icon: Settings, label: () => m['nav.settings']() },
  { href: resolve(`api-keys`), icon: Key, label: () => m['nav.apiKeys']() },
  { href: resolve(`flows`), icon: Workflow, label: () => m['nav.flows']() },
  { href: resolve(`webhooks`), icon: Webhook, label: () => m['nav.webhooks']() },
];

async function load() {
  loading = true;
  error = '';
  elsewhere = false;
  const [facts, list] = await Promise.allSettled([
    api.get<Overview>('/api/tenants/current/overview'),
    collectionsApi.list(),
  ]);
  if (facts.status === 'fulfilled') overview = facts.value;
  else if ((facts.reason as { status?: number })?.status === 403) elsewhere = true;
  else error = facts.reason instanceof Error ? facts.reason.message : m['common.loadFailed']();
  if (list.status === 'fulfilled') collections = list.value.collections;
  loading = false;
}
onMount(load);
</script>

<div class="space-y-6">
  <PageHeader title={m['nav.dashboard']()} subtitle={auth.user?.name}>
    <button class="btn btn-ghost btn-sm gap-2" onclick={load}>
      <RefreshCw size={14} />
      {m['common.refresh']()}
    </button>
  </PageHeader>

  {#if loading}
    <PageSpinner py={20} />
  {:else if elsewhere}
    <EmptyState
      icon={Building2}
      title={m['dashboard.unitElsewhere']()}
      description={m['dashboard.unitElsewhereHint']()}
    />
  {:else if error}
    <div class="alert alert-error" role="alert">{error}</div>
  {:else if overview}
    <Slot name="dashboard.hero" ctx={{ user: auth.user }} />
    <Slot name="dashboard.widgets" ctx={{ user: auth.user }} />

    <dl class="grid grid-cols-1 gap-3 sm:grid-cols-3">
      {#each figures as f (f.label)}
        <div class="card bg-base-100 shadow-z1">
          <div class="card-body gap-2 p-4">
            <dt class="flex items-center gap-2 text-xs text-base-content/65">
              <f.icon size={16} />
              {f.label}
            </dt>
            <dd class="display-lg text-base-content">{f.value.toLocaleString(i18n.locale)}</dd>
          </div>
        </div>
      {/each}
    </dl>

    <div class="grid gap-4 lg:grid-cols-2">
      <SectionCard title={m['nav.collections']()}>
        {#if collections.length === 0}
          <p class="text-sm text-base-content/65">{m['dashboard.unitNoCollections']()}</p>
        {:else}
          <ul class="menu w-full p-0">
            {#each collections as c (c.name)}
              <li><a href={resolve(`collections/${c.name}`)}>{collectionLabel(c, i18n.locale)}</a></li>
            {/each}
          </ul>
        {/if}
      </SectionCard>

      <div class="space-y-4">
        <SectionCard title={m['dashboard.quickActions']()}>
          <div class="grid grid-cols-2 gap-2">
            {#each ACTIONS as a (a.href)}
              <a href={a.href} class="btn btn-outline btn-sm justify-start gap-2">
                <a.icon size={13} />
                {a.label()}
              </a>
            {/each}
          </div>
        </SectionCard>

        <SectionCard title={m['dashboard.recentActivity']()}>
          {#if overview.activity.recent.length === 0}
            <p class="text-sm text-base-content/65">{m['dashboard.quietMoment']()}</p>
          {:else}
            <ul class="space-y-2 text-sm">
              {#each overview.activity.recent as e (e.id)}
                <li class="flex justify-between gap-3">
                  <span>{eventLabel(e.event_type)}</span>
                  <span class="whitespace-nowrap text-base-content/65">{ago(e.created_at)}</span>
                </li>
              {/each}
            </ul>
          {/if}
        </SectionCard>
      </div>
    </div>
  {/if}
</div>
