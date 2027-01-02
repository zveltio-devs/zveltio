/**
 * The short way to a live session (lib/live-session.ts) says yes or "ask Better
 * Auth", never no: what it must refuse to answer for.
 */

import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it } from 'bun:test';
import { readLiveSession, verifiedToken } from '../../lib/live-session.js';
import { readCache } from '../../lib/runtime/index.js';
import { _setCacheForTests } from '../../lib/runtime/cache.js';

const SECRET = 'unit-test-secret-minimum-32-characters-xx';
const COOKIE = 'better-auth.session_token';
const DAY = 86_400;
const sign = (token: string, secret = SECRET) =>
  `${token}.${createHmac('sha256', secret).update(token).digest('base64')}`;

/** A context whose store holds `tok`, last renewed `ageDays` ago, for a 7 day session renewed after one. */
function context(ageDays = 0) {
  const asked: string[] = [];
  const session = {
    token: 'tok',
    userId: 'u1',
    expiresAt: new Date(Date.now() + (7 - ageDays) * DAY * 1000),
  };
  const ctx = {
    secret: SECRET,
    authCookies: { sessionToken: { name: COOKIE } },
    sessionConfig: { expiresIn: 7 * DAY, updateAge: DAY },
    internalAdapter: {
      findSession: async (token: string) => {
        asked.push(token);
        return token === 'tok' ? { session, user: { id: 'u1' } } : null;
      },
    },
  };
  return { ctx: ctx as unknown as Parameters<typeof readLiveSession>[0], asked };
}
const bearer = (value: string) => new Headers({ authorization: value });
const cookie = (value: string) => new Headers({ cookie: value });

afterEach(() => _setCacheForTests(null));

describe('readLiveSession', () => {
  it('answers a signed token of a live session, from the header or the cookie', async () => {
    const { ctx } = context();
    for (const headers of [
      bearer(`Bearer ${sign('tok')}`),
      bearer(`bearer ${encodeURIComponent(sign('tok'))}`),
      cookie(`a=1; ${COOKIE}=${encodeURIComponent(sign('tok'))}; b=2`),
    ]) {
      expect((await readLiveSession(ctx, headers))?.user.id).toBe('u1');
    }
  });

  it('never looks up a token that is not signed with the secret', async () => {
    const { ctx, asked } = context();
    const [, signature] = sign('tok').split('.') as [string, string];
    for (const bad of [
      'tok',
      'tok.',
      `.${signature}`,
      `other.${signature}`,
      `tok.${signature}x`,
      `tok.x.${signature}`,
      sign('tok', 'another-secret'),
      '%E0%A4%A',
    ]) {
      expect(await readLiveSession(ctx, bearer(`Bearer ${bad}`))).toBeNull();
      expect(await readLiveSession(ctx, cookie(`${COOKIE}=${bad}`))).toBeNull();
    }
    expect(asked).toEqual([]);
  });

  it('leaves no credential, two cookies and another scheme to Better Auth', async () => {
    const { ctx, asked } = context();
    const good = encodeURIComponent(sign('tok'));
    for (const headers of [
      new Headers(),
      cookie(`${COOKIE}=${good}; ${COOKIE}=${good}`),
      cookie(`x${COOKIE}=${good}`),
      bearer(`Basic ${sign('tok')}`),
      // A header that is not a session's is not made up for by the cookie.
      new Headers({ authorization: 'Bearer zvk_key', cookie: `${COOKIE}=${good}` }),
    ]) {
      expect(await readLiveSession(ctx, headers)).toBeNull();
    }
    expect(asked).toEqual([]);
  });

  it('leaves an unknown, an ended and a due session to Better Auth', async () => {
    const tok = bearer(`Bearer ${sign('tok')}`);
    expect(await readLiveSession(context().ctx, bearer(`Bearer ${sign('gone')}`))).toBeNull();
    expect(await readLiveSession(context(0.9).ctx, tok)).not.toBeNull();
    expect(await readLiveSession(context(1.1).ctx, tok)).toBeNull();
    expect(await readLiveSession(context(7.1).ctx, tok)).toBeNull();
  });

  it('reads the revocation mark with the session, from the second time on', async () => {
    const commands: string[][] = [];
    const ask = async (key: string) => {
      commands.push([key]);
      return null;
    };
    _setCacheForTests({
      get: ask,
      mget: async (...keys: string[]) => {
        commands.push(keys);
        return keys.map(() => null);
      },
    } as never);
    const { ctx } = context();
    const find = ctx.internalAdapter.findSession;
    const cache = { get: ask };
    ctx.internalAdapter.findSession = async (token) => {
      await readCache(cache, token);
      await readCache(cache, 'revoked-sessions-before-u1');
      return find(token);
    };
    await readLiveSession(ctx, bearer(`Bearer ${sign('tok')}`));
    commands.length = 0;
    await readLiveSession(ctx, bearer(`Bearer ${sign('tok')}`));
    expect(commands).toEqual([['tok', 'revoked-sessions-before-u1']]);
  });
});

it('verifiedToken returns the token its signature covers', () => {
  expect(verifiedToken(sign('abc'), SECRET)).toBe('abc');
  expect(verifiedToken(sign('abc'), 'x')).toBeNull();
});
