/**
 * The first tests this package has had.
 *
 * Same reason as `@zveltio/react`'s: `@zveltio/vue` is published to npm and CI
 * ran nothing against it. What is asserted here is the same pair — the export
 * surface, and the injection boundary every composable in the package depends
 * on — because those are what a refactor breaks silently in a package whose
 * consumers all live in other repositories.
 *
 * Rendered with `vue/server-renderer`, so no DOM and nothing to configure.
 */

import { describe, expect, it } from 'bun:test';
import { type App, createRenderer, createSSRApp, defineComponent, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import type { ZveltioClient } from '@zveltio/sdk';
import * as pkg from './index.js';
import { ZVELTIO_CLIENT_KEY, ZveltioPlugin, type ZveltioPluginOptions } from './plugin.js';
import { useAuth } from './composables/useAuth.js';
import { useCollection } from './composables/useCollection.js';

const fakeClient = { baseUrl: 'http://example.invalid' } as unknown as ZveltioClient;

describe('@zveltio/vue export surface', () => {
  const composables = [
    'useCollection',
    'useRecord',
    'useSyncCollection',
    'useSyncStatus',
    'useRealtime',
    'useAuth',
    'useStorage',
  ] as const;

  it.each([...composables])('exports %s as a function', (name: string) => {
    expect(typeof (pkg as Record<string, unknown>)[name]).toBe('function');
  });

  it('exports the plugin, its injection key and the re-exported core client', () => {
    expect(typeof pkg.ZveltioPlugin.install).toBe('function');
    expect(pkg.ZVELTIO_CLIENT_KEY).toBe('zveltio-client');
    expect(typeof pkg.createZveltioClient).toBe('function');
    expect(typeof pkg.ZveltioClient).toBe('function');
  });
});

describe('ZveltioPlugin', () => {
  it('provides the client under the documented key', () => {
    const provided: Record<string, unknown> = {};
    // A one-method stand-in for `App`, on purpose: installing into a real app
    // would drag in a renderer to assert a single `provide` call. Cast through
    // `unknown` rather than `any` so the narrowing is stated once, here.
    const app = {
      provide: (k: string, v: unknown) => {
        provided[k] = v;
      },
    } as unknown as App;

    ZveltioPlugin.install(app, { client: fakeClient });

    expect(provided[ZVELTIO_CLIENT_KEY]).toBe(fakeClient);
  });

  it('refuses to install without a client rather than providing undefined', () => {
    const app = { provide: () => {} } as unknown as App;
    const noOptions = {} as unknown as ZveltioPluginOptions;

    expect(() => ZveltioPlugin.install(app, noOptions)).toThrow(
      /\[ZveltioPlugin\] options\.client is required/,
    );
  });
});

describe('the injection boundary', () => {
  it('throws a named error when a composable runs without the plugin', async () => {
    const Orphan = defineComponent({
      setup() {
        useCollection('anything');
        return () => h('span', 'unreachable');
      },
    });

    // Vue reports a setup-phase throw through the app's error handler, so catch
    // it there rather than relying on renderToString to reject.
    let caught: unknown;
    const app = createSSRApp(Orphan);
    app.config.errorHandler = (err) => {
      caught = err;
    };
    await renderToString(app);

    expect(String((caught as Error | undefined)?.message)).toMatch(
      /useCollection must be used within ZveltioPlugin/,
    );
  });
});

describe('reactive arguments', () => {
  // `@zveltio/react` re-fetches when a hook's id or options change. The Vue
  // composables took plain values, so `watch(() => id, load)` watched a
  // constant and a route change left the old record on screen.
  it('useRecord re-fetches when a getter id changes', async () => {
    const { ref, nextTick } = await import('vue');
    const { useRecord } = await import('./composables/useRecord.js');
    const seen: string[] = [];
    const client = {
      collection: () => ({
        get: async (id: string) => {
          seen.push(id);
          return { id };
        },
      }),
    } as unknown as ZveltioClient;
    const id = ref('a');
    // `runWithContext` gives the composable the plugin's `inject` without a
    // DOM renderer; `onMounted` has no instance there, so only the watcher
    // can issue the fetch this test sees.
    const app = createSSRApp(defineComponent({ render: () => null }));
    app.use(ZveltioPlugin, { client });
    const warn = console.warn;
    console.warn = () => {};
    try {
      app.runWithContext(() => useRecord('posts', () => id.value));
    } finally {
      console.warn = warn;
    }
    id.value = 'b';
    await nextTick();
    expect(seen).toContain('b');
  });

  it('a record that cannot be read does not leave the one before on screen', async () => {
    const { ref, nextTick } = await import('vue');
    const { useRecord } = await import('./composables/useRecord.js');
    let away = false;
    const client = {
      collection: () => ({
        get: async (id: string) => {
          if (id === 'gone' || away) throw new Error('refused');
          return { id };
        },
      }),
    } as unknown as ZveltioClient;
    const id = ref('');
    const app = createSSRApp(defineComponent({ render: () => null }));
    app.use(ZveltioPlugin, { client });
    const warn = console.warn;
    console.warn = () => {};
    const record = app.runWithContext(() => useRecord('posts', id));
    console.warn = warn;
    id.value = 'a';
    await nextTick();
    await Bun.sleep(0);
    expect(record.data.value).toEqual({ id: 'a' });
    // The same record asked again: what is on screen is still its answer.
    away = true;
    await record.refetch();
    expect(record.data.value).toEqual({ id: 'a' });
    id.value = 'gone';
    await nextTick();
    await Bun.sleep(0);
    expect(record.data.value).toBeNull();
    expect(record.error.value?.message).toBe('refused');
  });

  it('a slow answer for the arguments before does not replace the current one', async () => {
    const { ref, nextTick } = await import('vue');
    const { useRecord } = await import('./composables/useRecord.js');
    const answer: Record<string, (row: unknown) => void> = {};
    const client = {
      collection: () => ({
        get: (id: string) =>
          new Promise((resolve) => {
            answer[id] = resolve;
          }),
        list: ({ search }: { search: string }) =>
          new Promise((resolve) => {
            answer[search] = resolve;
          }),
      }),
    } as unknown as ZveltioClient;
    const id = ref('');
    const search = ref('');
    const app = createSSRApp(defineComponent({ render: () => null }));
    app.use(ZveltioPlugin, { client });
    const warn = console.warn;
    console.warn = () => {};
    const [record, list] = app.runWithContext(() => [
      useRecord('posts', id),
      useCollection('posts', () => ({ search: search.value })),
    ]);
    console.warn = warn;
    for (const [x, y] of [
      ['a', 's-a'],
      ['b', 's-b'],
    ]) {
      id.value = x!;
      search.value = y!;
      await nextTick();
    }
    answer.b!({ id: 'b' });
    answer['s-b']!({ records: ['b'] });
    await Bun.sleep(0);
    answer.a!({ id: 'a' });
    answer['s-a']!({ records: ['a'] });
    await Bun.sleep(0);
    expect(record.data.value).toEqual({ id: 'b' });
    expect(list.data.value).toEqual(['b']);
    expect(record.loading.value).toBe(false);
  });
});

describe('useAuth', () => {
  /** Mounts for real, on a renderer that draws nothing: `onMounted` runs, no DOM is needed. */
  function mounted(auth: Record<string, () => Promise<unknown>>) {
    const node = () => ({});
    const { createApp } = createRenderer<object, object>({
      createElement: node,
      createText: node,
      createComment: node,
      insert: () => {},
      remove: () => {},
      patchProp: () => {},
      setText: () => {},
      setElementText: () => {},
      parentNode: () => null,
      nextSibling: () => null,
    });
    let state!: ReturnType<typeof useAuth>;
    const app = createApp(
      defineComponent({
        setup() {
          state = useAuth();
          return () => null;
        },
      }),
    );
    app.use(ZveltioPlugin, { client: { auth } as unknown as ZveltioClient });
    app.mount({});
    return state;
  }

  it('a session that cannot be read is an error, not a signed-out visitor', async () => {
    const state = mounted({ session: () => Promise.reject(new Error('server is down')) });
    await Bun.sleep(0);
    expect(state.loading.value).toBe(false);
    expect(state.error.value?.message).toBe('server is down');

    const nobody = mounted({ session: async () => null });
    await Bun.sleep(0);
    expect(nobody.error.value).toBeNull();
    expect(nobody.user.value).toBeNull();
  });

  it('a slow first answer does not sign out who has just signed in', async () => {
    const answers: ((v: unknown) => void)[] = [];
    const state = mounted({
      session: () => new Promise((resolve) => answers.push(resolve)),
      login: async () => ({}),
    });
    const login = state.login('ana@example.com', 'secret');
    await Bun.sleep(0);
    answers[1]!({ user: { id: 'ana' }, session: { id: 's' } });
    await login;
    answers[0]!(null);
    await Bun.sleep(0);
    expect(state.user.value).toEqual({ id: 'ana' });
  });
});
