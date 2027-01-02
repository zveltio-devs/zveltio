import { expect, it } from 'bun:test';
import { totpCode } from './totp.js';

// RFC 6238 appendix B, SHA-1, the last six of its eight digits.
const uri =
  'otpauth://totp/Zveltio:a%40b.c?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=Zveltio&digits=6&period=30';

it('gives the codes of RFC 6238', () => {
  expect(totpCode(uri, 59_000)).toBe('287082');
  expect(totpCode(uri, 1_111_111_109_000)).toBe('081804');
  expect(totpCode(uri, 20_000_000_000_000)).toBe('353130');
});

it('refuses an address without a secret', () => {
  expect(() => totpCode('otpauth://totp/x?issuer=y')).toThrow('no secret');
  expect(() => totpCode('otpauth://totp/x?secret=0189')).toThrow('no valid secret');
});
