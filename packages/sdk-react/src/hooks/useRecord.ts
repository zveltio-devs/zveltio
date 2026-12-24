import { useState, useEffect, useCallback, useRef } from 'react';
import { fetchRecord } from '@zveltio/sdk';
import { useZveltioClient } from '../context.js';
import type { HookResult } from '../types.js';

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export function useRecord<T = any>(
  collectionName: string,
  id: string | null | undefined,
): HookResult<T> & { refetch: () => void } {
  const client = useZveltioClient();
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(!!id);
  const [error, setError] = useState<Error | null>(null);

  // Only the last request may answer: a slow one for the arguments before it
  // would put their data back on screen.
  const last = useRef(0);

  const load = useCallback(async () => {
    const mine = ++last.current;
    if (!id) {
      setData(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const answer = await fetchRecord<T>(client, collectionName, id);
      if (mine === last.current) setData(answer);
    } catch (err) {
      if (mine !== last.current) return;
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      if (mine === last.current) setLoading(false);
    }
  }, [client, collectionName, id]);

  useEffect(() => {
    load();
    return () => {
      last.current++;
    };
  }, [load]);

  return { data, loading, error, refetch: load };
}
