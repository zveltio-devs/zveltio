/**
 * Cache reads a request is about to make, sent while it waits for something else.
 *
 * A data request reads its collection's row rules and column permissions from
 * Valkey one after the other, after the database has opened its transaction.
 * Both keys are known before that, so they are asked for then and are there when
 * the code that decides asks (`readCache`): the same keys, the same signature
 * checks, in the same request, two round trips sooner.
 *
 * An answer is handed out once and only while it is fresh: a second read in the
 * request goes to Valkey, so nothing written in between is missed.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { getCache } from './cache.js';

const FRESH_MS = 250;
type Ahead = Map<string, { answer: Promise<string | null>; at: number }>;
const ahead = new AsyncLocalStorage<Ahead>();

/** Run `fn` with `keys` already asked of the cache. Without a cache, just `fn`. */
export function withReadAhead<T>(keys: readonly string[], fn: () => T): T {
  const cache = getCache();
  if (!cache || keys.length === 0) return fn();
  const at = Date.now();
  // One command for all of them; a failed one is each taker's to see, and not
  // every answer is taken.
  const answers = cache.mget(...keys);
  answers.catch(() => {});
  const asked: Ahead = new Map(
    keys.map((key, i) => {
      const answer = answers.then((all) => all[i] ?? null);
      answer.catch(() => {});
      return [key, { answer, at }];
    }),
  );
  return ahead.run(asked, fn);
}

/** `key` from the cache: the answer already on its way when there is one. */
export function readCache(
  cache: { get(key: string): Promise<string | null> },
  key: string,
): Promise<string | null> {
  const asked = ahead.getStore();
  const hit = asked?.get(key);
  if (!asked || !hit) return cache.get(key);
  asked.delete(key);
  return Date.now() - hit.at < FRESH_MS ? hit.answer : cache.get(key);
}
