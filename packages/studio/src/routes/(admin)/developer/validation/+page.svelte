<script lang="ts">
/**
 * Validation rules (`/api/validation`): what a field must hold, the values each
 * rule is tried on, and the groups where one rule of several is enough. The
 * engine checks them on every write.
 */
import { onMount } from 'svelte';
import { Download, FlaskConical, Plus, ShieldCheck, Trash2, Upload } from '@lucide/svelte';
import { api, collectionsApi } from '#lib/api.js';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';
import LoadingSkeleton from '#lib/components/common/LoadingSkeleton.svelte';
import Modal from '#lib/components/common/Modal.svelte';
import PageHeader from '#lib/components/common/PageHeader.svelte';
import {
  collectionLabel,
  fieldLabel,
  servedCollections,
} from '#lib/components/collections/field-helpers.js';
import type { CollectionField } from '#lib/components/collections/types.js';
import { i18n, m } from '#lib/i18n.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { reason } from '#lib/utils/reason.js';
import { configText, RULE_TYPES, type RuleType, ruleConfig, uses } from './rule-config.js';
import RuleImport from './RuleImport.svelte';
import RuleTests from './RuleTests.svelte';
import { rulesFile } from './rules-file.js';

interface Rule {
  id: string;
  collection: string;
  field_name: string;
  rule_type: RuleType | 'custom';
  rule_config: unknown;
  error_message: string | null;
  is_active: boolean;
  scope: 'instance' | 'tenant';
}
interface Group {
  id: string;
  name: string;
  collection: string;
  field_name: string;
  logic: string;
  rule_ids: string[] | null;
}

let rules = $state<Rule[]>([]);
let groups = $state<Group[]>([]);
let collections = $state<Array<{ name: string; fields?: CollectionField[] }>>([]);
let loading = $state(true);
let failed = $state('');
let only = $state('');
let testing = $state<Rule | null>(null);
let importing = $state(false);
let creating = $state<'rule' | 'group' | null>(null);
let saving = $state(false);
let asking = $state<{ message: string; go: () => Promise<unknown> } | null>(null);

const EMPTY = {
  collection: '',
  field: '',
  type: 'required' as RuleType,
  value: '',
  from: '',
  to: '',
  text: '',
  message: '',
  name: '',
  members: [] as string[],
};
let form = $state({ ...EMPTY });

const shownRules = $derived(only ? rules.filter((r) => r.collection === only) : rules);
const shownGroups = $derived(only ? groups.filter((g) => g.collection === only) : groups);
// A rule checks a value that is written, and a computed one never is.
const formFields = $derived(
  (collections.find((c) => c.name === form.collection)?.fields ?? []).filter(
    (f) => !f.is_system && f.type !== 'computed',
  ),
);
/** What a group may hold: the instance's rules of its field, bar `transition`, which always binds. */
const candidates = $derived(
  rules.filter(
    (r) =>
      r.collection === form.collection &&
      r.field_name === form.field &&
      r.scope === 'instance' &&
      r.rule_type !== 'transition',
  ),
);
const needs = $derived(uses(form.type));

/** An extension's rule can be `custom`, which the engine judges as it does `nlp`. */
const typeText = (t: Rule['rule_type']) =>
  m[`developer.validation.rule.${t === 'custom' ? 'nlp' : t}`]();
const short = (r: Rule) => {
  const text = configText(r.rule_type, r.rule_config);
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
};
const ruleText = (r: Rule) => `${typeText(r.rule_type)} ${short(r)}`;
function collectionName(name: string) {
  const known = collections.find((c) => c.name === name);
  return known ? collectionLabel(known, i18n.locale) : name;
}
function fieldName(x: { collection: string; field_name: string }) {
  const f = collections
    .find((c) => c.name === x.collection)
    ?.fields?.find((y) => y.name === x.field_name);
  return f ? fieldLabel(f, i18n.locale) : x.field_name;
}

