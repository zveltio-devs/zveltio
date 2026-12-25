<script lang="ts">
/** The schedules the engine runs by itself (`/api/backup/schedules`). */
import { onMount } from 'svelte';
import { LoaderCircle, Pencil, Play, Plus, Trash2 } from '@lucide/svelte';
import { api } from '#lib/api.js';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';
import Modal from '#lib/components/common/Modal.svelte';
import { i18n, m } from '#lib/i18n.svelte.js';
import { fmtDateTime } from '#lib/stores/format.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { cronOf, whenOf } from './schedule-cron.js';

interface Schedule {
  id: string;
  name: string;
  cron_expression: string;
  retention_count: number;
  storage_destination: 'local' | 's3' | 'both';
  s3_prefix: string | null;
  notify_on_failure: boolean;
  notify_emails: string[];
  is_active: boolean;
  last_run_at: string | null;
  last_run_status: 'completed' | 'failed' | 'invalid_cron' | null;
  next_run_at: string | null;
}

let { onran }: { onran: () => void } = $props();

let schedules = $state<Schedule[]>([]);
let running = $state<string | null>(null);
let deleting = $state<Schedule | null>(null);

let open = $state(false);
let editing = $state<Schedule | null>(null);
let saving = $state(false);
let formError = $state('');
const blank = () => ({
  name: '',
  when: whenOf('0 3 * * *'),
  keep: 7,
  destination: 'local' as Schedule['storage_destination'],
  prefix: '',
  mail: false,
  mailTo: '',
  active: true,
});
let form = $state(blank());

const reason = (e: unknown) => (e instanceof Error ? e.message : m['common.failed']());

// 2023-01-01 was a Sunday, cron's day 0.
const dayName = (day: number) =>
  new Intl.DateTimeFormat(i18n.locale, { weekday: 'long', timeZone: 'UTC' }).format(
    new Date(Date.UTC(2023, 0, 1 + day)),
  );
const DAYS = [1, 2, 3, 4, 5, 6, 0];

function describe(s: Schedule): string {
  const w = whenOf(s.cron_expression);
  if (w.every === 'custom') return `cron ${s.cron_expression}`;
  return w.every === 'day'
    ? m['bk.sch.dailyAt']({ time: w.time })
    : m['bk.sch.weeklyAt']({ day: dayName(w.weekday), time: w.time });
}

const LAST = {
  completed: m['bk.status.completed'],
  failed: m['bk.status.failed'],
  invalid_cron: m['bk.sch.invalidCron'],
};

async function load() {
  try {
    schedules = (await api.get<{ schedules: Schedule[] }>('/api/backup/schedules')).schedules;
  } catch (e) {
    toast.error(reason(e));
  }
}
onMount(load);

function openForm(s: Schedule | null) {
  editing = s;
  form = s
    ? {
        name: s.name,
        when: whenOf(s.cron_expression),
        keep: s.retention_count,
        destination: s.storage_destination,
        prefix: s.s3_prefix ?? '',
        // With no address the engine mails nobody, whatever the switch says.
        mail: s.notify_on_failure && s.notify_emails.length > 0,
        mailTo: s.notify_emails.join(','),
        active: s.is_active,
      }
    : blank();
  formError = '';
  open = true;
}

async function save() {
  saving = true;
  formError = '';
  const body = {
    name: form.name.trim(),
    cron_expression: cronOf(form.when),
    retention_count: form.keep,
    storage_destination: form.destination,
    ...(form.destination === 'local' ? {} : { s3_prefix: form.prefix.trim() }),
    notify_on_failure: form.mail,
    ...(form.mail
      ? {
          notify_emails: form.mailTo
            .split(',')
            .map((a) => a.trim())
            .filter(Boolean),
        }
      : {}),
    is_active: form.active,
  };
  try {
    if (editing) await api.patch(`/api/backup/schedules/${editing.id}`, body);
    else await api.post('/api/backup/schedules', body);
    open = false;
    await load();
  } catch (e) {
    const why = reason(e);
    formError = why.includes('cron_expression') ? m['bk.sch.badCron']() : why;
  } finally {
    saving = false;
  }
}

