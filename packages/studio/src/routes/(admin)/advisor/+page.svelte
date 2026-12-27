<script lang="ts">
/**
 * What this instance leaves open, lacks or lets fail (ADR 0096). The engine
 * finds it; this page says it in words and leads to the repair.
 */
import { onMount } from 'svelte';
import { resolve } from '$app/paths';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  Copy,
  Info,
  RefreshCw,
  ShieldCheck,
  Undo2,
} from '@lucide/svelte';
import { api } from '#lib/api.js';
import { copyText } from '#lib/clipboard.js';
import { m } from '#lib/i18n.svelte.js';
import { stepUpAborted } from '#lib/step-up.svelte.js';
import { fmtDate, fmtDateTime } from '#lib/stores/format.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import EmptyState from '#lib/components/common/EmptyState.svelte';
import PageHeader from '#lib/components/common/PageHeader.svelte';
import PageSpinner from '#lib/components/common/PageSpinner.svelte';
import {
  type AdvisorFinding,
  type AdvisorItem,
  type AdvisorLevel,
  type AdvisorReport,
  REPAIR,
} from './checks.js';

let report = $state<AdvisorReport | null>(null);
let loading = $state(false);
let loadError = $state('');
/** The item a request is under way for. */
let busy = $state('');

const LEVEL: Record<AdvisorLevel, { icon: typeof Info; ink: string; name: () => string }> = {
  critical: { icon: AlertCircle, ink: 'text-error', name: () => m['advisor.critical']() },
  warning: { icon: AlertTriangle, ink: 'text-warning', name: () => m['advisor.warning']() },
  info: { icon: Info, ink: 'text-info', name: () => m['advisor.info']() },
};

const words = m as unknown as Record<string, (() => string) | undefined>;
/** A newer engine may know a check this Studio has no words for: its name, then. */
const title = (check: string) => words[`advisor.${check}`]?.() ?? check;
const why = (check: string) => words[`advisor.${check}.why`]?.() ?? '';
const clear = $derived(!!report && report.findings.every((f) => f.open === 0));

async function load(fresh = false) {
  loading = true;
  loadError = '';
  try {
    report = await api.get<AdvisorReport>(`/api/admin/advisor${fresh ? '?fresh=1' : ''}`);
  } catch (err) {
    loadError = err instanceof Error ? err.message : m['common.loadFailed']();
  } finally {
    loading = false;
  }
}
onMount(() => load());

async function change(id: string, work: () => Promise<void>) {
  busy = id;
  try {
    await work();
  } catch (err) {
    if (!stepUpAborted(err)) toast.error(err instanceof Error ? err.message : String(err));
  } finally {
    busy = '';
  }
}

const accept = (f: AdvisorFinding, item: AdvisorItem) =>
  change(`${f.check}:${item.id}`, async () => {
    report = await api.put<AdvisorReport>('/api/admin/advisor/accepted', {
      check: f.check,
      item: item.id,
      accepted: !item.accepted,
    });
  });

const removeIndex = (f: AdvisorFinding, item: AdvisorItem) =>
  change(`${f.check}:${item.id}`, async () => {
    const at = `${item.detail?.collection}/fields/${item.detail?.field}`;
    await api.patch(`/api/collections/${at}`, { indexed: false });
    await load(true);
  });

async function copy(text: string) {
  if (await copyText(text)) toast.success(m['common.copied']());
}

/** The facts beside a name, in words. */
function facts(item: AdvisorItem): string[] {
  const d = item.detail ?? {};
  const out: string[] = [];
  if (item.tenant) out.push(item.tenant);
  if (Array.isArray(d.actions)) out.push(d.actions.join(', '));
  if ('last' in d)
    out.push(m['advisor.last']({ time: d.last ? fmtDate(d.last) : m['advisor.never']() }));
  if (d.created) out.push(m['advisor.created']({ time: fmtDate(d.created) }));
  if (d.since) out.push(m['advisor.since']({ time: fmtDateTime(d.since) }));
  if (d.error) out.push(String(d.error));
  if (d.bytes) out.push(`${Math.round(Number(d.bytes) / 1024 / 1024)} MB`);
  return out;
}
</script>

