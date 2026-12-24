/**
 * `zveltio adopt users` checks a source user before it sends it, with copies of
 * the engine's two rules: a hash the CLI passes and the engine refuses, or the
 * other way round, is a user reported wrongly.
 */
import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { importableHash } from '../../lib/identity.js';

// By path: the CLI is no dependency of the engine.
const cli = (await import(
  `${import.meta.dir}/../../../../cli/src/commands/adopt-users.ts`
)) as unknown as { importableHash: (hash: string) => boolean; ENGINE_EMAIL: RegExp };

const argon = (type: string, m: number, t: number, p: number) =>
  `$${type}$v=19$m=${m},t=${t},p=${p}$c29tZXNhbHRzb21l$aGFzaGhhc2hoYXNoaGFzaA`;
const bcrypt = (kind: string, cost: string, length = 53) =>
  `$2${kind}$${cost}$${'a'.repeat(length)}`;

describe('the rules `adopt users` copies from the engine', () => {
  it('a password hash', () => {
    const hashes = [
      ...['a', 'b', 'y', 'x', ''].flatMap((k) =>
        ['03', '04', '10', '15', '16', '4'].map((c) => bcrypt(k, c)),
      ),
      bcrypt('b', '10', 52),
      bcrypt('b', '10', 54),
      ...['argon2id', 'argon2i', 'argon2d', 'argon2'].flatMap((type) =>
        [7, 8, 32, 1_048_576, 1_048_577].flatMap((m) =>
          [0, 1, 20, 21].flatMap((t) => [0, 1, 4, 16, 17].map((p) => argon(type, m, t, p))),
        ),
      ),
      argon('argon2id', 65536, 3, 4).replace('v=19', 'v=16'),
      '$6$salt$hash',
      'plaintext',
      '',
    ];
    const differ = hashes.filter((h) => cli.importableHash(h) !== importableHash(h));
    expect(differ).toEqual([]);
    // Both answers are in the sample, so an always-false copy would show.
    expect(new Set(hashes.map(importableHash)).size).toBe(2);
  });

  it('an address', () => {
    // The same class with its last hyphen escaped or not.
    const plain = (r: RegExp) => r.source.replaceAll('\\-', '-');
    expect(plain(cli.ENGINE_EMAIL)).toBe(plain(z.regexes.email));
  });
});
