import { createHmac } from 'node:crypto';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** The secret of an `otpauth://` address, as bytes. */
export function totpSecret(uri: string): Buffer {
  const text = new URL(uri).searchParams.get('secret') ?? '';
  let bits = 0;
  let held = 0;
  const out: number[] = [];
  for (const c of text.toUpperCase().replace(/=+$/, '')) {
    const v = BASE32.indexOf(c);
    if (v < 0) throw new Error('The authenticator address has no valid secret.');
    held = (held << 5) | v;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((held >> bits) & 0xff);
      held &= (1 << bits) - 1;
    }
  }
  if (!out.length) throw new Error('The authenticator address has no secret.');
  return Buffer.from(out);
}

/** The six digits an authenticator app shows at `now` (RFC 6238, 30 seconds). */
export function totpCode(uri: string, now = Date.now()): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
  const mac = createHmac('sha1', totpSecret(uri)).update(counter).digest();
  const at = mac[19]! & 0x0f;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