async function load() {
  const [r, g, c] = await Promise.all([
    api.get<{ data: Rule[] }>('/api/validation/rules'),
    api.get<{ groups: Group[] }>('/api/validation/groups'),
    collectionsApi.list(),
  ]);
  rules = r.data;
  groups = g.groups;
  collections = servedCollections(c.collections);
}
onMount(() =>
  load()
    .catch((err) => (failed = reason(err, m['common.failed']())))
    .finally(() => (loading = false)),
);

function open(what: 'rule' | 'group') {
  form = { ...EMPTY, collection: only };
  creating = what;
}

/** The rules listed, as a file that Import reads. */
function exportRules() {
  const url = URL.createObjectURL(new Blob([rulesFile(shownRules)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `validation-rules${only ? `-${only}` : ''}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url));
}

async function save() {
  saving = true;
  const at = { collection: form.collection, field_name: form.field };
  try {
    if (creating === 'group') {
      await api.post('/api/validation/groups', {
        ...at,
        name: form.name,
        logic: 'OR',
        rule_ids: form.members,
      });
    } else {
      await api.post('/api/validation/rules', {
        ...at,
        rule_type: form.type,
        rule_config: ruleConfig(form.type, form),
        error_message: form.message,
      });
    }
    creating = null;
    toast.success(m['common.saved']());
    await load();
  } catch (err) {
    toast.error(reason(err, m['common.saveFailed']()));
  } finally {
    saving = false;
  }
}

async function toggle(r: Rule, box: HTMLInputElement) {
  try {
    await api.patch(`/api/validation/rules/${r.id}`, { is_active: !r.is_active });
    r.is_active = !r.is_active;
  } catch (err) {
    // The browser has already moved it; the rule has not changed.
    box.checked = r.is_active;
    toast.error(reason(err, m['common.saveFailed']()));
  }
}

async function confirmed() {
  const go = asking?.go;
  asking = null;
  try {
    await go?.();
    await load();
  } catch (err) {
    toast.error(reason(err, m['common.deleteFailed']()));
  }
}
</script>

<PageHeader title={m['developer.validation.title']()} subtitle={m['developer.validation.subtitle']()}>
  <div class="flex flex-wrap justify-end gap-2">
    <button type="button" class="btn btn-sm gap-1" disabled={loading || !!failed} onclick={() => (importing = true)}>
      <Upload size={16} />{m['developer.validation.import.open']()}
    </button>
    <button type="button" class="btn btn-sm gap-1" disabled={shownRules.length === 0} onclick={exportRules}>
      <Download size={16} />{m['developer.validation.export']()}
    </button>
    <button type="button" class="btn btn-primary btn-sm gap-1" onclick={() => open('rule')}>
      <Plus size={16} />{m['developer.validation.newRule']()}
    </button>
  </div>
</PageHeader>

<div class="px-6 pb-8 space-y-4">
  {#if loading}
    <LoadingSkeleton type="table" />
  {:else if failed}
    <div class="alert alert-error" role="alert">{failed}</div>
  {:else}
    <select class="select select-sm select-bordered" bind:value={only} aria-label={m['common.col.collection']()}>
      <option value="">{m['savedQueries.allCollections']()}</option>
      {#each collections as c (c.name)}
        <option value={c.name}>{collectionLabel(c, i18n.locale)}</option>
      {/each}
    </select>

    {#if shownRules.length === 0}
      <div class="flex flex-col items-center py-16 text-center gap-3">
        <ShieldCheck size={40} class="text-base-content/55" />
        <p>{m['developer.validation.empty']()}</p>
      </div>
    {:else}
      <div class="overflow-x-auto rounded-xl border border-base-content/10">
        <table class="table table-sm">
          <thead>
            <tr class="text-xs text-base-content/65">
              <th>{m['common.col.collection']()}</th>
              <th>{m['common.col.field']()}</th>
              <th>{m['developer.validation.ruleType']()}</th>
              <th>{m['developer.validation.message']()}</th>
              <th>{m['developer.validation.col.scope']()}</th>
              <th>{m['common.col.active']()}</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {#each shownRules as r (r.id)}
              <tr>
                <td class="font-semibold">{collectionName(r.collection)}</td>
                <td>{fieldName(r)}</td>
                <td>
                  {typeText(r.rule_type)}
                  <span class="font-mono text-xs break-all" title={configText(r.rule_type, r.rule_config)}>{short(r)}</span>
                </td>
                <td>{r.error_message ?? ''}</td>
                <td>
                  <span class="badge badge-sm {r.scope === 'instance' ? 'badge-info' : 'badge-ghost'}">{m[`developer.validation.scope.${r.scope}`]()}</span>
                </td>
                <td>
                  <input
                    type="checkbox"
                    class="toggle toggle-sm"
                    checked={r.is_active}
                    aria-label="{m['common.col.active']()}: {fieldName(r)}, {ruleText(r)}"
                    onchange={(e) => toggle(r, e.currentTarget)}
                  />
                </td>
                <td class="text-right whitespace-nowrap">
                  <button type="button" class="btn btn-ghost btn-xs gap-1" onclick={() => (testing = r)}>
                    <FlaskConical size={14} />{m['developer.validation.tests']()}
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost btn-xs text-error"
                    aria-label="{m['common.delete']()}: {fieldName(r)}, {ruleText(r)}"
                    onclick={() =>
                      (asking = {
                        message: m['developer.validation.confirmDelete'](),
                        go: () => api.delete(`/api/validation/rules/${r.id}`),
                      })}
                  >
                    <Trash2 size={14} />
                  </button>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}

    <section class="space-y-2 pt-4">
      <div class="flex items-center justify-between gap-3">
        <h2 class="text-base font-semibold">{m['developer.validation.groups']()}</h2>
        <button type="button" class="btn btn-sm gap-1" onclick={() => open('group')}>
          <Plus size={16} />{m['developer.validation.newGroup']()}
        </button>
      </div>
      <p class="text-sm text-base-content/65">{m['developer.validation.groupsHint']()}</p>
      {#each shownGroups as g (g.id)}
        <div class="flex items-start justify-between gap-3 rounded-xl border border-base-content/10 p-3">
          <div>
            <div class="font-semibold">{g.name}</div>
            <div class="text-sm">{collectionName(g.collection)}, {fieldName(g)}</div>
            <ul class="mt-1 list-disc pl-5 text-sm">
              {#each rules.filter((r) => g.rule_ids?.includes(r.id)) as r (r.id)}<li>{ruleText(r)}</li>{/each}
            </ul>
          </div>
          <button
            type="button"
            class="btn btn-ghost btn-xs text-error"
            aria-label="{m['common.delete']()}: {g.name}"
            onclick={() =>
              (asking = {
                message: m['developer.validation.confirmDeleteGroup']({ name: g.name }),
                go: () => api.delete(`/api/validation/groups/${g.id}`),
              })}
          >
            <Trash2 size={14} />
          </button>
        </div>
      {/each}
    </section>
  {/if}
</div>

{#if creating}
  <Modal
    open={true}
    title={creating === 'rule' ? m['developer.validation.newRule']() : m['developer.validation.newGroup']()}
    onClose={() => (creating = null)}
    onSubmit={save}
  >
    <div class="grid gap-3 sm:grid-cols-2">
      {#if creating === 'group'}
        <label class="text-sm sm:col-span-2">
          <span class="mb-1 block">{m['common.col.name']()}</span>
          <input class="input input-bordered w-full" bind:value={form.name} required maxlength="100" />
        </label>
      {/if}
      <label class="text-sm">
        <span class="mb-1 block">{m['common.col.collection']()}</span>
        <select class="select select-bordered w-full" bind:value={form.collection} required onchange={() => { form.field = ''; form.members = []; }}>
          <option value=""></option>
          {#each collections as c (c.name)}<option value={c.name}>{collectionLabel(c, i18n.locale)}</option>{/each}
        </select>
      </label>
      <label class="text-sm">
        <span class="mb-1 block">{m['common.col.field']()}</span>
        <select class="select select-bordered w-full" bind:value={form.field} required disabled={!form.collection} onchange={() => (form.members = [])}>
          <option value=""></option>
          {#each formFields as f (f.name)}<option value={f.name}>{fieldLabel(f, i18n.locale)}</option>{/each}
        </select>
      </label>
      {#if creating === 'group'}
        <fieldset class="text-sm sm:col-span-2">
          <legend class="mb-1">{m['developer.validation.groupRules']()}</legend>
          {#if form.field && candidates.length < 2}
            <p class="text-base-content/65">{m['developer.validation.groupRulesNone']()}</p>
          {:else}
            {#each form.field ? candidates : [] as r (r.id)}
              <label class="flex items-center gap-2 py-1">
                <input type="checkbox" class="checkbox checkbox-sm" value={r.id} bind:group={form.members} />
                {ruleText(r)}
              </label>
            {/each}
          {/if}
        </fieldset>
      {:else}
        <label class="text-sm sm:col-span-2">
          <span class="mb-1 block">{m['developer.validation.ruleType']()}</span>
          <select class="select select-bordered w-full" bind:value={form.type}>
            {#each RULE_TYPES as t (t)}<option value={t}>{typeText(t)}</option>{/each}
          </select>
        </label>
        {#if needs === 'value'}
          {const whole = $derived(form.type.endsWith('Length'))}
          <label class="text-sm sm:col-span-2">
            <span class="mb-1 block">{m['developer.validation.value']()}</span>
            <input type="number" class="input input-bordered w-full" bind:value={() => form.value, (v) => (form.value = String(v ?? ''))} step={whole ? 1 : 'any'} min={whole ? 0 : undefined} required />
          </label>
        {:else if needs === 'range'}
          <label class="text-sm">
            <span class="mb-1 block">{m['developer.validation.from']()}</span>
            <input type="number" class="input input-bordered w-full" bind:value={() => form.from, (v) => (form.from = String(v ?? ''))} step="any" required />
          </label>
          <label class="text-sm">
            <span class="mb-1 block">{m['developer.validation.to']()}</span>
            <input type="number" class="input input-bordered w-full" bind:value={() => form.to, (v) => (form.to = String(v ?? ''))} step="any" required />
          </label>
        {:else if needs !== 'none'}
          <label class="text-sm sm:col-span-2">
            <span class="mb-1 block">{needs === 'pattern' ? m['developer.validation.patternLabel']() : m['developer.validation.expression']()}</span>
            <input class="input input-bordered w-full font-mono" bind:value={form.text} required placeholder={needs === 'pattern' ? '^RO[0-9]+$' : form.type === 'nlp' ? 'value > 10' : "previous == null || value != 'draft'"} />
            {#if form.type === 'nlp'}<span class="mt-1 block text-xs text-base-content/65">{m['developer.validation.hint.nlp']()}</span>
            {:else if form.type === 'transition'}<span class="mt-1 block text-xs text-base-content/65">{m['developer.validation.hint.transition']()}</span>{/if}
          </label>
        {/if}
        <label class="text-sm sm:col-span-2">
          <span class="mb-1 block">{m['developer.validation.message']()}</span>
          <input class="input input-bordered w-full" bind:value={form.message} required maxlength="500" />
        </label>
      {/if}
    </div>
    <div class="mt-4 flex justify-end">
      <button type="submit" class="btn btn-primary btn-sm" disabled={saving || (creating === 'group' && form.members.length < 2)}>{m['common.save']()}</button>
    </div>
  </Modal>
{/if}

{#if importing}
  <Modal open={true} title={m['developer.validation.import.title']()} onClose={() => (importing = false)}>
    <RuleImport
      existing={rules}
      collections={collections.map((c) => ({ name: c.name, label: collectionLabel(c, i18n.locale) }))}
      onadded={() => load().catch((err) => toast.error(reason(err, m['common.failed']())))}
    />
  </Modal>
{/if}

{#if testing}
  <Modal open={true} size="lg" title="{fieldName(testing)}: {ruleText(testing)}" onClose={() => (testing = null)}>
    <RuleTests ruleId={testing.id} transition={testing.rule_type === 'transition'} />
  </Modal>
{/if}

<ConfirmModal
  open={asking !== null}
  title={m['common.delete']()}
  message={asking?.message ?? ''}
  confirmLabel={m['common.delete']()}
  onconfirm={confirmed}
  oncancel={() => (asking = null)}
/>
