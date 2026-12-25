import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import {
  verifySignature,
  verifyRegistrySignature,
  publisherPayload,
  parseSignature,
  sha256Hex,
  SignatureInvalidError,
  type ExtensionSignature,
} from '../../lib/security/signature-verify.js';
import { getTrustedKeys, hexToBytes } from '../../lib/security/registry-keys.js';

// Helpers ─────────────────────────────────────────────────────────────────────

function bytesToHex(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0');
  return s;
}

function bytesToBase64(b: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < b.length; i++) bin += String.fromCharCode(b[i]);
  return btoa(bin);
}

/**
 * Generate an Ed25519 keypair, export the raw 32-byte public key, sign the
 * hex form of a sha256 (matching what the registry would produce), and
 * publish it under REGISTRY_PUBLIC_KEYS_JSON.
 */
async function setupKeyAndSign(
  archive: Uint8Array,
  keyId: string,
): Promise<{
  signature: ExtensionSignature;
}> {
  const keyPair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;

  const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
  process.env.REGISTRY_PUBLIC_KEYS_JSON = JSON.stringify([
    { keyId, publicKeyHex: bytesToHex(rawPub) },
  ]);

  const bundleSha256 = await sha256Hex(archive);
  const dataBytes = new TextEncoder().encode(bundleSha256);
  const sigBuf = await crypto.subtle.sign(
    { name: 'Ed25519' },
    keyPair.privateKey,
    dataBytes as unknown as BufferSource,
  );

  return {
    signature: {
      algorithm: 'ed25519',
      signature: bytesToBase64(new Uint8Array(sigBuf)),
      bundleSha256,
      signedAt: new Date().toISOString(),
      keyId,
    },
  };
}

// Tests ───────────────────────────────────────────────────────────────────────

describe('signature-verify', () => {
  let envBackup: string | undefined;

  beforeEach(() => {
    envBackup = process.env.REGISTRY_PUBLIC_KEYS_JSON;
    delete process.env.REGISTRY_PUBLIC_KEYS_JSON;
  });

  afterEach(() => {
    if (envBackup === undefined) delete process.env.REGISTRY_PUBLIC_KEYS_JSON;
    else process.env.REGISTRY_PUBLIC_KEYS_JSON = envBackup;
  });

  it('verifies a valid signature against an archive', async () => {
    const archive = new TextEncoder().encode('hello world');
    const { signature } = await setupKeyAndSign(archive, 'test-key-1');
    await expect(verifySignature(archive, signature, 'my-ext')).resolves.toBeUndefined();
  });

  it('rejects a tampered archive (sha256 mismatch)', async () => {
    const archive = new TextEncoder().encode('hello world');
    const { signature } = await setupKeyAndSign(archive, 'test-key-2');

    const tampered = new TextEncoder().encode('hello world!'); // extra byte
    await expect(verifySignature(tampered, signature, 'my-ext')).rejects.toBeInstanceOf(
      SignatureInvalidError,
    );
    await expect(verifySignature(tampered, signature, 'my-ext')).rejects.toThrow(
      /bundleSha256 mismatch/,
    );
  });

  it('rejects an unknown keyId', async () => {
    const archive = new TextEncoder().encode('payload');
    const { signature } = await setupKeyAndSign(archive, 'test-key-3');

    // Drop the key registry so the signature's keyId no longer resolves.
    delete process.env.REGISTRY_PUBLIC_KEYS_JSON;

    await expect(verifySignature(archive, signature, 'my-ext')).rejects.toThrow(/unknown keyId/);
  });

  it('rejects a signature signed by a different key', async () => {
    const archive = new TextEncoder().encode('shared payload');

    // Generate two keypairs but register only the FIRST. Use the SECOND to sign,
    // then claim it was the first.
    const keyA = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const keyB = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;

    const rawA = new Uint8Array(await crypto.subtle.exportKey('raw', keyA.publicKey));
    process.env.REGISTRY_PUBLIC_KEYS_JSON = JSON.stringify([
      { keyId: 'key-a', publicKeyHex: bytesToHex(rawA) },
    ]);

    const bundleSha256 = await sha256Hex(archive);
    const sigBuf = await crypto.subtle.sign(
      { name: 'Ed25519' },
      keyB.privateKey,
      new TextEncoder().encode(bundleSha256) as unknown as BufferSource,
    );

    const sig: ExtensionSignature = {
      algorithm: 'ed25519',
      signature: bytesToBase64(new Uint8Array(sigBuf)),
      bundleSha256,
      keyId: 'key-a', // lying about which key signed it
    };

    await expect(verifySignature(archive, sig, 'my-ext')).rejects.toThrow(
      /Ed25519 verification failed/,
    );
  });

  it('rejects malformed base64 signature', async () => {
    const archive = new TextEncoder().encode('x');
    const { signature } = await setupKeyAndSign(archive, 'key-bad-b64');
    const broken: ExtensionSignature = { ...signature, signature: '!!! not base64 !!!' };
    await expect(verifySignature(archive, broken, 'my-ext')).rejects.toThrow();
  });

  it('rejects a signature with wrong byte length', async () => {
    const archive = new TextEncoder().encode('y');
    const { signature } = await setupKeyAndSign(archive, 'key-short');
    const short: ExtensionSignature = {
      ...signature,
      signature: bytesToBase64(new Uint8Array(16)),
    };
    await expect(verifySignature(archive, short, 'my-ext')).rejects.toThrow(/is not 64 bytes/);
  });
});

