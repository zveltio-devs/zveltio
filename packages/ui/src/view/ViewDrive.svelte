<script lang="ts">
/**
 * `files`: the engine's stored files, by folder, as the signed-in user (ADR
 * 0109). Folders, upload, open, share, delete and the space used are the file
 * API's, and every refusal is the engine's. The view adds its actions on a file
 * (`rowActions`) and a star (`mark`, a record of the extension's collection).
 */
import {
  FolderPlus,
  Folder as FolderIcon,
  Star,
  Trash2,
  Upload,
  Users,
  Pencil,
} from '@lucide/svelte';
import type { FilesView, ViewScope } from '@zveltio/sdk/view';
import { type Folder, fileSize, folderTrail } from '@zveltio/sdk/view/reader';
import ConfirmModal from './ConfirmModal.svelte';
import { createExtensionConfirm } from './confirm.svelte.js';
import { openFile, type ViewHost } from './engine.js';
import { api, dataApi, fmtDateTime, i18n, m, toast, uploadFile } from './host.js';
import Modal from './Modal.svelte';
import ViewButtons from './ViewButtons.svelte';

interface Props {
  view: FilesView;
  host: ViewHost;
  scope: ViewScope;
}
const { view, host, scope }: Props = $props();

type FileRow = {
  id: string;
  original_name: string;
  size: number | string;
  mimetype: string;
  visibility: string;
  created_at: string;
};
/** The most the engine answers at once. */
const PAGE = 200;

let folder = $state<string | undefined>();
let pages = $state(1);
let folders = $state.raw<Folder[]>([]);
let files = $state.raw<FileRow[]>([]);
let marks = $state.raw<Record<string, string>>({});
let quota = $state.raw<{ used_bytes: number; quota_bytes: number } | null>(null);
let more = $state(false);
let loading = $state(true);
let error = $state<string | null>(null);
let busy = $state(false);
/** Percent sent of a file large enough to go in parts. */
let progress = $state<number | null>(null);
/** The folder being named: `id` for one that exists. */
let naming = $state<{ id?: string; name: string } | null>(null);
let picker = $state<HTMLInputElement>();

const trail = $derived(folderTrail(folders, folder));
const inside = $derived(folders.filter((f) => (f.parent_id ?? undefined) === folder));
const { confirmState, askConfirm, runConfirmAction, cancelConfirm } = createExtensionConfirm();
const seg = encodeURIComponent;

let seq = 0;
$effect(() => {
  const at = folder;
  const wanted = pages;
  const mark = view.mark;
  void host.version;
  const mine = ++seq;
  const page = (n: number) =>
    api.get<{ files: FileRow[] }>(
      `/api/storage?limit=${PAGE}&page=${n}${at ? `&folder_id=${seg(at)}` : ''}`,
    );
  Promise.all([
    Promise.all(Array.from({ length: wanted }, (_, i) => page(i + 1))),
    api.get<{ folders: Folder[] }>('/api/storage/folders'),
    // Who may not read the marks has none.
    mark
      ? dataApi.list(mark.collection, { limit: 500 }).catch(() => ({ records: [] }))
      : { records: [] },
    api.get<{ used_bytes: number; quota_bytes: number }>('/api/storage/quota').catch(() => null),
  ])
    .then(([read, all, marked, space]) => {
      if (mine !== seq) return;
      // A file stored between two reads moves the rest down a page: shown once.
      files = [...new Map(read.flatMap((p) => p.files).map((f) => [f.id, f])).values()];
      more = read.at(-1)?.files.length === PAGE;
      folders = all.folders;
      marks = mark
        ? Object.fromEntries(
            (marked.records as Record<string, unknown>[]).map((r) => [
              String(r[mark.field]),
              String(r.id),
            ]),
          )
        : {};
      quota = space;
      error = null;
    })
    .catch((e: Error) => {
      if (mine === seq) error = e.message || m['ext.loadFailed']();
    })
    .finally(() => {
      if (mine === seq) loading = false;
    });
});

