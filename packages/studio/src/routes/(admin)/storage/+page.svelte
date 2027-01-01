<script lang="ts">
import { m } from '#lib/i18n.svelte.js';
import { copyText } from '#lib/clipboard.js';
import { ENGINE_URL } from '#lib/config.js';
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
  Download,
  Folder,
  FolderInput,
  FolderPlus,
  Globe,
  Lock,
  Pencil,
  Users,
} from '@lucide/svelte';
import { openFile } from '#lib/view/engine.js';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';
import Modal from '#lib/components/common/Modal.svelte';
import PageHeader from '#lib/components/common/PageHeader.svelte';
import { toast } from '#lib/stores/toast.svelte.js';

// The engine names the type `mimetype`, and it may be null; the size, a
// bigint, arrives as a string.
interface MediaFile extends Omit<StoredFile, 'mimetype'> {
  mimetype: string | null;
  url: string;
  storage_path: string;
  folder_id: string | null;
  visibility: 'personal' | 'tenant';
  created_at: string;
}
interface MediaFolder {
  id: string;
  name: string;
  parent_id: string | null;
}

const PAGE = 100;

let files = $state<MediaFile[]>([]);
let more = $state(false);
let loadingMore = $state(false);
let folders = $state<MediaFolder[]>([]);
/** The folder that is open; `null` at the top level. */
let folder = $state<string | null>(null);
let quota = $state<{ used_bytes: number; quota_bytes: number } | null>(null);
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

const inside = $derived(folders.filter((f) => f.parent_id === folder));
/** From the top level to the folder that is open. */
const path = $derived.by(() => {
  const crumbs: MediaFolder[] = [];
  for (let at = folder; at && crumbs.length < folders.length; ) {
    const f = folders.find((x) => x.id === at);
    if (!f) break;
    crumbs.unshift(f);
    at = f.parent_id;
  }
  return crumbs;
});

onMount(() => {
  loadFolders();
  loadFiles();
});

function openFolder(id: string | null) {
  folder = id;
  selectedFiles = new Set();
  loadFiles();
}

async function loadFolders() {
  try {
    folders = (await api.get<{ folders: MediaFolder[] }>('/api/storage/folders')).folders ?? [];
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['common.loadFailed']());
  }
}

async function loadQuota() {
  // Said under the title; the files are listed without it.
  quota = await api.get<NonNullable<typeof quota>>('/api/storage/quota').catch(() => null);
}

async function pageOf(at: string | null, page: number): Promise<MediaFile[]> {
  const query = new URLSearchParams({ limit: String(PAGE), page: String(page) });
  if (at) query.set('folder_id', at);
  return (await api.get<{ files: MediaFile[] }>(`/api/storage?${query}`)).files ?? [];
}

async function loadFiles() {
  const at = folder;
  loading = true;
  loadQuota();
  try {
    const page = await pageOf(at, 1);
    if (at !== folder) return;
    files = page;
    more = page.length === PAGE;
    loadError = '';
  } catch (err) {
    if (at !== folder) return;
    // The empty state used to be shown for a failed load as well as for an
    // empty bucket. "No files yet" over a 403 or a storage driver that is down
    // reads as "nothing was ever uploaded", which is the one conclusion an
    // operator must not draw from a screen that lists their files.
    files = [];
    more = false;
    loadError = err instanceof Error ? err.message : m['common.loadFailed']();
    toast.error(loadError);
  } finally {
    if (at === folder) loading = false;
  }
}

async function loadMore() {
  const at = folder;
  loadingMore = true;
  try {
    // Counted from what is shown: a file deleted here moves the others up.
    const page = await pageOf(at, Math.floor(files.length / PAGE) + 1);
    if (at !== folder) return;
    const shown = new Set(files.map((f) => f.id));
    files = [...files, ...page.filter((f) => !shown.has(f.id))];
    more = page.length === PAGE;
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['common.loadFailed']());
  } finally {
    loadingMore = false;
  }
}

