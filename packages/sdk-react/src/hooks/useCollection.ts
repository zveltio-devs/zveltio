import { useState, useEffect, useCallback, useRef } from 'react';
import { fetchCollection, type CollectionOptions } from '@zveltio/sdk';
import { useZveltioClient } from '../context.js';
import type { HookResult } from '../types.js';

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export function useCollection<T = any>(
  collectionName: string,
  options?: CollectionOptions,
): HookResult<T[]> & { refetch: () => void } {
  const client = useZveltioClient();
  const [data, setData] = useState<T[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  // Only the last request may answer: a slow one for the arguments before it
  // would put their data back on screen.
  const last = useRef(0);
  // What `data` answers: another record's, or another list's, never stays under an error.
  const shown = useRef('');

  const load = useCallback(async () => {
    const mine = ++last.current;
    const asked = `${collectionName}/${JSON.stringify(options)}`;
    setLoading(true);
    setError(null);
    try {
      const answer = await fetchCollection<T>(client, collectionName, options);
      if (mine !== last.current) return;
      shown.current = asked;
      setData(answer);
    } catch (err) {
      if (mine !== last.current) return;
      if (shown.current !== asked) setData(null);
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      if (mine === last.current) setLoading(false);
    }
  }, [client, collectionName, JSON.stringify(options)]);

  useEffect(() => {
    load();
    return () => {
      last.current++;
    };
  }, [load]);

  return { data, loading, error, refetch: load };
}
