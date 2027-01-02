/**
 * `a` and `a/b` both answer under `/ext/a/b/…`: the permission gate takes the
 * longer name and the router the one mounted first, so only one of them loads.
 */
import { describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import type { ExtensionLoader } from '../../lib/extensions/extension-loader.js';
import type { ExtensionContext } from '../../lib/extensions/internals.js';
import { loadExtensionFromDir } from '../../lib/extensions/load.js';

describe('extension names nested in one another', () => {
  const refusal = async (name: string, loaded: string) => {
    const lastLoadError = new Map<string, string>();
    const loader = { lastLoadError, loaded: new Map([[loaded, {}]]), extDirs: new Map() };
    await loadExtensionFromDir(
      loader as unknown as ExtensionLoader,
      name,
      {} as Hono,
      {} as ExtensionContext,
      '/nonexistent',
    );
    return lastLoadError.get(name) ?? '';
  };

  it('refuses the second, whichever it is', async () => {
    expect(await refusal('crm/mail', 'crm')).toContain('share the path /ext/crm/mail');
    expect(await refusal('crm', 'crm/mail')).toContain('share the path /ext/crm/mail');
  });

  it('a name that only starts with the same letters is no clash', async () => {
    expect(await refusal('crm-plus', 'crm')).not.toContain('share the path');
    expect(await refusal('crm/mail', 'crm/calls')).not.toContain('share the path');
  });
});