function go(id: string | undefined) {
  folder = id;
  pages = 1;
  files = [];
  loading = true;
}

/** Runs one change, says why when it is refused, and reads again. */
async function change(fn: () => Promise<unknown>): Promise<boolean> {
  busy = true;
  try {
    await fn();
    return true;
  } catch (e) {
    toast.error((e as Error).message || m['common.failed']());
    return false;
  } finally {
    busy = false;
    host.version++;
  }
}

const upload = (list: File[]) =>
  change(async () => {
    try {
      for (const f of list)
        await uploadFile(f, {
          folderId: folder,
          onProgress: (sent, total) => (progress = Math.round((sent / total) * 100)),
        });
    } finally {
      progress = null;
    }
  });

async function saveFolder() {
  const n = naming;
  const name = n?.name.trim();
  if (!n || !name) return;
  const saved = await change(() =>
    n.id
      ? api.patch(`/api/storage/folders/${seg(n.id)}`, { name })
      : api.post('/api/storage/folders', { name, parent_id: folder ?? null }),
  );
  if (saved) naming = null;
}

const share = (f: FileRow) =>
  change(() =>
    api.patch(`/api/storage/${seg(f.id)}`, {
      visibility: f.visibility === 'tenant' ? 'personal' : 'tenant',
    }),
  );
const star = (f: FileRow, { collection, field }: NonNullable<FilesView['mark']>) =>
  change(() =>
    marks[f.id]
      ? dataApi.delete(collection, marks[f.id])
      : dataApi.create(collection, { [field]: f.id }),
  );
const open = (f: FileRow) =>
  openFile(f.id).catch((e: Error) => toast.error(e.message || m['common.failed']()));
const removal = { confirmClass: 'btn-error' };
</script>

