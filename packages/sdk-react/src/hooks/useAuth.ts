import { useState, useEffect, useCallback, useRef } from 'react';
import { fetchSession, loginUser, logoutUser, signupUser, type AuthState } from '@zveltio/sdk';
import { useZveltioClient } from '../context.js';
import type { HookResult } from '../types.js';

export type { AuthState };

export function useAuth(): HookResult<AuthState> & {
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  signup: (email: string, password: string, name: string) => Promise<void>;
} {
  const client = useZveltioClient();
  const [data, setData] = useState<AuthState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  // A sign-in or sign-out that ends while the first answer is on its way
  // makes that answer old: it would put the state before it back on screen.
  const acted = useRef(false);

  const loadSession = useCallback(async () => {
    acted.current = false;
    try {
      const state = await fetchSession(client);
      if (!acted.current) setData(state);
    } catch (err) {
      if (!acted.current) setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    loadSession();
  }, [loadSession]);

  const login = useCallback(
    async (email: string, password: string) => {
      setLoading(true);
      setError(null);
      try {
        const state = await loginUser(client, email, password);
        acted.current = true;
        setData(state);
      } catch (err) {
        setError(err instanceof Error ? err : new Error(String(err)));
        throw err;
      } finally {
        setLoading(false);
      }
    },
    [client],
  );

  const logout = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const state = await logoutUser(client);
      acted.current = true;
      setData(state);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
      throw err;
    } finally {
      setLoading(false);
    }
  }, [client]);

  const signup = useCallback(
    async (email: string, password: string, name: string) => {
      setLoading(true);
      setError(null);
      try {
        const state = await signupUser(client, email, password, name);
        acted.current = true;
        setData(state);
      } catch (err) {
        setError(err instanceof Error ? err : new Error(String(err)));
        throw err;
      } finally {
        setLoading(false);
      }
    },
    [client],
  );

  return { data, loading, error, login, logout, signup };
}
