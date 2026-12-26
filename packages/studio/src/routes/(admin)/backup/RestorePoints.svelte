<script lang="ts">
/**
 * Named moments to take the whole database back to (`/api/backup/pitr`). The
 * engine keeps the names and fills in the steps; the operator does the restore
 * on the server, with the WAL archive PostgreSQL makes.
 */
import { onMount } from 'svelte';
import { History, LoaderCircle, Plus, Trash2 } from '@lucide/svelte';
import { api } from '#lib/api.js';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';
import Modal from '#lib/components/common/Modal.svelte';
import { m } from '#lib/i18n.svelte.js';
import { fmtDateTime, instantOf } from '#lib/stores/format.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';

interface RestorePoint {
  id: string;
  name: string;
  description: string | null;
  recorded_at: string;
}
interface Steps {
  target_time: string;
  instructions: string[];
  warning: string;
}

let points = $state<RestorePoint[]>([]);
let archive = $state('');
let loadError = $state('');
let busy = $state(false);

/** The point being made, and the one being deleted. */
let draft = $state<{ name: string; description: string } | null>(null);
let deleting = $state<RestorePoint | null>(null);

/** Where to go back to: a point, or a time typed in. */
let back = $state<{ point: RestorePoint | null; time: string; path: string } | null>(null);
let steps = $state<Steps | null>(null);

const reason = (e: unknown) => (e instanceof Error ? e.message : m['common.unexpectedError']());

async function load() {
  try {
    const [list, conf] = await Promise.all([
      api.get<{ restore_points: RestorePoint[] }>('/api/backup/pitr/restore-points'),
      api.get<{ config: { wal_archive_path: string | null } }>('/api/backup/pitr/config'),
    ]);
    points = list.restore_points;
    archive = conf.config.wal_archive_path ?? '';
    loadError = '';
  } catch (e) {
    loadError = reason(e);
  }
}
onMount(load);

async function during(work: () => Promise<unknown>) {
  busy = true;
  try {
    await work();
  } catch (e) {
    toast.error(reason(e));
  } finally {
    busy = false;
  }
}

const create = () =>
  during(async () => {
    if (!draft) return;
    await api.post('/api/backup/pitr/restore-points', {
      name: draft.name.trim(),
      ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
    });
    draft = null;
    await load();
  });

const remove = () =>
  during(async () => {
    const point = deleting;
    deleting = null;
    if (!point) return;
    await api.delete(`/api/backup/pitr/restore-points/${point.id}`);
    await load();
  });

function goBack(point: RestorePoint | null) {
  steps = null;
  back = { point, time: '', path: archive };
}

const showSteps = () =>
  during(async () => {
    if (!back) return;
    const path = back.path.trim();
    if (path !== archive) {
      await api.patch('/api/backup/pitr/config', { wal_archive_path: path });
      archive = path;
    }
    steps = await api.post<Steps>(
      '/api/backup/pitr/restore',
      back.point
        ? { restore_point_id: back.point.id }
        : { target_time: instantOf(back.time) ?? '' },
    );
  });
</script>

