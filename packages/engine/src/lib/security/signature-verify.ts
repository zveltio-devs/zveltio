/**
 * Ed25519 signature verification for extension archives (S1-01).
 *
 * Flow:
 *   1. Registry signs `bundleSha256` (hex of sha256(archive)) with its
 *      Ed25519 private key. Result published as `<archive_url>.sig` — a
 *      sibling JSON file with the shape of `ExtensionSignature`.
 *   2. Engine downloads the archive, then attempts to fetch the sibling
 *      signature file.
 *   3. If no signature is found, install fails with `SignatureMissingError`:
 *      there is no unsigned mode (ADR 0056 amendment 2026-11-18).
 *   4. If a signature is found, the engine verifies:
 *        a. sha256(archive) matches `bundleSha256`,
 *        b. Ed25519(publicKey, signature, bundleSha256) is valid,
 *        c. the `keyId` resolves to a trusted public key.
 *      Any failure throws `SignatureInvalidError`.
 *
 * Beside it the registry signs the publisher tier (`publisher`): a second
 * signature by the same key, over the tier together with the extension's name,
 * its version and the archive's sha256 (ADR 0056 amendment 4). It is a field of
 * its own, so an engine from before it still verifies the archive.
 *
 * The pubkey list is in `registry-keys.ts`.
 */

import { findKeyById, type RegistryKey } from './registry-keys.js';

/** The publisher tier the registry signed for one version's archive. */
export interface PublisherStatement {
  tier: string;
  name: string;
  version: string;
  /** Base64 Ed25519 signature over `publisherPayload`, by the envelope's `keyId`. */
  signature: string;
}

/** Shape of the `<archive>.sig` JSON file published by the registry. */
export interface ExtensionSignature {
  algorithm: 'ed25519';
  /** Base64-encoded 64-byte Ed25519 signature. */
  signature: string;
  /** Hex-encoded sha256 of the archive bytes the signature attests to. */
  bundleSha256: string;
  /** RFC 3339 timestamp; informational. */
  signedAt?: string;
  /** Identifier of the public key the signature was produced with. */
  keyId: string;
  /** Absent from a registry that does not sign tiers: then the archive has none. */
  publisher?: PublisherStatement;
}

export class SignatureMissingError extends Error {
  constructor(public readonly extensionName: string) {
    super(
      `Extension "${extensionName}" has no signature next to its archive, and nothing unsigned ` +
        `installs. A mirror signs its archives with its own key, which this engine trusts ` +
        `through REGISTRY_PUBLIC_KEYS_JSON; your own extension is signed with a key on ` +
        `OPERATOR_PUBLIC_KEYS_JSON — docs/extensions/signatures.md.`,
    );
    this.name = 'SignatureMissingError';
  }
}

export class SignatureInvalidError extends Error {
  constructor(
    public readonly extensionName: string,
    public readonly detail: string,
  ) {
    super(`Extension "${extensionName}" signature invalid: ${detail}`);
    this.name = 'SignatureInvalidError';
  }
}

function bytesToHex(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  for (let i = 0; i < view.length; i++) {
    out += view[i].toString(16).padStart(2, '0');
  }
  return out;
}

