<script lang="ts">
import { goto, invalidateAll } from '$app/navigation';
import CollectionForm from '@zveltio/ui/CollectionForm.svelte';
import { dateTimeText } from '@zveltio/ui/dates';
import RecordComments, { recordComments } from '@zveltio/ui/RecordComments.svelte';
import { recordLabel } from '@zveltio/sdk/view';
import { type FileHost, type LinkHost, localized, storedFiles } from '@zveltio/ui/fields';
import { toast } from '@zveltio/ui/toast';
import { withReasons } from '@zveltio/ui/view/reasons';
import { i18n, m } from '#lib/i18n.svelte.js';
import { write } from '#lib/offline-writes.svelte.js';
import { workspaceFetch } from '#lib/tenant.js';
import { client } from '#lib/zveltio.js';
import type { PageData } from './$types';

let { data }: { data: PageData } = $props();

const collection = $derived(localized(data.collection, i18n.locale));
const base = $derived(`/app/data/${encodeURIComponent(data.collection.name)}`);
const records = $derived(`/api/data/${encodeURIComponent(data.collection.name)}`);

async function send(method: string, url: string, body?: unknown) {
  const res = await workspaceFetch(fetch)(url, {
    method,
    credentials: 'include',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    // A refused record says which field and why in `errors`, with no `detail`.
    const asked = [...collection.fields, ...(collection.write_only_fields ?? [])];
    const label = (path: string) => asked.find((f) => f.name === path)?.label ?? path;
    throw new Error(
      withReasons(json?.detail, json?.errors, label) || json?.title || `HTTP ${res.status}`,
    );
  }
  return json as { id?: string; url?: string } | null;
}

/** Stored and opened as the signed-in user; the record keeps the file's id and name. */
const files: FileHost = {
  async upload(file) {
    const { file: f } = await client.storage.upload(file);
    return {
      id: f.id,
      name: String(f.original_name),
      size: Number(f.size),
      type: String(f.mimetype),
    };
  },
  async open(id) {
    const stored = await send(
      'GET',
      `${data.engineUrl}/api/storage/${encodeURIComponent(id)}/signed-url`,
    );
    window.open(stored?.url, '_blank', 'noopener');
  },
  stored: storedFiles((path) => client.get(path)),
  failed: (err) =>
    toast.show(
      err instanceof Error && err.message ? err.message : m['data.file_failed'](),
      'error',
    ),
};

const links: LinkHost = $derived({
  collections: data.collections.map((c) => localized(c, i18n.locale)),
  async search(name, text) {
    const query = new URLSearchParams({ limit: '20', ...(text ? { search: text } : {}) });
    const { records } = await client.get<{ records: { id: string }[] }>(
      `/api/data/${encodeURIComponent(name)}?${query}`,
    );
    return records.map((r) => ({ id: r.id, label: recordLabel(r) }));
  },
});

/** A write of a record: kept and sent later when the engine cannot be reached. */
const store = (method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown) =>
  write(method, path, body, (to) => send(method, `${data.engineUrl}${to}`, body));

async function save(body: Record<string, unknown>) {
  if (data.record) {
    // Nothing changed: there is nothing to write, and the engine refuses an empty write.
    if (Object.keys(body).length > 0) {
      await store('PATCH', `${records}/${encodeURIComponent(data.record.id)}`, body);
      await invalidateAll();
    }
    toast.show(m['data.saved'](), 'success');
  } else {
    const created = await store('POST', records, body);
    await goto(created?.id ? `${base}/${encodeURIComponent(created.id)}` : base);
  }
}

async function remove() {
  if (!data.record || !confirm(m['data.confirm_delete']())) return;
  await store('DELETE', `${records}/${encodeURIComponent(data.record.id)}`);
  await goto(base);
}
const title = $derived(data.record ? recordLabel(data.record) : m['data.new']());
</script>

<svelte:head><title>{title} · {collection.display_name}</title></svelte:head>

<div class="max-w-2xl space-y-4">
  <div>
    <a href={base} class="link link-hover text-sm">{collection.display_name}</a>
    <h1 class="text-2xl font-bold wrap-anywhere">{title}</h1>
  </div>

  <CollectionForm
    {collection}
    record={data.record}
    relations={data.relations}
    locale={i18n.locale}
    timezone={data.dates.timezone}
    {files}
    {links}
    onSave={save}
    onDelete={data.record ? remove : null}
    labels={{
      save: m['common.save'](),
      saving: m['common.saving'](),
      delete: m['data.delete'](),
      notANumber: (field) => m['data.not_a_number']({ field }),
      invalidJson: (field) => m['data.invalid_json']({ field }),
      tags: m['data.tags_hint'](),
      location: m['data.location_hint'](),
      invalidLocation: (field) => m['data.invalid_location']({ field }),
      vector: (size) => m['data.vector_hint']({ size }),
      invalidVector: (field) => m['data.invalid_vector']({ field }),
      file: {
        upload: m['data.file_upload'](),
        uploading: m['data.file_uploading'](),
        remove: m['data.file_remove'](),
        choose: m['data.file_choose'](),
        folder: m['data.file_folder'](),
        noFolder: m['data.file_no_folder'](),
        none: m['data.file_none'](),
        more: m['data.file_more'](),
      },
      secret: { kept: m['common.keptIfEmpty'](), clear: m['common.clear']() },
      links: {
        collection: m['data.link_collection'](),
        search: m['data.link_search'](),
        remove: m['data.file_remove'](),
        none: m['data.no_records'](),
        unnamed: m['data.link_unnamed'](),
      },
    }}
  />

  {#if data.record}
    {#key data.record.id}
      <div class="card bg-base-100 shadow">
        <div class="card-body">
          <RecordComments
            host={{
              ...recordComments(client, collection.name, data.record.id),
              mayRemove: (c) => c.user_id === data.user.id,
              date: (at) => dateTimeText(at, { ...data.dates, locale: i18n.locale }),
            }}
            labels={{
              title: m['data.comments'](),
              none: m['data.comments_none'](),
              add: m['data.comment_add'](),
              placeholder: m['data.comment_write'](),
              remove: m['data.delete'](),
              unknown: m['data.comment_unknown'](),
            }}
          />
        </div>
      </div>
    {/key}
  {/if}
</div>