/** The folder being named: a new one without `id`. */
let naming = $state<{ was?: MediaFolder; name: string; to: string } | null>(null);
let namingBusy = $state(false);

async function saveFolder(e: SubmitEvent) {
  e.preventDefault();
  const name = naming?.name.trim();
  if (!naming || !name) return;
  namingBusy = true;
  try {
    const { was, to } = naming;
    if (was) {
      await api.patch(`/api/storage/folders/${was.id}`, {
        name,
        ...((was.parent_id ?? '') !== to ? { parent_id: to || null } : {}),
      });
    } else await api.post('/api/storage/folders', { name, parent_id: folder });
    naming = null;
    await loadFolders();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['common.saveFailed']());
  } finally {
    namingBusy = false;
  }
}

function deleteFolder(f: MediaFolder) {
  confirmState = {
    open: true,
    title: m['storage.deleteFolderTitle'](),
    message: m['storage.deleteFolderMsg']({ name: f.name }),
    confirmLabel: m['common.delete'](),
    onconfirm: async () => {
      confirmState.open = false;
      try {
        await api.delete(`/api/storage/folders/${f.id}`);
        await Promise.all([loadFolders(), loadFiles()]);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : m['common.deleteFailed']());
      }
    },
  };
}

/** Every folder by its path, for a list to choose from; `path` holds its own id and those it is in. */
const choices = $derived(
  folders
    .map((f) => {
      const names = [f.name];
      const path = [f.id];
      for (let at = f.parent_id; at && names.length < folders.length; ) {
        const up = folders.find((x) => x.id === at);
        if (!up) break;
        names.unshift(up.name);
        path.push(up.id);
        at = up.parent_id;
      }
      return { id: f.id, label: names.join(' / '), path };
    })
    .sort((a, b) => a.label.localeCompare(b.label)),
);

/** One `file` being renamed or moved, or the selected ones moved; `ending` is not typed, as it decides how a file is served. */
let changing = $state<{
  file?: MediaFile;
  ids: string[];
  name: string;
  ending: string;
  to: string;
} | null>(null);

function change(file: MediaFile) {
  const dot = file.original_name.lastIndexOf('.');
  const at = dot > 0 ? dot : file.original_name.length;
  changing = {
    file,
    ids: [file.id],
    name: file.original_name.slice(0, at),
    ending: file.original_name.slice(at),
    to: file.folder_id ?? '',
  };
}

async function saveChange(e: SubmitEvent) {
  e.preventDefault();
  if (!changing) return;
  const { file: only, ids, name, ending, to } = changing;
  const body = {
    ...(only && only.original_name !== name.trim() + ending
      ? { original_name: name.trim() + ending }
      : {}),
    ...(!only || (only.folder_id ?? '') !== to ? { folder_id: to || null } : {}),
  };
  namingBusy = true;
  let failed = '';
  if (Object.keys(body).length) {
    for (const id of ids) {
      try {
        await api.patch(`/api/storage/${id}`, body);
      } catch (err) {
        failed = err instanceof Error ? err.message : m['common.saveFailed']();
      }
    }
  }
  namingBusy = false;
  if (failed) toast.error(failed);
  // One refused keeps its dialog and what was typed; a batch shows what is left where it was.
  if (failed && only) return;
  changing = null;
  selectedFiles = new Set();
  await loadFiles();
}

/** Served to anyone from its address, for good (the engine's `isPublicKey`). */
const isPublic = (f: MediaFile) => /^\/*(public|media)\//.test(f.storage_path);

async function setVisibility(file: MediaFile) {
  const visibility = file.visibility === 'tenant' ? 'personal' : 'tenant';
  try {
    await api.patch(`/api/storage/${file.id}`, { visibility });
    file.visibility = visibility;
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['common.saveFailed']());
  }
}

/** The address of a private file is signed when asked for: the stored one ends after a day. */
async function addressOf(file: MediaFile): Promise<string> {
  if (isPublic(file)) return file.url;
  return (await api.get<{ url: string }>(`/api/storage/${file.id}/signed-url`)).url;
}