function base64ToBytes(b64: string): Uint8Array {
  // Bun + Node both have global atob; tolerate URL-safe encoding too.
  const normalized = b64.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Lightweight runtime check so a typo in signature.json fails loud. */
function isValidSignatureShape(sig: unknown): sig is ExtensionSignature {
  if (!sig || typeof sig !== 'object') return false;
  const s = sig as Record<string, unknown>;
  return (
    s.algorithm === 'ed25519' &&
    typeof s.signature === 'string' &&
    typeof s.bundleSha256 === 'string' &&
    typeof s.keyId === 'string'
  );
}

export function parseSignature(input: unknown, extensionName: string): ExtensionSignature {
  if (!isValidSignatureShape(input)) {
    throw new SignatureInvalidError(
      extensionName,
      'signature.json is missing required fields or has wrong algorithm',
    );
  }
  return input;
}

/**
 * Verify an Ed25519 signature against an archive's bytes.
 *
 * @throws SignatureInvalidError if anything is off (mismatched hash, unknown
 *         keyId, bad signature, malformed inputs).
 */
export async function verifySignature(
  archive: Uint8Array,
  signature: ExtensionSignature,
  extensionName: string,
  /** The key the caller resolved from its own list; the registry list when omitted. */
  trusted?: RegistryKey,
): Promise<void> {
  // 1. Resolve key.
  const key: RegistryKey | null = trusted ?? findKeyById(signature.keyId);
  if (!key) {
    throw new SignatureInvalidError(
      extensionName,
      `unknown keyId "${signature.keyId}" — add the registry pubkey to the engine binary or REGISTRY_PUBLIC_KEYS_JSON`,
    );
  }

  // 2. Verify the archive bytes match what the signature attests to.
  const actualHashBuf = await crypto.subtle.digest('SHA-256', archive as unknown as BufferSource);
  const actualHashHex = bytesToHex(actualHashBuf);
  if (actualHashHex.toLowerCase() !== signature.bundleSha256.toLowerCase()) {
    throw new SignatureInvalidError(
      extensionName,
      `bundleSha256 mismatch (expected ${signature.bundleSha256}, got ${actualHashHex})`,
    );
  }

  // 3. Verify the Ed25519 signature over bundleSha256 (its hex form, UTF-8 encoded).
  await verifyEd25519(
    key,
    signature.signature,
    signature.bundleSha256.toLowerCase(),
    extensionName,
  );
}

/**
 * What the registry signs for a publisher tier. The registry builds the same
 * bytes (zveltio-registry `src/lib/registry-signer.ts`): a prefix no other
 * signed payload starts with, then the four values as a JSON array, which no
 * value can run into the next.
 */
export function publisherPayload(
  name: string,
  version: string,
  tier: string,
  bundleSha256: string,
): string {
  return `zveltio-publisher-tier/1\n${JSON.stringify([name, version, tier, bundleSha256.toLowerCase()])}`;
}

/**
 * Verify a registry archive's signature, and the publisher tier signed with it.
 * The tier is read from here and nowhere else: null when the registry signed
 * none, which is not first-party. Only a registry key is consulted, never an
 * operator's. The caller holds the archive's manifest and compares `version`.
 *
 * @throws SignatureInvalidError when either does not hold: a tier that was
 *         edited, or signed for another name, version or archive.
 */
export async function verifyRegistrySignature(
  archive: Uint8Array,
  signature: ExtensionSignature,
  extensionName: string,
): Promise<{ tier: string; version: string } | null> {
  await verifySignature(archive, signature, extensionName);
  const publisher: Partial<PublisherStatement> | null | undefined = signature.publisher;
  if (publisher === undefined) return null;
  const { name, version, tier, signature: signed } = publisher ?? {};
  if (
    typeof name !== 'string' ||
    typeof version !== 'string' ||
    typeof tier !== 'string' ||
    typeof signed !== 'string'
  ) {
    throw new SignatureInvalidError(extensionName, 'its publisher tier is malformed');
  }
  try {
    await verifyEd25519(
      findKeyById(signature.keyId)!,
      signed,
      publisherPayload(name, version, tier, signature.bundleSha256),
      extensionName,
    );
  } catch (err) {
    throw new SignatureInvalidError(
      extensionName,
      `its publisher tier "${tier}" is not what the registry signed for this archive: ` +
        (err as SignatureInvalidError).detail,
    );
  }
  if (name !== extensionName) {
    throw new SignatureInvalidError(
      extensionName,
      `its publisher tier was signed for "${name}", not "${extensionName}"`,
    );
  }
  return { tier, version };
}

/** @throws SignatureInvalidError unless `signature` (base64) is `key`'s over `payload`. */
async function verifyEd25519(
  key: RegistryKey,
  signature: string,
  payload: string,
  extensionName: string,
): Promise<void> {
  let sigBytes: Uint8Array;
  try {
    sigBytes = base64ToBytes(signature);
  } catch (err) {
    throw new SignatureInvalidError(
      extensionName,
      `signature is not valid base64: ${(err as Error).message}`,
    );
  }
  if (sigBytes.length !== 64) {
    throw new SignatureInvalidError(
      extensionName,
      `signature length ${sigBytes.length} is not 64 bytes — Ed25519 signatures must be exactly 64 bytes`,
    );
  }

  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await crypto.subtle.importKey(
      'raw',
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      key.publicKey as any,
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
  } catch (err) {
    throw new SignatureInvalidError(
      extensionName,
      `failed to import key "${key.keyId}": ${(err as Error).message}`,
    );
  }

  const dataBytes = new TextEncoder().encode(payload);
  const ok = await crypto.subtle.verify(
    { name: 'Ed25519' },
    cryptoKey,
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    sigBytes as any,
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    dataBytes as any,
  );
  if (!ok) {
    throw new SignatureInvalidError(
      extensionName,
      'Ed25519 verification failed (signature does not match data + key)',
    );
  }
}

/** Convenience for callers that need a hex digest separately. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', bytes as unknown as BufferSource);
  return bytesToHex(buf);
}
