/** Cache answers asked for ahead of their reader (lib/runtime/read-ahead.ts). */

import { afterEach, expect, it, setSystemTime } from 'bun:test';
import { readCache, withReadAhead } from '../../lib/runtime/index.js';
import { _setCacheForTests } from '../../lib/runtime/cache.js';

function fakeCache(store: Record<string, string>) {
  const commands: string[] = [];
  const cache = {
    get: async (key: string) => {
      commands.push(`get ${key}`);
      return store[key] ?? null;
    },
    mget: async (...keys: string[]) => {
      commands.push(`mget ${keys.join(' ')}`);
      return keys.map((k) => store[k] ?? null);
    },
  };
  _setCacheForTests(cache as never);
  return { cache, commands, store };
}

afterEach(() => {
  setSystemTime();
  _setCacheForTests(null);
});

it('hands each answer out once: the second read sees what was written since', async () => {
  const { cache, commands, store } = fakeCache({ a: '1' });
  await withReadAhead(['a', 'b'], async () => {
    expect(await readCache(cache, 'a')).toBe('1');
    expect(await readCache(cache, 'b')).toBeNull();
    store.a = '2';
    expect(await readCache(cache, 'a')).toBe('2');
  });
  expect(commands).toEqual(['mget a b', 'get a']);
});

it('does not hand out an answer that has waited', async () => {
  const { cache, store } = fakeCache({ a: '1' });
  await withReadAhead(['a'], async () => {
    store.a = '2';
    setSystemTime(new Date(Date.now() + 251));
    expect(await readCache(cache, 'a')).toBe('2');
  });
});

it('is one request’s: a reader outside asks for itself', async () => {
  const { cache, commands } = fakeCache({ a: '1' });
  await withReadAhead(['a'], async () => {});
  await readCache(cache, 'a');
  expect(commands).toEqual(['mget a', 'get a']);
});

it('a failed command fails the reader, and nobody when no one reads', async () => {
  const broken = { get: async () => null, mget: async () => Promise.reject(new Error('down')) };
  _setCacheForTests(broken as never);
  await withReadAhead(['a', 'b'], async () => {
    await expect(readCache(broken, 'a')).rejects.toThrow('down');
  });
});

it('without a cache just runs', () => {
  _setCacheForTests(null);
  expect(withReadAhead(['a'], () => 7)).toBe(7);
});
