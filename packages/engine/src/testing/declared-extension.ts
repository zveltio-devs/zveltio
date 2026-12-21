/**
 * Tests only: put a declared-model extension on disk as an operator's own
 * (ADR 0056 d1, level 3): a manifest naming `collections`, their
 * `schema/collections/*.json`, the digest the manifest carries, an entry, and
 * the operator signature written last. A migration is not an option any more:
 * a collection is how a fixture has a schema to apply, to refuse while pending,
 * and to purge.
 */

import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { readSchemaDir, schemaDigest } from '../lib/extensions/index.js';
import { signAsOperator } from './operator-signed.js';

export interface DeclaredExtensionOptions {
  version?: string;
  /** Collection names; each gets one text field `title`. */
  collections?: string[];
  /** The module's source; a worker that registers nothing by default. */
  entry?: string;
  /** Sign it as an operator does (default); false leaves the signing to the caller (a registry archive). */
  sign?: boolean;
  /** More manifest fields (dependencies, …). */
  manifest?: Record<string, unknown>;
  /** Where to write it instead of `<base>/<name>` (the manifest still names `name`). */
  dir?: string;
}

/** Replace `<base>/<name>` with the extension described and sign it; the key id, or null unsigned. */
export async function putDeclaredExtension(
  base: string,
  name: string,
  {
    version = '1.0.0',
    collections = [],
    entry,
    sign = true,
    dir: at,
    manifest: more,
  }: DeclaredExtensionOptions = {},
): Promise<string | null> {
  const dir = at ?? join(base, name);
  rmSync(dir, { recursive: true, force: true });
  const manifest: Record<string, unknown> = {
    name,
    displayName: name,
    category: 'fixture',
    version,
    zveltioMinVersion: '1.0.0',
    permissions: [],
    contributes: { engine: true, studio: false },
    engine: { entry: 'engine/index.js', format: 'esm', target: 'bun', bundled: true },
    collections,
    ...more,
  };
  await Bun.write(
    join(dir, 'engine/index.js'),
    entry ??
      `export default { name: ${JSON.stringify(name)}, category: 'fixture', async register() {} };`,
  );
  for (const c of collections) {
    await Bun.write(
      join(dir, `schema/collections/${c}.json`),
      JSON.stringify({ name: c, fields: [{ name: 'title', type: 'text' }] }),
    );
  }
  if (collections.length > 0) {
    manifest.integrity = { schemaSha256: schemaDigest(await readSchemaDir(dir)) };
  }
  await Bun.write(join(dir, 'manifest.json'), JSON.stringify(manifest));
  return sign ? signAsOperator(dir, name) : null;
}