describe('parseSignature', () => {
  it('accepts well-formed signature shapes', () => {
    const ok = {
      algorithm: 'ed25519',
      signature: 'abc',
      bundleSha256: 'def',
      keyId: 'k',
    };
    expect(parseSignature(ok, 'ext').keyId).toBe('k');
  });

  it('rejects wrong algorithm', () => {
    expect(() =>
      parseSignature({ algorithm: 'rsa', signature: 'a', bundleSha256: 'b', keyId: 'k' }, 'ext'),
    ).toThrow(/missing required fields or has wrong algorithm/);
  });

  it('rejects missing fields', () => {
    expect(() => parseSignature({ algorithm: 'ed25519', signature: 'a' }, 'ext')).toThrow();
  });

  it('rejects null / non-object input', () => {
    expect(() => parseSignature(null, 'ext')).toThrow();
    expect(() => parseSignature('string', 'ext')).toThrow();
    expect(() => parseSignature(42, 'ext')).toThrow();
  });
});

describe('registry-keys env loading', () => {
  let envBackup: string | undefined;

  // The env-only filter — strips out BUILTIN_KEYS entries so we only
  // assert what `REGISTRY_PUBLIC_KEYS_JSON` parses into. Since wave 36
  // added the production registry-prod-2026 pubkey to BUILTIN_KEYS,
  // tests that previously expected `getTrustedKeys()` to be empty now
  // need to filter the prod key out.
  function envOnlyKeys() {
    return getTrustedKeys().filter((k) => k.keyId !== 'registry-prod-2026');
  }

  beforeEach(() => {
    envBackup = process.env.REGISTRY_PUBLIC_KEYS_JSON;
    delete process.env.REGISTRY_PUBLIC_KEYS_JSON;
  });

  afterEach(() => {
    if (envBackup === undefined) delete process.env.REGISTRY_PUBLIC_KEYS_JSON;
    else process.env.REGISTRY_PUBLIC_KEYS_JSON = envBackup;
  });

  it('returns only BUILTIN keys when env is unset', () => {
    expect(envOnlyKeys()).toEqual([]);
    // And BUILTIN_KEYS contributes registry-prod-2026.
    expect(getTrustedKeys().map((k) => k.keyId)).toContain('registry-prod-2026');
  });

  it('parses valid env entries', () => {
    process.env.REGISTRY_PUBLIC_KEYS_JSON = JSON.stringify([
      { keyId: 'k1', publicKeyHex: 'aa'.repeat(32) },
    ]);
    const keys = envOnlyKeys();
    expect(keys).toHaveLength(1);
    expect(keys[0].keyId).toBe('k1');
    expect(keys[0].publicKey.length).toBe(32);
  });

  it('skips entries with wrong length', () => {
    process.env.REGISTRY_PUBLIC_KEYS_JSON = JSON.stringify([
      { keyId: 'short', publicKeyHex: 'aabb' },
    ]);
    expect(envOnlyKeys()).toEqual([]);
  });

  it('skips entries missing required fields', () => {
    process.env.REGISTRY_PUBLIC_KEYS_JSON = JSON.stringify([
      { publicKeyHex: 'aa'.repeat(32) },
      { keyId: 'k2' },
    ]);
    expect(envOnlyKeys()).toEqual([]);
  });

  it('returns no env keys on non-JSON input', () => {
    process.env.REGISTRY_PUBLIC_KEYS_JSON = 'not-valid-json{';
    expect(envOnlyKeys()).toEqual([]);
  });

  it('returns no env keys when JSON is not an array', () => {
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (...a: unknown[]) => warns.push(a.join(' '));
    try {
      process.env.REGISTRY_PUBLIC_KEYS_JSON = JSON.stringify({ keyId: 'solo' });
      expect(envOnlyKeys()).toEqual([]);
      expect(warns.join('\n')).toMatch(/must be a JSON array/);
    } finally {
      console.warn = orig;
    }
  });

  it('skips env entries whose publicKeyHex contains invalid bytes', () => {
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (...a: unknown[]) => warns.push(a.join(' '));
    try {
      process.env.REGISTRY_PUBLIC_KEYS_JSON = JSON.stringify([
        { keyId: 'bad-hex', publicKeyHex: `gg${'aa'.repeat(31)}` },
      ]);
      expect(envOnlyKeys()).toEqual([]);
      expect(warns.join('\n')).toMatch(/bad-hex rejected/);
    } finally {
      console.warn = orig;
    }
  });

  it('hexToBytes round-trips', () => {
    const input = 'deadbeef';
    const bytes = hexToBytes(input);
    expect(bytes).toEqual(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
  });

  it('hexToBytes rejects odd length', () => {
    expect(() => hexToBytes('abc')).toThrow();
  });

  it('hexToBytes rejects non-hex characters', () => {
    expect(() => hexToBytes('gghh')).toThrow(/invalid hex byte/);
  });
});

describe('verifyRegistrySignature — the publisher tier signed with the archive (ADR 0056 amendment 4)', () => {
  const saved = {
    registry: process.env.REGISTRY_PUBLIC_KEYS_JSON,
    operator: process.env.OPERATOR_PUBLIC_KEYS_JSON,
  };
  afterEach(() => {
    if (saved.registry === undefined) delete process.env.REGISTRY_PUBLIC_KEYS_JSON;
    else process.env.REGISTRY_PUBLIC_KEYS_JSON = saved.registry;
    if (saved.operator === undefined) delete process.env.OPERATOR_PUBLIC_KEYS_JSON;
    else process.env.OPERATOR_PUBLIC_KEYS_JSON = saved.operator;
  });

  const archive = new TextEncoder().encode('the archive');

  /** The envelope the registry writes, `publisher` over what it was asked for. */
  async function signed(
    bytes: Uint8Array,
    tier: string,
    { name = 'crm', version = '1.0.0' } = {},
    reuse?: CryptoKeyPair,
  ) {
    const pair =
      reuse ??
      ((await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair);
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    process.env.REGISTRY_PUBLIC_KEYS_JSON = JSON.stringify([
      { keyId: 'reg', publicKeyHex: bytesToHex(raw) },
    ]);
    const sign = async (payload: string) =>
      bytesToBase64(
        new Uint8Array(
          await crypto.subtle.sign('Ed25519', pair.privateKey, new TextEncoder().encode(payload)),
        ),
      );
    const bundleSha256 = await sha256Hex(bytes);
    const envelope: ExtensionSignature = {
      algorithm: 'ed25519',
      signature: await sign(bundleSha256),
      bundleSha256,
      keyId: 'reg',
      publisher: {
        tier,
        name,
        version,
        signature: await sign(publisherPayload(name, version, tier, bundleSha256)),
      },
    };
    return { envelope, pair };
  }

  it('signs exactly what the registry signs', () => {
    // The same literal as zveltio-registry src/lib/registry-signer.test.ts.
    expect(publisherPayload('auth/saml', '1.2.3', 'first-party', 'AB12')).toBe(
      'zveltio-publisher-tier/1\n["auth/saml","1.2.3","first-party","ab12"]',
    );
  });

  it('answers the signed tier, and null when the registry signed none', async () => {
    const { envelope } = await signed(archive, 'first-party');
    expect(await verifyRegistrySignature(archive, envelope, 'crm')).toEqual({
      tier: 'first-party',
      version: '1.0.0',
    });
    const { publisher: _, ...old } = envelope;
    expect(await verifyRegistrySignature(archive, old, 'crm')).toBeNull();
    // A verifier from before the tier reads the same envelope as before.
    await verifySignature(archive, parseSignature(envelope, 'crm'), 'crm');
  });

  it('refuses an edited tier, name or version, and one signed for another name', async () => {
    const { envelope } = await signed(archive, 'community');
    for (const edit of [{ tier: 'first-party' }, { name: 'billing' }, { version: '9.9.9' }]) {
      const tampered = { ...envelope, publisher: { ...envelope.publisher!, ...edit } };
      await expect(verifyRegistrySignature(archive, tampered, 'crm')).rejects.toThrow(
        'not what the registry signed',
      );
    }
    await expect(verifyRegistrySignature(archive, envelope, 'billing')).rejects.toThrow(
      'was signed for "crm"',
    );
  });

  it('refuses a tier taken from another archive, or signed by another key', async () => {
    const official = await signed(archive, 'first-party');
    const other = new TextEncoder().encode('someone else');
    const { envelope } = await signed(other, 'community', {}, official.pair);
    const moved = { ...envelope, publisher: official.envelope.publisher! };
    await expect(verifyRegistrySignature(other, moved, 'crm')).rejects.toThrow(
      'not what the registry signed',
    );
    const stranger = await signed(archive, 'first-party');
    const mixed = await signed(archive, 'community');
    await expect(
      verifyRegistrySignature(
        archive,
        { ...mixed.envelope, publisher: stranger.envelope.publisher! },
        'crm',
      ),
    ).rejects.toThrow('not what the registry signed');
  });

  it('refuses a malformed tier rather than reading it as none', async () => {
    const { envelope } = await signed(archive, 'first-party');
    for (const publisher of [null, 'first-party', { tier: 'first-party' }]) {
      await expect(
        verifyRegistrySignature(archive, { ...envelope, publisher } as never, 'crm'),
      ).rejects.toThrow('malformed');
    }
  });

  it('never consults an operator key', async () => {
    const { envelope } = await signed(archive, 'first-party');
    process.env.OPERATOR_PUBLIC_KEYS_JSON = process.env.REGISTRY_PUBLIC_KEYS_JSON;
    delete process.env.REGISTRY_PUBLIC_KEYS_JSON;
    await expect(verifyRegistrySignature(archive, envelope, 'crm')).rejects.toThrow(
      'unknown keyId',
    );
  });
});
