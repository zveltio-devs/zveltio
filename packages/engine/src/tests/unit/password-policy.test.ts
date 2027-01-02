import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { isBreachedPassword, passwordProblem } from '../../lib/security/index.js';

const code = (password: string, known: string[] = []) => passwordProblem(password, known)?.code;

describe('what a new password may be', () => {
  it('asks for twelve characters', () => {
    expect(code('Kx-4821-pq')).toBe('PASSWORD_TOO_SHORT');
    expect(code('munte lampa caiet')).toBeUndefined();
  });

  it('refuses the ones tried first, dressed or repeated', () => {
    for (const p of [
      'qwerty123456',
      'Password2026!',
      'passwordpassword',
      'aaaaaaaaaaaa',
      '123456789012',
      'abcdefghijkl',
      'abc1abc1abc1',
    ]) {
      expect([p, code(p)]).toEqual([p, 'password_too_common']);
    }
  });

  it('refuses one made of what anyone knows about the account', () => {
    const known = ['ana.popescu@firma-mea.ro', 'Ana Popescu', 'Firma Mea'];
    expect(code('AnaPopescu2026', known)).toBe('password_too_personal');
    expect(code('firma.popescu!', known)).toBe('password_too_personal');
    // A name in a password that has enough beside it is no reason to refuse it.
    expect(code('popescu lampa caiet', known)).toBeUndefined();
  });

  it('is quick on a long hostile one', () => {
    const from = performance.now();
    passwordProblem(`${'ab'.repeat(5000)}c`, ['a@b.c']);
    expect(performance.now() - from).toBeLessThan(200);
  });
});

describe('the lookup among breached passwords', () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  afterEach(() => warn.mockClear());
  // SHA-1 of `password`: 5BAA6 1E4C9B93F3F0682250B6CF8331B7EE68FD8
  const SUFFIX = '1E4C9B93F3F0682250B6CF8331B7EE68FD8';
  const answering = (body: string, status = 200) => {
    const asked: string[] = [];
    const get = async (url: string) => {
      asked.push(url);
      return new Response(body, { status });
    };
    return { asked, get };
  };

  it('sends five characters of the hash and reads the answer', async () => {
    const hit = answering(`0018A45C4D1DEF81644B54AB7F969B88D65:3\r\n${SUFFIX}:9545824\r\n`);
    expect(await isBreachedPassword('password', hit.get)).toBe(true);
    expect(hit.asked).toEqual(['https://api.pwnedpasswords.com/range/5BAA6']);
    // A padding line names the hash with no breach behind it.
    expect(await isBreachedPassword('password', answering(`${SUFFIX}:0\r\n`).get)).toBe(false);
  });

  it('lets the password through and says so when nobody answers', async () => {
    expect(await isBreachedPassword('password', answering('', 503).get)).toBe(false);
    const down = async () => {
      throw new Error('no route');
    };
    expect(await isBreachedPassword('password', down)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
