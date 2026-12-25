<script lang="ts">
import { m } from '#lib/i18n.svelte.js';
import { copyText } from '#lib/clipboard.js';
import { fmtDate } from '#lib/stores/format.svelte.js';
import { onMount } from 'svelte';
import { api, type StoredFile, uploadFile } from '#lib/api.js';
import {
  Upload,
  Trash2,
  Copy,
  Check,
  HardDrive,
  File,
  FileText,
  Image,
  LoaderCircle,
} from '@lucide/svelte';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';
import PageHeader from '#lib/components/common/PageHeader.svelte';
import { toast } from '#lib/stores/toast.svelte.js';

// The engine names the type `mimetype`, and it may be null; the size, a
// bigint, arrives as a string.
interface MediaFile extends Omit<StoredFile, 'mimetype'> {
  mimetype: string | null;
  url: string;
  created_at: string;
}

let files = $state<MediaFile[]>([]);
let loading = $state(true);
let loadError = $state('');
let uploading = $state(false);
let dragging = $state(false);
let filter = $state<'all' | 'images' | 'documents'>('all');
let copied = $state<string | null>(null);
let selectedFiles = $state<Set<string>>(new Set());
let confirmState = $state<{
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  onconfirm: () => void;
}>({ open: false, title: '', message: '', onconfirm: () => {} });

// Clearing the selection when the filter changes: a file hidden by the filter
// stayed selected and would have been deleted by an operator who could no
// longer see it.
function setFilter(next: 'all' | 'images' | 'documents') {
  filter = next;
  selectedFiles = new Set();
}

const filtered = $derived(
  filter === 'all'
    ? files
    : filter === 'images'
      ? files.filter((f) => isImage(f.mimetype))
      : files.filter((f) => !isImage(f.mimetype)),
);

onMount(loadFiles);

async function loadFiles() {
  loading = true;
  try {
    const data = await api.get<{ files: MediaFile[] }>('/api/storage');
    files = data.files || [];
    loadError = '';
  } catch (err) {
    // The empty state used to be shown for a failed load as well as for an
    // empty bucket. "No files yet" over a 403 or a storage driver that is down
    // reads as "nothing was ever uploaded", which is the one conclusion an
    // operator must not draw from a screen that lists their files.
    files = [];
    loadError = err instanceof Error ? err.message : m['common.loadFailed']();
    toast.error(loadError);
  } finally {
    loading = false;
  }
}

async function upload(fileList: FileList | null) {
  if (!fileList?.length) return;
  uploading = true;
  try {
    for (const f of Array.from(fileList)) {
      await uploadFile(f).catch((err: Error) => {
        throw new Error(`${m['storage.uploadFailedNamed']({ name: f.name })}: ${err.message}`);
      });
    }
    await loadFiles();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['common.uploadFailed']());
  } finally {
    uploading = false;
  }
}

async function deleteFile(id: string, name: string) {
  confirmState = {
    open: true,
    title: m['confirm.deleteFile.title'](),
    message: m['storage.deleteMsg']({ name }),
    confirmLabel: m['common.delete'](),
    onconfirm: async () => {
      confirmState.open = false;
      try {
        await api.delete(`/api/storage/${id}`);
        files = files.filter((f) => f.id !== id);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : m['common.deleteFailed']());
      }
    },
  };
}

// The checkboxes on the cards selected files, highlighted them — and nothing
// else: `bulkDelete` was never called from anywhere. Selecting thirty files and
// looking for the button to act on them found no button.
function bulkDelete() {
  if (selectedFiles.size === 0) return;
  const ids = [...selectedFiles];
  confirmState = {
    open: true,
    title: m['storage.bulkDeleteTitle'](),
    message: m['storage.bulkDeleteMsg']({ count: ids.length }),
    confirmLabel: m['common.delete'](),
    onconfirm: async () => {
      confirmState.open = false;
      let failed = 0;
      for (const id of ids) {
        try {
          await api.delete(`/api/storage/${id}`);
        } catch {
          failed++;
        }
      }
      // One line for the batch, and it says how many did not go. Toasting per
      // file buries the count under identical messages.
      if (failed > 0) toast.error(m['storage.bulkDeleteFailed']({ count: failed }));
      selectedFiles = new Set();
      await loadFiles();
    },
  };
}