/** What `/transform` makes small; any other type is shown by its icon. */
const THUMBNAILS = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/bmp']);
let broken = $state<Set<string>>(new Set());
const thumbnail = (f: MediaFile) =>
  THUMBNAILS.has(f.mimetype ?? '') && !broken.has(f.id)
    ? `${ENGINE_URL}/api/storage/${f.id}/transform?w=480&format=webp`
    : null;

async function upload(fileList: FileList | null) {
  if (!fileList?.length) return;
  uploading = true;
  try {
    for (const f of Array.from(fileList)) {
      await uploadFile(f, { folderId: folder ?? undefined }).catch((err: Error) => {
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

async function copyUrl(file: MediaFile) {
  try {
    if (!(await copyText(await addressOf(file)))) return;
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['common.loadFailed']());
    return;
  }
  if (!isPublic(file)) toast.success(m['storage.linkForAnHour']());
  copied = file.id;
  setTimeout(() => (copied = null), 2000);
}

function fmt(size: number | string) {
  const bytes = Number(size);
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1073741824) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${(bytes / 1073741824).toFixed(1)} GB`;
}

function isImage(mime: string | null) {
  return !!mime?.startsWith('image/');
}
function isPdf(mime: string | null) {
  return !!mime?.includes('pdf');
}

let previewFile = $state<{ file: MediaFile; url: string } | null>(null);

/** An image or a PDF is shown here; any other file opens as the browser takes it. */
async function open(file: MediaFile) {
  try {
    if (isPdf(file.mimetype) || isImage(file.mimetype)) {
      previewFile = { file, url: await addressOf(file) };
    } else {
      await openFile(file.id);
    }
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['common.loadFailed']());
  }
}
</script>

<div class="space-y-6">
 <PageHeader title={m['stor.title']()} subtitle={m['media.subtitle']()} count={more ? null : files.length}>
  <div class="flex gap-2">
  <button class="btn btn-ghost btn-sm" onclick={() => (naming = { name: '', to: '' })}>
  <FolderPlus size={16} />{m['storage.newFolder']()}
  </button>
  <label class={['btn btn-primary btn-sm cursor-pointer', { loading: uploading }]}>
  {#if uploading}<LoaderCircle size={16} class="animate-spin" />{:else}<Upload size={16} />{/if}
  {m['common.upload']()}
  <input type="file" class="hidden" multiple
  onchange={(e) => upload((e.target as HTMLInputElement).files)}
  disabled={uploading} />
  </label>
  </div>
 </PageHeader>

 {#if quota}
 <p class="text-xs text-base-content/65">{m['storage.quota']({ used: fmt(quota.used_bytes), total: fmt(quota.quota_bytes) })}</p>
 {/if}

 {#if folder}
 <nav class="breadcrumbs text-sm" aria-label={m['storage.folders']()}>
 <ul>
 <li><button onclick={() => openFolder(null)}>{m['storage.topLevel']()}</button></li>
 {#each path as f, i (f.id)}
 <li>
 {#if i < path.length - 1}<button onclick={() => openFolder(f.id)}>{f.name}</button>
 {:else}<span class="font-medium" aria-current="page">{f.name}</span>{/if}
 </li>
 {/each}
 </ul>
 </nav>
 {/if}

 {#if inside.length > 0}
 <ul class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4" aria-label={m['storage.folders']()}>
 {#each inside as f (f.id)}
 <li class="card bg-base-100 flex-row items-center gap-1 p-2">
 <button class="btn btn-ghost btn-sm min-w-0 flex-1 justify-start gap-2 font-medium" onclick={() => openFolder(f.id)} title={f.name}>
 <Folder size={16} class="shrink-0" /><span class="truncate">{f.name}</span>
 </button>
 <button class="btn btn-ghost btn-xs btn-square" aria-label={`${m['storage.renameMove']()} ${f.name}`} title={m['storage.renameMove']()} onclick={() => (naming = { was: f, name: f.name, to: f.parent_id ?? '' })}><Pencil size={13} /></button>
 <button class="btn btn-ghost btn-xs btn-square text-error" aria-label={`${m['common.delete']()} ${f.name}`} onclick={() => deleteFolder(f)}><Trash2 size={13} /></button>
 </li>
 {/each}
 </ul>
 {/if}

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
 files.filter(f => !isImage(f.mimetype)).length}{more ? '+' : ''}
 </span>
 </button>
 {/each}
 </div>

 <!-- Selection bar — the action the checkboxes were always missing. -->
 {#if selectedFiles.size > 0}
 <div class="flex items-center justify-between rounded-lg border border-base-300 bg-base-200 px-4 py-2">
 <span class="text-sm">{m['common.selectedCount']({ count: selectedFiles.size })}</span>
 <div class="flex gap-2">
 <button class="btn btn-ghost btn-sm" onclick={() => (selectedFiles = new Set())}>{m['common.cancel']()}</button>
 <button class="btn btn-sm gap-1" onclick={() => (changing = { ids: [...selectedFiles], name: '', ending: '', to: folder ?? '' })}>
 <FolderInput size={14} /> {m['storage.move']()}
 </button>
 <button class="btn btn-error btn-sm gap-1" onclick={bulkDelete}>
 <Trash2 size={14} /> {m['common.delete']()}
 </button>
 </div>
 </div>
 {/if}

 {#if loading}
 <div class="flex justify-center py-16"><LoaderCircle size={32} class="animate-spin text-primary" /></div>
 {:else if loadError}
 <div role="alert" class="alert alert-error">
 <span>{loadError}</span>
 <button class="btn btn-sm btn-ghost" onclick={loadFiles}>{m['common.retry']()}</button>
 </div>
 {:else if filtered.length === 0}
 <div class="text-center py-16 text-base-content/65">
 <File size={48} class="mx-auto mb-3" />
 <p class="text-sm">{filter === 'all'
   ? folder ? m['storage.folderEmpty']() : m['storage.noFiles']()
   : m['storage.noFilesOfKind']({ kind: filter })}</p>
 </div>
 {:else}
 <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
 {#each filtered as file (file.id)}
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
   onclick={() => open(file)}
   aria-label={isPdf(file.mimetype) || isImage(file.mimetype)
     ? m['media.previewNamed']({ name: file.original_name })
     : `${m['common.open']()} ${file.original_name}`}
 >
   {#if thumbnail(file)}
     <img src={thumbnail(file)} alt={file.original_name} class="w-full h-full object-cover" loading="lazy"
       onerror={() => (broken = new Set([...broken, file.id]))} />
   {:else if isImage(file.mimetype)}
     <Image size={36} class="opacity-30" />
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
 {#if isPublic(file)}
 <p class="flex items-center gap-1 text-xs text-base-content/65"><Globe size={13} />{m['storage.seenByAnyone']()}</p>
 {:else}
 <button class="btn btn-ghost btn-xs w-full justify-start gap-1 px-0 font-normal" aria-pressed={file.visibility === 'tenant'} title={file.visibility === 'tenant' ? m['storage.makePersonal']() : m['storage.makeShared']()} onclick={() => setVisibility(file)}>
 {#if file.visibility === 'tenant'}<Users size={13} />{m['storage.seenByAll']()}{:else}<Lock size={13} />{m['storage.seenByOwner']()}{/if}
 </button>
 {/if}
 <div class="flex gap-1">
 <button class="btn btn-ghost btn-xs flex-1 text-xs" onclick={() => copyUrl(file)}>
 {#if copied === file.id}<Check size={13} class="text-success" /> {m['common.copied']()}
 {:else}<Copy size={13} /> {m['storage.copyUrl']()}{/if}
 </button>
 <button class="btn btn-ghost btn-xs" aria-label={`${m['common.open']()} ${file.original_name}`} onclick={() => openFile(file.id).catch((err) => toast.error(err.message))}>
 <Download size={13} />
 </button>
 <button class="btn btn-ghost btn-xs" aria-label={`${m['storage.renameMove']()} ${file.original_name}`} title={m['storage.renameMove']()} onclick={() => change(file)}>
 <Pencil size={13} />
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
 {#if more && !loading}
 <div class="text-center">
 <button class="btn btn-sm" onclick={loadMore} disabled={loadingMore}>
 {#if loadingMore}<LoaderCircle size={14} class="animate-spin" />{/if}{m['storage.showMore']()}
 </button>
 </div>
 {/if}
</div>

{#snippet folderSelect(list: typeof choices, value: string, set: (to: string) => void)}
 <label class="form-control">
 <span class="label-text font-medium">{m['storage.folder']()}</span>
 <select class="select w-full" bind:value={() => value, set}>
 <option value="">{m['storage.noFolder']()}</option>
 {#each list as c (c.id)}<option value={c.id}>{c.label}</option>{/each}
 </select>
 </label>
{/snippet}

{#if naming}
<Modal bind:open={() => naming !== null, (o) => { if (!o) naming = null; }} title={naming.was ? m['storage.renameMove']() : m['storage.newFolder']()}>
 <form class="space-y-4" onsubmit={saveFolder}>
 <label class="form-control">
 <span class="label-text font-medium">{m['storage.folderName']()}</span>
 <!-- svelte-ignore a11y_autofocus -->
 <input class="input w-full" required maxlength="255" autofocus bind:value={naming.name} />
 </label>
 {#if naming.was}
 {@render folderSelect(choices.filter((c) => !c.path.includes(naming!.was!.id)), naming.to, (to) => { if (naming) naming.to = to; })}
 {/if}
 <div class="flex justify-end gap-2">
 <button type="button" class="btn btn-ghost btn-sm" onclick={() => (naming = null)}>{m['common.cancel']()}</button>
 <button class="btn btn-primary btn-sm" disabled={namingBusy || !naming.name.trim()}>{m['common.save']()}</button>
 </div>
 </form>
</Modal>
{/if}

{#if changing}
<Modal bind:open={() => changing !== null, (o) => { if (!o) changing = null; }} title={changing.file ? m['storage.renameMove']() : `${m['storage.move']()}: ${m['common.selectedCount']({ count: changing.ids.length })}`}>
 <form class="space-y-4" onsubmit={saveChange}>
 {#if changing.file}
 <label class="form-control">
 <span class="label-text font-medium">{m['common.col.name']()}</span>
 <span class="input w-full"><input class="grow" required maxlength={255 - changing.ending.length} bind:value={changing.name} /><span class="text-base-content/65">{changing.ending}</span></span>
 </label>
 {/if}
 {@render folderSelect(choices, changing.to, (to) => { if (changing) changing.to = to; })}
 <div class="flex justify-end gap-2">
 <button type="button" class="btn btn-ghost btn-sm" onclick={() => (changing = null)}>{m['common.cancel']()}</button>
 <button class="btn btn-primary btn-sm" disabled={namingBusy || (changing.file && !changing.name.trim())}>{m['common.save']()}</button>
 </div>
 </form>
</Modal>
{/if}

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
        <h3 class="font-semibold truncate">{previewFile.file.original_name}</h3>
        <button class="btn btn-ghost btn-sm btn-square" onclick={() => previewFile = null} aria-label={m['media.closePreview']()}>✕</button>
      </div>

      {#if isImage(previewFile.file.mimetype)}
        <img src={previewFile.url} alt={previewFile.file.original_name} class="w-full rounded" />
      {:else if isPdf(previewFile.file.mimetype)}
        <iframe src={previewFile.url} title={previewFile.file.original_name} class="w-full rounded border border-base-300" style="height:70vh"></iframe>
      {/if}
    </div>
    <button class="modal-backdrop" aria-label={m['common.close']()} onclick={() => previewFile = null}></button>
  </div>
{/if}
