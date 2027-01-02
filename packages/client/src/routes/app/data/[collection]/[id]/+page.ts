import { error } from '@sveltejs/kit';
import { m } from '#lib/i18n.svelte.js';
import { problemText } from '#lib/engine-fetch.js';
import { read } from '#lib/offline-writes.svelte.js';
import { workspaceFetch } from '#lib/tenant.js';
import { recordLabel } from '@zveltio/sdk/view';
import type { RelationOption } from '@zveltio/ui/collection';
import { relatedCollection } from '@zveltio/ui/fields';
import type { PageLoad } from './$types';

/** One record of any collection the user may read, or `new` for an empty form. */
export const load: PageLoad = async ({ fetch: send, params, parent }) => {
  const { collections, collectionsFailed, engineUrl } = await parent();
  const fetch = workspaceFetch(send);
  const collection = collections.find((c) => c.name === params.collection);
  if (!collection) {
    error(
      collectionsFailed ? 503 : 404,
      collectionsFailed ? m['app.collections_failed']() : m['data.collection_not_found'](),
    );
  }
  /**
   * The records each relation may link, by field: the first 200 the user may
   * read. A collection they may not read gives no list, and the form then takes
   * the id as typed.
   */
  const relations: Record<string, RelationOption[]> = {};
  await Promise.all(
    collection.fields.map(async (f) => {
      const target = f.readonly ? null : relatedCollection(f);
      if (!target) return;
      const path = `/api/data/${encodeURIComponent(target)}?limit=200`;
      // One with no kept answer and no connection takes the id as typed, too.
      const { records } = await read<{ records?: Array<{ id: string }> }>(path, async () => {
        const res = await fetch(`${engineUrl}${path}`, { credentials: 'include' });
        return res.ok ? res.json() : {};
      }).catch(() => ({ records: undefined }));
      if (!records) return;
      relations[f.name] = records.map((r) => ({ id: r.id, label: recordLabel(r) }));
    }),
  );
  if (params.id === 'new') return { collection, record: null, relations };

  // The records an `m2a` field links to are named by what `expand` brings.
  const linked = collection.fields.filter((f) => f.type === 'm2a').map((f) => f.name);
  const expand = linked.length > 0 ? `?expand=${encodeURIComponent(linked.join(','))}` : '';
  const path = `/api/data/${encodeURIComponent(collection.name)}/${encodeURIComponent(params.id)}${expand}`;
  const record = await read(path, async () => {
    const res = await fetch(`${engineUrl}${path}`, { credentials: 'include' });
    if (!res.ok) error(res.status, (await problemText(res)) ?? m['data.load_failed']());
    return (await res.json()) as Record<string, unknown> & { id: string };
  });
  return { collection, record, relations };
};