async function copyUrl(url: string, id: string) {
  if (!(await copyText(url))) return;
  copied = id;
  setTimeout(() => (copied = null), 2000);
}

function fmt(size: number | string) {
  const bytes = Number(size);
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function isImage(mime: string | null) {
  return !!mime?.startsWith('image/');
}
function isPdf(mime: string | null) {
  return !!mime?.includes('pdf');
}

let previewFile = $state<MediaFile | null>(null);

function openPreview(file: MediaFile) {
  if (isPdf(file.mimetype) || isImage(file.mimetype)) previewFile = file;
}
</script>

<div class="space-y-6">
 <PageHeader title={m['stor.title']()} subtitle={m['media.subtitle']()} count={files.length}>
  <label class={['btn btn-primary btn-sm cursor-pointer', { loading: uploading }]}>
  {#if uploading}<LoaderCircle size={16} class="animate-spin" />{:else}<Upload size={16} />{/if}
  {m['common.upload']()}
  <input type="file" class="hidden" multiple
  onchange={(e) => upload((e.target as HTMLInputElement).files)}
  disabled={uploading} />
  </label>
 </PageHeader>

 <!-- Drag & Drop zone -->
 <div
 class="border-2 border-dashed rounded-xl p-10 text-center transition-[border-color,background-color] cursor-default
 {dragging ? 'border-primary bg-primary/5 scale-[1.01]' : 'border-base-300 hover:border-base-content/20'}"
 ondragover={(e) => { e.preventDefault(); dragging = true; }}
 ondragleave={() => (dragging = false)}
 ondrop={(e) => { e.preventDefault(); dragging = false; upload(e.dataTransfer?.files || null); }}
 role="region" aria-label={m['media.dropZone']()}
 >
 <HardDrive size={36} class="mx-auto mb-2 opacity-30" />
 <p class="text-sm text-base-content/65">{m['media.dropHere']()}</p>
 </div>

 <!-- Filter tabs -->
 <div class="tabs tabs-bordered">
 {#each [['all', m['common.filter.all']()], ['images', m['storage.filterImages']()], ['documents', m['storage.filterDocuments']()]] as [id, label]}
 <button class="tab {filter === id ? 'tab-active' : ''}" onclick={() => setFilter(id as 'all' | 'images' | 'documents')}>
 {label}
 <span class="ml-1 badge badge-sm badge-ghost">
 {id === 'all' ? files.length :
 id === 'images' ? files.filter(f => isImage(f.mimetype)).length :
 files.filter(f => !isImage(f.mimetype)).length}
 </span>
 </button>
 {/each}
 </div>

 <!-- Selection bar — the action the checkboxes were always missing. -->
 {#if selectedFiles.size > 0}
 <div class="flex items-center justify-between rounded-lg border border-base-300 bg-base-200 px-4 py-2">
 <span class="text-sm">{m['storage.selectedCount']({ count: selectedFiles.size })}</span>
 <div class="flex gap-2">
 <button class="btn btn-ghost btn-sm" onclick={() => (selectedFiles = new Set())}>{m['common.cancel']()}</button>
 <button class="btn btn-error btn-sm gap-1" onclick={bulkDelete}>
 <Trash2 size={14} /> {m['common.delete']()}
 </button>
 </div>
 </div>
 {/if}

 {#if loading}
 <div class="flex justify-center py-16"><LoaderCircle size={32} class="animate-spin text-primary" /></div>
 {:else if loadError}
 <div class="alert alert-error">
 <span>{loadError}</span>
 <button class="btn btn-sm btn-ghost" onclick={loadFiles}>{m['common.retry']()}</button>
 </div>
 {:else if filtered.length === 0}
 <div class="text-center py-16 text-base-content/65">
 <File size={48} class="mx-auto mb-3" />
 <p class="text-sm">{filter === 'all'
   ? m['storage.noFiles']()
   : m['storage.noFilesOfKind']({ kind: filter })}</p>
 </div>
 {:else}
 <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
 {#each filtered as file}
 <div class="card bg-base-100 overflow-hidden relative group {selectedFiles.has(file.id) ? 'ring-2 ring-primary' : ''}">
 <!-- Checkbox overlay -->
 <div class="absolute top-2 left-2 z-10 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity {selectedFiles.has(file.id) ? 'opacity-100' : ''}">
 <input type="checkbox" class="checkbox checkbox-xs checkbox-primary"
 aria-label={file.original_name}
 checked={selectedFiles.has(file.id)}
 onclick={(e: MouseEvent) => {
 e.stopPropagation();
 const next = new Set(selectedFiles);
 if ((e.currentTarget as HTMLInputElement).checked) next.add(file.id);
 else next.delete(file.id);
 selectedFiles = next;
 }} />
 </div>
 <!-- Thumbnail -->
 <button
   class="h-36 w-full bg-base-300 flex items-center justify-center overflow-hidden cursor-pointer hover:opacity-80 transition-opacity"
   onclick={() => openPreview(file)}
   aria-label={m['media.previewNamed']({ name: file.original_name })}
 >
   {#if isImage(file.mimetype)}
     <img src={file.url} alt={file.original_name} class="w-full h-full object-cover" loading="lazy" />
   {:else if isPdf(file.mimetype)}
     <FileText size={36} class="opacity-30" />
   {:else}
     <File size={36} class="opacity-30" />
   {/if}
 </button>
 <!-- Info -->
 <div class="p-3 space-y-2">
 <div>
 <p class="text-sm font-medium truncate" title={file.original_name}>{file.original_name}</p>
 <div class="flex justify-between text-xs text-base-content/65">
 <span>{fmt(file.size)}</span>
 <span>{fmtDate(file.created_at)}</span>
 </div>
 </div>
 <div class="flex gap-1">
 <button class="btn btn-ghost btn-xs flex-1 text-xs" onclick={() => copyUrl(file.url, file.id)}>
 {#if copied === file.id}<Check size={13} class="text-success" /> {m['common.copied']()}
 {:else}<Copy size={13} /> {m['storage.copyUrl']()}{/if}
 </button>
 <button class="btn btn-ghost btn-xs text-error" aria-label={`${m['common.delete']()} ${file.original_name}`} onclick={() => deleteFile(file.id, file.original_name)}>
 <Trash2 size={13} />
 </button>
 </div>
 </div>
 </div>
 {/each}
 </div>
 {/if}
</div>

<ConfirmModal
 open={confirmState.open}
 title={confirmState.title}
 message={confirmState.message}
 confirmLabel={confirmState.confirmLabel ?? m['common.confirm']()}
 onconfirm={confirmState.onconfirm}
 oncancel={() => (confirmState.open = false)}
/>

{#if previewFile}
  <div class="modal modal-open">
    <div class="modal-box max-w-4xl w-full">
      <div class="flex items-center justify-between mb-3">
        <h3 class="font-semibold truncate">{previewFile.original_name}</h3>
        <button class="btn btn-ghost btn-sm btn-square" onclick={() => previewFile = null} aria-label={m['media.closePreview']()}>✕</button>
      </div>

      {#if isImage(previewFile.mimetype)}
        <img src={previewFile.url} alt={previewFile.original_name} class="w-full rounded" />
      {:else if isPdf(previewFile.mimetype)}
        <iframe src={previewFile.url} title={previewFile.original_name} class="w-full rounded border border-base-300" style="height:70vh"></iframe>
      {/if}
    </div>
    <button class="modal-backdrop" aria-label={m['common.close']()} onclick={() => previewFile = null}></button>
  </div>
{/if}