async function run(s: Schedule) {
  running = s.id;
  try {
    await api.post(`/api/backup/schedules/${s.id}/trigger`, {});
    toast.success(m['bk.sch.ran']({ name: s.name }));
  } catch (e) {
    toast.error(reason(e));
  } finally {
    running = null;
    await load();
    onran();
  }
}

async function remove() {
  const s = deleting;
  deleting = null;
  if (!s) return;
  try {
    await api.delete(`/api/backup/schedules/${s.id}`);
  } catch (e) {
    toast.error(reason(e));
  }
  await load();
}
</script>

<section class="card bg-base-100 border border-base-300" aria-labelledby="backup-schedules">
  <div class="card-body p-4 gap-3">
    <div class="flex items-center justify-between gap-3">
      <h2 id="backup-schedules" class="text-base font-semibold">{m['bk.sch.title']()}</h2>
      <button type="button" class="btn btn-ghost btn-sm" onclick={() => openForm(null)}>
        <Plus size={14} /> {m['bk.sch.new']()}
      </button>
    </div>
    {#if schedules.length === 0}
      <p class="text-sm text-base-content/65">{m['bk.sch.none']()}</p>
    {:else}
      <ul class="divide-y divide-base-300">
        {#each schedules as s (s.id)}
          <li class="flex flex-wrap items-center gap-3 py-2">
            <div class="flex-1 min-w-48">
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-medium text-sm">{s.name}</span>
                <span class="text-sm text-base-content/65">{describe(s)}</span>
                {#if !s.is_active}<span class="badge badge-ghost badge-sm">{m['wh.paused']()}</span>{/if}
              </div>
              <p class="text-xs text-base-content/65 mt-0.5">
                {m['bk.sch.keeps']({ count: s.retention_count })}
                {#if s.is_active && s.next_run_at} · {m['bk.sch.next']({ when: fmtDateTime(s.next_run_at) })}{/if}
                {#if s.is_active && !s.next_run_at} · <span class="text-error font-medium">{m['bk.sch.invalidCron']()}</span>{/if}
                {#if s.last_run_at} · {m['bk.sch.last']({ when: fmtDateTime(s.last_run_at) })}{/if}
                {#if s.last_run_status && !(s.is_active && !s.next_run_at)}
                  <span class={s.last_run_status === 'completed' ? '' : 'text-error font-medium'}>{LAST[s.last_run_status]()}</span>
                {/if}
              </p>
            </div>
            <div class="flex gap-1">
              <button type="button" class="btn btn-ghost btn-xs" onclick={() => run(s)} disabled={!s.is_active || running !== null} aria-label="{m['flows.runNow']()}: {s.name}" title={m['flows.runNow']()}>
                {#if running === s.id}<LoaderCircle size={14} class="animate-spin" />{:else}<Play size={14} />{/if}
              </button>
              <button type="button" class="btn btn-ghost btn-xs" onclick={() => openForm(s)} aria-label="{m['common.edit']()}: {s.name}" title={m['common.edit']()}>
                <Pencil size={14} />
              </button>
              <button type="button" class="btn btn-ghost btn-xs text-error" onclick={() => (deleting = s)} aria-label="{m['common.delete']()}: {s.name}" title={m['common.delete']()}>
                <Trash2 size={14} />
              </button>
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  </div>
</section>

{#if open}
  <Modal bind:open title={editing ? m['bk.sch.edit']() : m['bk.sch.new']()} size="md" onSubmit={save}>
    <div class="space-y-3">
      <div class="form-control">
        <label class="label" for="sch-name"><span class="label-text">{m['common.col.name']()} *</span></label>
        <input id="sch-name" class="input w-full" bind:value={form.name} required />
      </div>
      <div class="grid grid-cols-2 gap-3">
        <div class="form-control">
          <label class="label" for="sch-every"><span class="label-text">{m['bk.sch.every']()}</span></label>
          <select id="sch-every" class="select w-full" bind:value={form.when.every}>
            <option value="day">{m['bk.sch.day']()}</option>
            <option value="week">{m['bk.sch.week']()}</option>
            <option value="custom">{m['flows.cronExpression']()}</option>
          </select>
        </div>
        {#if form.when.every === 'week'}
          <div class="form-control">
            <label class="label" for="sch-day"><span class="label-text">{m['bk.sch.weekday']()}</span></label>
            <select id="sch-day" class="select w-full" bind:value={form.when.weekday}>
              {#each DAYS as day (day)}<option value={day}>{dayName(day)}</option>{/each}
            </select>
          </div>
        {/if}
        {#if form.when.every === 'custom'}
          <div class="form-control">
            <label class="label" for="sch-cron"><span class="label-text">{m['flows.cronExpression']()} *</span></label>
            <input id="sch-cron" class="input w-full font-mono" bind:value={form.when.cron} required />
          </div>
        {:else}
          <div class="form-control">
            <label class="label" for="sch-time"><span class="label-text">{m['bk.sch.time']()}</span></label>
            <input id="sch-time" type="time" class="input w-full" bind:value={form.when.time} required />
          </div>
        {/if}
      </div>
      <p class="text-xs text-base-content/65">{m['bk.sch.clockHint']()}</p>
      <div class="form-control">
        <label class="label" for="sch-keep"><span class="label-text">{m['bk.sch.keep']()}</span></label>
        <input id="sch-keep" type="number" min="1" step="1" class="input w-full" bind:value={form.keep} required />
      </div>
      <div class="form-control">
        <label class="label" for="sch-dest"><span class="label-text">{m['bk.sch.where']()}</span></label>
        <select id="sch-dest" class="select w-full" bind:value={form.destination}>
          <option value="local">{m['bk.sch.local']()}</option>
          <option value="s3">{m['bk.sch.s3']()}</option>
          <option value="both">{m['bk.sch.both']()}</option>
        </select>
      </div>
      {#if form.destination !== 'local'}
        <div class="form-control">
          <label class="label" for="sch-prefix"><span class="label-text">{m['bk.sch.prefix']()}</span></label>
          <input id="sch-prefix" class="input w-full font-mono" bind:value={form.prefix} />
        </div>
      {/if}
      <label class="flex items-center gap-2 cursor-pointer">
        <input type="checkbox" class="checkbox checkbox-sm" bind:checked={form.mail} />
        <span class="text-sm">{m['bk.sch.mail']()}</span>
      </label>
      {#if form.mail}
        <div class="form-control">
          <label class="label" for="sch-mail"><span class="label-text">{m['bk.sch.mailTo']()} *</span></label>
          <input id="sch-mail" type="email" multiple class="input w-full" bind:value={form.mailTo} required aria-describedby="sch-mail-hint" />
          <p id="sch-mail-hint" class="text-xs text-base-content/65 mt-1">{m['bk.sch.mailHint']()}</p>
        </div>
      {/if}
      <label class="flex items-center gap-2 cursor-pointer">
        <input type="checkbox" class="checkbox checkbox-sm" bind:checked={form.active} />
        <span class="text-sm">{m['common.col.active']()}</span>
      </label>
      {#if formError}<p class="text-error text-sm" role="alert">{formError}</p>{/if}
    </div>
    <div class="modal-action">
      <button type="button" class="btn btn-ghost" onclick={() => (open = false)}>{m['common.cancel']()}</button>
      <button type="submit" class="btn btn-primary" disabled={saving || !form.name.trim()}>
        {#if saving}<LoaderCircle size={14} class="animate-spin" />{/if}
        {m['common.save']()}
      </button>
    </div>
  </Modal>
{/if}

<ConfirmModal
  open={deleting !== null}
  title={m['bk.sch.delete']()}
  message={m['bk.sch.deleteMsg']({ name: deleting?.name ?? '' })}
  confirmLabel={m['common.delete']()}
  onconfirm={remove}
  oncancel={() => (deleting = null)}
/>