<PageHeader title={m['nav.advisor']()} subtitle={m['advisor.subtitle']()}>
  <div class="flex items-center gap-3">
    {#if report}
      <span class="text-xs text-base-content/65">
        {m['advisor.ranAt']({ time: fmtDateTime(report.ranAt) })}
      </span>
    {/if}
    <button class="btn btn-sm btn-primary gap-1.5" disabled={loading} onclick={() => load(true)}>
      <RefreshCw size={14} class={loading ? 'animate-spin' : ''} />
      {m['advisor.run']()}
    </button>
  </div>
</PageHeader>

{#if loadError}
  <div role="alert" class="alert alert-error">
    <span>{loadError}</span>
    <button class="btn btn-sm btn-ghost" onclick={() => load()}>{m['common.retry']()}</button>
  </div>
{:else if !report}
  <PageSpinner size={24} />
{:else}
  {#if report.failed.length}
    <div role="alert" class="alert alert-warning mb-4 flex-col items-start">
      <span class="font-medium">{m['advisor.failed']()}</span>
      <ul class="text-sm">
        {#each report.failed as f (f.check)}<li>{title(f.check)}: {f.error}</li>{/each}
      </ul>
    </div>
  {/if}
  {#if clear && !report.failed.length}
    <EmptyState icon={ShieldCheck} title={m['advisor.clear']()} description={m['advisor.clearDesc']()} />
  {/if}

  <div class="space-y-4">
    {#each report.findings as f (f.check)}
      {const Icon = $derived(LEVEL[f.level].icon)}
      <section class="rounded-xl border border-base-300 bg-base-100 {f.open ? '' : 'opacity-70'}">
        <header class="flex flex-wrap items-start gap-3 p-4">
          <Icon size={18} class="mt-0.5 shrink-0 {LEVEL[f.level].ink}" />
          <div class="min-w-0 flex-1 basis-60">
            <h2 class="text-base font-semibold tracking-normal">
              {title(f.check)}
              <span class="ml-1 text-xs font-normal text-base-content/65">{LEVEL[f.level].name()}</span>
            </h2>
            <p class="text-sm text-base-content/65">{why(f.check)}</p>
          </div>
          {#if REPAIR[f.check]}
            <a class="btn btn-sm btn-outline" href={resolve(REPAIR[f.check] as '')}>
              {m['advisor.fix']()}
            </a>
          {/if}
        </header>
        <ul class="divide-y divide-base-300 border-t border-base-300">
          {#each f.items as item (item.id)}
            <li class="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-sm">
              <div class="min-w-0 flex-1 basis-60">
                {#if item.label}<span class="font-medium wrap-anywhere">{item.label}</span>{/if}
                {#each facts(item) as fact}
                  <span class="mr-2 text-xs text-base-content/65 wrap-anywhere">{fact}</span>
                {/each}
                {#if item.detail?.sql}
                  <div class="mt-1 flex items-center gap-1">
                    <code class="rounded bg-base-200 px-2 py-1 text-xs wrap-anywhere">{item.detail.sql}</code>
                    <button
                      class="btn btn-ghost btn-xs btn-square"
                      aria-label={m['common.copy']()}
                      onclick={() => copy(String(item.detail?.sql))}><Copy size={13} /></button>
                  </div>
                {/if}
              </div>
              {#if item.accepted}
                <span class="badge badge-ghost badge-sm gap-1"><Check size={11} />{m['advisor.accepted']()}</span>
              {:else if f.check === 'index_unused'}
                <button
                  class="btn btn-xs btn-outline"
                  disabled={busy !== ''}
                  onclick={() => removeIndex(f, item)}>{m['advisor.removeIndex']()}</button>
              {/if}
              <button
                class="btn btn-ghost btn-xs gap-1"
                disabled={busy !== ''}
                onclick={() => accept(f, item)}
              >
                {#if item.accepted}<Undo2 size={12} />{m['advisor.undo']()}{:else}{m['advisor.accept']()}{/if}
              </button>
            </li>
          {/each}
        </ul>
        {#if f.total > f.items.length}
          <p class="px-4 py-2 text-xs text-base-content/65">
            {m['advisor.shown']({ shown: f.items.length, total: f.total })}
          </p>
        {/if}
      </section>
    {/each}
  </div>
{/if}
