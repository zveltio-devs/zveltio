import { ref, onMounted, watch, toValue, type MaybeRefOrGetter, type Ref } from 'vue';
import { inject } from 'vue';
import { fetchRecord } from '@zveltio/sdk';
import type { ZveltioClient } from '@zveltio/sdk';
import { ZVELTIO_CLIENT_KEY } from '../plugin.js';

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export function useRecord<T = any>(
  collectionName: string,
  // A plain string cannot change after setup; pass a ref or getter to follow
  // a route param the way `@zveltio/react`'s `useRecord` follows its prop.
  id: MaybeRefOrGetter<string | null | undefined>,
): {
  data: Ref<T | null>;
  loading: Ref<boolean>;
  error: Ref<Error | null>;
  refetch: () => Promise<void>;
} {
  const client = inject<ZveltioClient>(ZVELTIO_CLIENT_KEY);
  if (!client) throw new Error('useRecord must be used within ZveltioPlugin');

  const data = ref<T | null>(null) as Ref<T | null>;
  const loading = ref(!!toValue(id));
  const error = ref<Error | null>(null);

  // Only the last request may answer: a slow one for the arguments before it
  // would put their data back on screen.
  let last = 0;
  // What `data` answers: another record's, or another list's, never stays under an error.
  let shown = '';

  const load = async () => {
    const mine = ++last;
    const current = toValue(id);
    if (!current) {
      data.value = null;
      error.value = null;
      loading.value = false;
      return;
    }
    loading.value = true;
    error.value = null;
    try {
      const answer = await fetchRecord<T>(client, collectionName, current);
      if (mine !== last) return;
      shown = current;
      data.value = answer;
    } catch (err) {
      if (mine !== last) return;
      if (shown !== current) data.value = null;
      error.value = err instanceof Error ? err : new Error(String(err));
    } finally {
      if (mine === last) loading.value = false;
    }
  };

  onMounted(load);
  watch(() => toValue(id), load);

  return { data, loading, error, refetch: load };
}
