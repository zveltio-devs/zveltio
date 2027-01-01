<script lang="ts">
/**
 * The instance's live tuning settings (ADR 0067): the engine says which there
 * are, what is in force and what range each takes. Save writes only what was
 * changed, in one request, so one refused value leaves the others unwritten.
 */
import { onMount } from 'svelte';
import { api, settingsApi } from '#lib/api.js';
import { m } from '#lib/i18n.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';

interface Limit {
  key: string;
  value: number;
  default: number;
  min: number;
  max: number;
  integer: boolean;
}

const TEXT: Record<string, { label: () => string; hint: () => string }> = {
  max_upload_size_mb: {
    label: () => m['settings.limits.maxUpload'](),
    hint: () => m['settings.limits.maxUploadHint'](),
  },
  max_request_upload_size_mb: {
    label: () => m['settings.limits.maxRequestUpload'](),
    hint: () => m['settings.limits.maxRequestUploadHint'](),
  },
  max_ext_body_size_mb: {
    label: () => m['settings.limits.maxExtBody'](),
    hint: () => m['settings.limits.maxExtBodyHint'](),
  },
  query_cache_ttl_seconds: {
    label: () => m['settings.limits.queryCache'](),
    hint: () => m['settings.limits.queryCacheHint'](),
  },
  request_log_retention_days: {
    label: () => m['settings.limits.logRetention'](),
    hint: () => m['settings.limits.logRetentionHint'](),
  },
  request_log_sample_rate: {
    label: () => m['settings.limits.logSample'](),
    hint: () => m['settings.limits.logSampleHint'](),
  },
  flow_run_retention_days: {
    label: () => m['settings.limits.flowRetention'](),
    hint: () => m['settings.limits.flowRetentionHint'](),
  },
  slow_query_threshold_ms: {
    label: () => m['settings.limits.slowQuery'](),
    hint: () => m['settings.limits.slowQueryHint'](),
  },
};

let limits = $state<Limit[]>([]);
// A cleared number input binds null.
let edited = $state<Record<string, number | null>>({});
// `allowed_file_types`, a list the form shows as text.
let storedTypes = $state('');
let types = $state('');
const typeList = $derived(
  types
    .toLowerCase()
    .split(/[\s,;]+/)
    .map((t) => t.replace(/^\./, ''))
    .filter(Boolean),
);
const typesValid = $derived(typeList.every((t) => /^[a-z0-9]{1,16}$/.test(t)));
const typesChanged = $derived(typeList.join(', ') !== storedTypes);
let loading = $state(true);
let loadError = $state('');
let saving = $state(false);

const valid = (l: Limit) => {
  const v = edited[l.key];
  return typeof v === 'number' && v >= l.min && v <= l.max && (!l.integer || Number.isInteger(v));
};
const range = (l: Limit) =>
  m['settings.limits.range']({
    min: String(l.min),
    max: String(l.max),
    default: String(l.default),
  });
const changed = $derived(limits.filter((l) => edited[l.key] !== l.value));
const canSave = $derived(
  !saving && (changed.length > 0 || typesChanged) && typesValid && limits.every(valid),
);

async function load() {
  loading = true;
  try {
    const [res, all] = await Promise.all([
      api.get<{ settings: Limit[] }>('/api/settings/tuning'),
      settingsApi.getAll(),
    ]);
    const allowed = all.allowed_file_types;
    storedTypes = types = Array.isArray(allowed) ? allowed.join(', ') : '';
    // The security form has its field.
    limits = res.settings.filter((l) => l.key !== 'session_expiry_hours');
    edited = Object.fromEntries(res.settings.map((l) => [l.key, l.value]));
    loadError = '';
  } catch (err) {
    loadError = err instanceof Error ? err.message : m['common.loadFailed']();
  } finally {
    loading = false;
  }
}

async function save(event: SubmitEvent) {
  event.preventDefault();
  if (!canSave) return;
  saving = true;
  try {
    await settingsApi.updateBulk({
      ...Object.fromEntries(changed.map((l) => [l.key, edited[l.key]])),
      ...(typesChanged ? { allowed_file_types: typeList } : {}),
    });
    toast.success(m['settings.saved']());
    await load();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['common.saveFailed']());
  } finally {
    saving = false;
  }
}

onMount(load);
</script>

{#if loadError}
  <div role="alert" class="alert alert-error">
    <span>{loadError}</span>
    <button type="button" class="btn btn-sm btn-ghost" onclick={load}>{m['common.retry']()}</button>
  </div>
{:else if loading && limits.length === 0}
  <p class="text-base-content/65">{m['common.loading']()}</p>
{:else}
  <form class="space-y-5" onsubmit={save}>
    <p class="text-sm text-base-content/65">{m['settings.limits.intro']()}</p>
    {#each limits as l (l.key)}
      <div class="form-control">
        <label class="label" for="limit-{l.key}">
          <span class="label-text font-medium">{TEXT[l.key]?.label() ?? l.key}</span>
        </label>
        <input
          id="limit-{l.key}"
          type="number"
          class="input w-40 {valid(l) ? '' : 'input-error'}"
          min={l.min}
          max={l.max}
          step={l.integer ? 1 : 'any'}
          bind:value={edited[l.key]}
          aria-invalid={!valid(l)}
          aria-describedby="limit-{l.key}-hint"
        />
        <p id="limit-{l.key}-hint" class="text-xs text-base-content/65 mt-1">
          {TEXT[l.key]?.hint() ?? ''}
          <span class={valid(l) ? '' : 'text-error font-medium'}>{range(l)}</span>
        </p>
      </div>
    {/each}
    <div class="form-control">
      <label class="label" for="limit-file-types">
        <span class="label-text font-medium">{m['settings.fileTypes']()}</span>
      </label>
      <input
        id="limit-file-types"
        class="input w-full font-mono {typesValid ? '' : 'input-error'}"
        bind:value={types}
        placeholder="pdf, jpg, png"
        aria-invalid={!typesValid}
        aria-describedby="limit-file-types-hint"
      />
      <p id="limit-file-types-hint" class="text-xs text-base-content/65 mt-1">
        {m['settings.fileTypesHint']()}
      </p>
    </div>
    <button type="submit" class="btn btn-primary btn-sm" disabled={!canSave}>
      {m['common.save']()}
    </button>
  </form>
{/if}