{#snippet tool(label: string, Icon: typeof Star, press: () => void, on?: boolean)}
  <button
    type="button"
    class="btn btn-ghost btn-xs"
    title={label}
    aria-label={label}
    aria-pressed={on}
    disabled={busy}
    onclick={(e) => {
      e.stopPropagation();
      press();
    }}
  >
    <Icon size={14} fill={on && Icon === Star ? 'currentColor' : 'none'} class={on ? 'text-primary' : ''} />
  </button>
{/snippet}

<div class="space-y-3" data-testid="view-files">
  <div class="flex flex-wrap items-center gap-2">
    <nav class="breadcrumbs min-w-0 flex-1 text-sm" aria-label={m['storage.folder']()}>
      <ul>
        <li><button type="button" class="link link-hover" onclick={() => go(undefined)}>{m['storage.topLevel']()}</button></li>
        {#each trail as f (f.id)}
          <li><button type="button" class="link link-hover" aria-current={f.id === folder ? 'page' : undefined} onclick={() => go(f.id)}>{f.name}</button></li>
        {/each}
      </ul>
    </nav>
    {#if quota}
      <span class="text-sm text-base-content/65">
        {m['storage.quota']({ used: fileSize(quota.used_bytes, i18n.locale), total: fileSize(quota.quota_bytes, i18n.locale) })}
      </span>
    {/if}
    {#if progress !== null}
      <progress class="progress progress-primary w-32" value={progress} max="100" aria-label={m['common.uploading']()}></progress>
    {/if}
    <button type="button" class="btn btn-sm" disabled={busy} onclick={() => (naming = { name: '' })}>
      <FolderPlus size={16} />{m['storage.newFolder']()}
    </button>
    <button type="button" class="btn btn-primary btn-sm" disabled={busy} onclick={() => picker?.click()}>
      <Upload size={16} />{m['common.upload']()}
    </button>
    <input
      bind:this={picker}
      type="file"
      multiple
      class="hidden"
      aria-label={m['common.upload']()}
      onchange={(e) => {
        const list = [...(e.currentTarget.files ?? [])];
        e.currentTarget.value = '';
        if (list.length) void upload(list);
      }}
    />
  </div>

  {#if error}
    <div class="alert alert-error text-sm">{error}</div>
  {:else if loading && !files.length}
    <span class="loading loading-spinner loading-sm"></span>
  {:else if !inside.length && !files.length}
    <p class="py-6 text-center text-sm text-base-content/65">{m['storage.folderEmpty']()}</p>
  {:else}
    <ul class="divide-y divide-base-200">
      {#each inside as f (f.id)}
        <li class="flex flex-wrap items-center gap-2 py-2" data-folder={f.id}>
          <button type="button" class="link link-hover flex min-w-0 flex-1 items-center gap-2 text-left" onclick={() => go(f.id)}>
            <FolderIcon size={16} class="shrink-0" /><span class="truncate">{f.name}</span>
          </button>
          {@render tool(`${m['common.rename']()}: ${f.name}`, Pencil, () => (naming = { id: f.id, name: f.name }))}
          {@render tool(`${m['common.delete']()}: ${f.name}`, Trash2, () =>
            askConfirm(m['storage.deleteFolderMsg']({ name: f.name }), async () => void (await change(() => api.delete(`/api/storage/folders/${seg(f.id)}`))), removal))}
        </li>
      {/each}
      {#each files as f (f.id)}
        {const shared = $derived(f.visibility === 'tenant')}
        <li
          class={['flex flex-wrap items-center gap-2 py-2', { 'bg-base-200': view.id && host.scope.selected[view.id] === f.id }]}
          data-file={f.id}
        >
          <button
            type="button"
            class="link link-hover min-w-40 flex-1 truncate text-left"
            title={f.original_name}
            onclick={() => {
              // In a split a file is chosen for the panes after it; its name there opens nothing.
              if (view.id) host.scope.selected[view.id] = f.id;
              else void open(f);
            }}>{f.original_name}</button
          >
          <span class="text-xs whitespace-nowrap text-base-content/65 tabular-nums">
            {fileSize(f.size, i18n.locale)} · {fmtDateTime(f.created_at)}
          </span>
          {#if view.mark}
            {const mark = $derived(view.mark)}
            {@render tool(`${host.t(mark.label)}: ${f.original_name}`, Star, () => void star(f, mark), !!marks[f.id])}
          {/if}
          {@render tool(shared ? m['storage.makePersonal']() : m['storage.makeShared'](), Users, () => void share(f), shared)}
          {#if view.id}
            <button type="button" class="btn btn-xs btn-outline" onclick={() => void open(f)}>{m['common.open']()}</button>
          {/if}
          <ViewButtons buttons={view.rowActions} {host} scope={{ ...scope, folder, record: f }} size="xs" />
          {@render tool(`${m['common.delete']()}: ${f.original_name}`, Trash2, () =>
            askConfirm(m['storage.deleteMsg']({ name: f.original_name }), async () => void (await change(() => api.delete(`/api/storage/${seg(f.id)}`))), removal))}
        </li>
      {/each}
    </ul>
    {#if more}
      <button type="button" class="btn btn-sm" disabled={busy} onclick={() => pages++}>{m['view.loadMore']()}</button>
    {/if}
  {/if}
</div>

<ConfirmModal open={confirmState.open} title={confirmState.title} message={confirmState.message}
  confirmLabel={confirmState.confirmLabel} confirmClass={confirmState.confirmClass}
  onconfirm={runConfirmAction} oncancel={cancelConfirm} />

{#if naming}
  <Modal open={true} size="sm" title={naming.id ? m['common.rename']() : m['storage.newFolder']()} onClose={() => (naming = null)} onSubmit={saveFolder}>
    <label class="form-control">
      <span class="label-text mb-1">{m['storage.folderName']()}</span>
      <input class="input input-bordered w-full" maxlength="255" required bind:value={naming.name} />
    </label>
    <div class="mt-4 flex justify-end">
      <button type="submit" class="btn btn-primary btn-sm" disabled={busy}>{m['common.save']()}</button>
    </div>
  </Modal>
{/if}
