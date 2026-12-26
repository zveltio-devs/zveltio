import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { View } from '@zveltio/sdk/view';
import { findPage, reachable } from '@zveltio/ui/view/pages';

const answers: Record<string, unknown> = {};
const asked: string[] = [];
vi.mock('#lib/zveltio.js', () => ({
  ENGINE_URL: 'http://x',
  client: {
    get: async (path: string) => {
      asked.push(path);
      if (!(path in answers)) throw new Error('down');
      return answers[path];
    },
  },
}));

const { appPages, extensions } = await import('./extensions.svelte.js');

const view = (id: string, body: object) => ({ spec: 'zveltio.view/2', id, ...body });
const page = (path: string, schema: unknown = view('v', { list: { collection: 'c' } })) => ({
  path,
  label: 'l',
  render: 'schema' as const,
  schema,
});

beforeEach(() => {
  asked.length = 0;
  for (const k of Object.keys(answers)) delete answers[k];
});

describe('the extensions’ screens in the App', () => {
  it('puts view pages under /app, never over the App’s own routes', () => {
    const got = appPages([
      {
        name: 'crm',
        studio: {
          pages: [
            page('/admin/crm'),
            page('/admin/crm/contacts/:id'),
            page('/app/crm/today'),
            page('/admin/data/import'),
            page('/admin/old', { type: 'settings' }),
            { path: '/admin/crm/coded', label: 'code' },
          ],
        },
      },
      { name: 'only/code', studio: { pages: [{ path: '/admin/x', label: 'x' }] } },
    ]);
    expect(got.map((x) => x.name)).toEqual(['crm']);
    expect(got[0].studio?.pages?.map((p) => p.path)).toEqual([
      '/app/crm',
      '/app/crm/contacts/:id',
      '/app/crm/today',
    ]);
    expect(findPage(got, 'crm/contacts/7', '/app/')?.params).toEqual({ id: '7' });
    expect(findPage(got, 'data/import', '/app/')).toBeNull();
  });

  it('offers a screen to who reads one of the collections it draws, or runs its action', () => {
    const of = (v: object) =>
      reachable(
        v as View,
        (c) => c === 'deals',
        (a) => a === 'sync',
      );
    const deals = { type: 'list', collection: 'deals' };
    const secrets = { type: 'list', collection: 'secrets', actions: [{ action: 'sync' }] };
    expect(of({ type: 'split', panes: [secrets, deals] })).toBe(true);
    expect(of({ type: 'tabs', items: [secrets, { type: 'split', panes: [secrets] }] })).toBe(false);
    // The record itself is closed: what hangs off it does not open the screen.
    expect(of({ type: 'detail', collection: 'secrets', panels: [deals] })).toBe(false);
    expect(of({ type: 'report', action: 'sync' })).toBe(true);
    expect(of({ type: 'report', action: 'wipe' })).toBe(false);
    expect(of({ type: 'stat', source: { collection: 'deals', aggregate: 'count' } })).toBe(true);
    expect(of({ type: 'stat', source: { action: 'wipe' } })).toBe(false);
  });

  it('asks for the words in the language on screen, and says when the engine did not answer', async () => {
    await extensions.load('ro');
    expect(asked).toContain('/api/extensions?messages=ro');
    expect(extensions.failed).toBe(true);
    answers['/api/extensions?messages=ro'] = {
      extensions: ['crm'],
      meta: [
        { name: 'crm', studio: { pages: [page('/admin/crm')] }, messages: { 'crm.t': 'Clienți' } },
        { name: 'off', studio: { pages: [page('/admin/off')] }, messages: { 'off.t': 'x' } },
      ],
    };
    answers['/api/actions'] = { actions: [{ extension: 'crm', name: 'sync' }] };
    await extensions.load('ro');
    expect(extensions.failed).toBe(false);
    expect(extensions.list?.map((x) => x.name)).toEqual(['crm']);
    expect(extensions.messages).toEqual({ 'crm.t': 'Clienți' });
    expect(extensions.run.has('crm.sync')).toBe(true);
  });
});

/**
 * An extension writes `common.*` keys that Studio's catalogue has, and the kit
 * asks for the words `host.ts` lists: one missing here would show as its key.
 */
describe('the words of the views', () => {
  const root = join(import.meta.dirname, '../../../..');
  const read = (path: string) => JSON.parse(readFileSync(join(root, path), 'utf8'));
  const kit = readFileSync(join(root, 'packages/ui/src/view/host.ts'), 'utf8');
  const words = [...kit.matchAll(/^ {2}\| '([^']+)'/gm)].map((x) => x[1]);
  const shared = Object.keys(read('packages/studio/messages/core/en.json')).filter((k) =>
    k.startsWith('common.'),
  );

  it('are all in the App’s catalogues', () => {
    expect(words.length).toBeGreaterThan(40);
    for (const file of readdirSync(join(root, 'packages/client/messages'))) {
      const has = read(`packages/client/messages/${file}`);
      expect(
        [...words, ...shared].filter((k) => !(k in has)),
        file,
      ).toEqual([]);
    }
  });
});