<section class="card bg-base-100 border border-base-300" aria-labelledby="restore-points">
  <div class="card-body p-4 gap-3">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <h2 id="restore-points" class="text-base font-semibold">{m['bk.rp.title']()}</h2>
      <div class="flex flex-wrap gap-1">
        <button type="button" class="btn btn-ghost btn-sm" onclick={() => goBack(null)}>
          <History size={14} /> {m['bk.rp.otherTime']()}
        </button>
        <button type="button" class="btn btn-ghost btn-sm" onclick={() => (draft = { name: '', description: '' })}>
          <Plus size={14} /> {m['bk.rp.new']()}
        </button>
      </div>
    </div>
    <p class="text-sm text-base-content/65">{m['bk.rp.hint']()}</p>
    {#if loadError}
      <p class="text-sm text-error" role="alert">{loadError}</p>
    {:else if points.length === 0}
      <p class="text-sm text-base-content/65">{m['bk.rp.none']()}</p>
    {:else}
      <ul class="divide-y divide-base-300">
        {#each points as p (p.id)}
          <li class="flex flex-wrap items-center gap-3 py-2">
            <div class="flex-1 min-w-48">
              <span class="font-medium text-sm">{p.name}</span>
              <span class="text-sm text-base-content/65">{fmtDateTime(p.recorded_at)}</span>
              {#if p.description}<p class="text-xs text-base-content/65 mt-0.5 break-words">{p.description}</p>{/if}
            </div>
            <div class="flex gap-1">
              <button type="button" class="btn btn-ghost btn-xs" onclick={() => goBack(p)} aria-label="{m['bk.rp.back']()}: {p.name}">
                <History size={14} /> {m['bk.rp.back']()}
              </button>
              <button type="button" class="btn btn-ghost btn-xs text-error" onclick={() => (deleting = p)} aria-label="{m['common.delete']()}: {p.name}" title={m['common.delete']()}>
                <Trash2 size={14} />
              </button>
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  </div>
</section>

{#if draft}
  <Modal bind:open={() => draft !== null, (o) => { if (!o) draft = null; }} title={m['bk.rp.new']()} size="md" onSubmit={create}>
    <div class="space-y-3">
      <div class="form-control">
        <label class="label" for="rp-name"><span class="label-text">{m['common.col.name']()} *</span></label>
        <input id="rp-name" class="input w-full" maxlength="255" bind:value={draft.name} required />
      </div>
      <div class="form-control">
        <label class="label" for="rp-text"><span class="label-text">{m['common.col.description']()}</span></label>
        <input id="rp-text" class="input w-full" bind:value={draft.description} />
      </div>
    </div>
    <div class="modal-action">
      <button type="button" class="btn btn-ghost" onclick={() => (draft = null)}>{m['common.cancel']()}</button>
      <button type="submit" class="btn btn-primary" disabled={busy || !draft.name.trim()}>
        {#if busy}<LoaderCircle size={14} class="animate-spin" />{/if}
        {m['common.create']()}
      </button>
    </div>
  </Modal>
{/if}

{#if back}
  <Modal
    bind:open={() => back !== null, (o) => { if (!o) back = null; }}
    title={back.point ? `${m['bk.rp.back']()}: ${back.point.name}` : m['bk.rp.otherTime']()}
    size="lg"
    onSubmit={showSteps}
  >
    {#if steps}
      <div class="space-y-3 text-sm">
        <p class="text-error font-medium">{m['bk.rp.warning']({ when: fmtDateTime(steps.target_time) })}</p>
        <ol class="space-y-2">
          {#each steps.instructions as line (line)}
            <li class="whitespace-pre-wrap break-words">{line}</li>
          {/each}
        </ol>
      </div>
      <div class="modal-action">
        <button type="button" class="btn btn-ghost" onclick={() => (back = null)}>{m['common.close']()}</button>
      </div>
    {:else}
      <div class="space-y-3">
        <p class="text-sm text-base-content/65">{m['bk.rp.byHand']()}</p>
        {#if !back.point}
          <div class="form-control">
            <label class="label" for="rp-time"><span class="label-text">{m['bk.rp.time']()} *</span></label>
            <input id="rp-time" type="datetime-local" step="1" class="input w-full" bind:value={back.time} required />
          </div>
        {/if}
        <div class="form-control">
          <label class="label" for="rp-path"><span class="label-text">{m['bk.rp.path']()} *</span></label>
          <input id="rp-path" class="input w-full font-mono" placeholder="/var/lib/postgresql/wal-archive" bind:value={back.path} required />
        </div>
      </div>
      <div class="modal-action">
        <button type="button" class="btn btn-ghost" onclick={() => (back = null)}>{m['common.cancel']()}</button>
        <button type="submit" class="btn btn-primary" disabled={busy || !back.path.trim() || (!back.point && !back.time)}>
          {#if busy}<LoaderCircle size={14} class="animate-spin" />{/if}
          {m['bk.rp.steps']()}
        </button>
      </div>
    {/if}
  </Modal>
{/if}

<ConfirmModal
  open={deleting !== null}
  title={m['bk.rp.delete']()}
  message={m['bk.rp.deleteMsg']({ name: deleting?.name ?? '' })}
  confirmLabel={m['common.delete']()}
  onconfirm={remove}
  oncancel={() => (deleting = null)}
/>
