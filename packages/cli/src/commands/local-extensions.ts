/**
 * The extensions a project writes itself, for `zveltio local`: each directory
 * of `./extensions` with a manifest is packed, signed with a key made for this
 * instance and trusted by it alone, copied into it and enabled. The engine loads
 * nothing unsigned, here as on a server; the signature is made on a copy, so
 * the project's files never hold one that only this machine trusts.
 */
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { exportTrustedKeyEntry, generateKeypair, type ZveltioKeypair } from '@zveltio/sdk/publish';
import { extensionPackCommand } from './extension-pack.js';
import { DIR_SIGNATURE_FILE, OPERATOR_UNLISTED, signExtensionDir } from './extension-sign.js';

const KEY_ID = 'zveltio-local';
/** The rule of `zveltio install`: the name is a path under the engine's extensions directory. */
const NAME = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/;

export interface OwnExtension {
  name: string;
  dir: string;
}

/** The extensions under `root`, each after the ones of its own project it depends on. */
export function ownExtensions(root: string): OwnExtension[] {
  const found = new Map<string, OwnExtension & { needs: string[] }>();
  const walk = (dir: string, depth: number) => {
    const manifest = join(dir, 'manifest.json');
    if (existsSync(manifest)) {
      let m: {
        name?: unknown;
        dependencies?: { name?: unknown }[];
        optionalDependencies?: { name?: unknown }[];
      };
      try {
        m = JSON.parse(readFileSync(manifest, 'utf8'));
      } catch (e) {
        throw new Error(`${manifest} is not valid JSON: ${(e as Error).message}`);
      }
      if (typeof m.name !== 'string' || !NAME.test(m.name)) {
        throw new Error(`${manifest}: "name" must be lower-case words separated by "/"`);
      }
      const twice = found.get(m.name);
      if (twice) throw new Error(`"${m.name}" is both ${twice.dir} and ${dir}`);
      const needs = [...(m.dependencies ?? []), ...(m.optionalDependencies ?? [])];
      found.set(m.name, { name: m.name, dir, needs: needs.map((d) => String(d?.name)) });
      return;
    }
    if (depth === 0) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory() && e.name !== OPERATOR_UNLISTED && !e.name.startsWith('.')) {
        walk(join(dir, e.name), depth - 1);
      }
    }
  };
  if (existsSync(root)) walk(root, 4);
  const out: OwnExtension[] = [];
  const seen = new Set<string>();
  const visit = (name: string) => {
    const x = found.get(name);
    if (!x || seen.has(name)) return;
    seen.add(name);
    for (const n of x.needs) visit(n);
    out.push({ name, dir: x.dir });
  };
  for (const name of [...found.keys()].sort()) visit(name);
  return out;
}

/** This instance's key, made at its first use. */
async function instanceKey(dir: string): Promise<ZveltioKeypair> {
  const path = join(dir, 'extension-key.json');
  if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8')) as ZveltioKeypair;
  const key = await generateKeypair(KEY_ID);
  writeFileSync(path, `${JSON.stringify(key)}\n`, { mode: 0o600 });
  return key;
}

/** `OPERATOR_PUBLIC_KEYS_JSON` with this instance's key beside the ones already there. */
export async function trustedKeys(dir: string, current: string | undefined): Promise<string> {
  const key = await instanceKey(dir);
  let list: { keyId?: unknown }[] = [];
  if (current) {
    const parsed: unknown = JSON.parse(current);
    if (!Array.isArray(parsed))
      throw new Error('OPERATOR_PUBLIC_KEYS_JSON in .zveltio/.env is not a list');
    list = parsed.filter((k) => k?.keyId !== KEY_ID);
  }
  return JSON.stringify([...list, await exportTrustedKeyEntry(key.keyId, key.publicJwk)]);
}

/** Pack and sign a copy of the extension under `dir`; answers the copy and a digest of it. */
export async function signedCopy(
  dir: string,
  x: OwnExtension,
): Promise<{ copy: string; digest: string }> {
  await quietly(() => extensionPackCommand({ dir: x.dir }));
  const copy = join(dir, 'extensions', x.name);
  rmSync(copy, { recursive: true, force: true });
  mkdirSync(join(copy, '..'), { recursive: true });
  const from = resolve(x.dir);
  cpSync(from, copy, {
    recursive: true,
    filter: (src) => {
      const path = relative(from, src);
      return path !== OPERATOR_UNLISTED && path !== DIR_SIGNATURE_FILE && path !== '.git';
    },
  });
  const listing = await signExtensionDir(copy, x.name, await instanceKey(dir));
  return { copy, digest: createHash('sha256').update(listing).digest('hex') };
}

/** Run `fn` without its progress lines; its errors are thrown, not printed. */
async function quietly(fn: () => Promise<void>): Promise<void> {
  const log = console.log;
  console.log = () => {};
  try {
    await fn();
  } finally {
    console.log = log;
  }
}
