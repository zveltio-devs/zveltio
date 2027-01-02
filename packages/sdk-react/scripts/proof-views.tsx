#!/usr/bin/env bun
/**
 * ADR 0042 acceptance, run in CI: a front end written without Svelte,
 * importing only the SDK, lists the extensions' pages and draws their views,
 * including the fallback.
 *
 * Builds an engine stand-in from the extensions catalogue (SIBLING_ROOT): the
 * manifests' pages as `GET /api/extensions` answers them, the declared
 * collections as `GET /api/data`, the actions as `GET /api/actions`, one record
 * per collection. Then `@zveltio/react` lists the pages (`extensionPages`),
 * reads each (`loadView`) and draws it on the server (`ViewRenderer`).
 *
 * The SDK's samples of `files` and `chat` are drawn too.
 *
 * `@zveltio/vue` then draws the same read, and its HTML must be React's: the same
 * elements, attributes and text, so one stylesheet and one set of tests fit both.
 *
 * Fails on: an empty catalogue, a page that does not validate, a page that
 * throws while read or drawn, a page whose HTML draws nothing, a page the two
 * draw differently.
 *
 * Usage: bun scripts/proof-views.tsx   (from packages/sdk-react)
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { renderToString } from 'react-dom/server';
import type { AggregateParams, ZveltioClient } from '@zveltio/sdk';
import { drawWithVue } from '../../sdk-vue/scripts/draw.ts';
import { requireSibling, SIBLING_ROOT } from '../../../scripts/lib/require-sibling.ts';
import {
  extensionPages,
  type Loaded,
  loadView,
  type ViewHost,
  ViewRenderer,
} from '../src/view.tsx';

requireSibling(SIBLING_ROOT, 'proof-views');

/** The parts of a manifest read here; `validateView` checks what is drawn. */
interface Manifest {
  name?: string;
  collections?: (string | { name: string })[];
  studio?: { pages?: { path: string; schema?: unknown }[] };
  actions?: { name: string; input?: unknown }[];
}
type Json = Record<string, unknown>;

function manifests(dir: string, acc: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) manifests(full, acc);
    else if (name === 'manifest.json') acc.push(full);
  }
  return acc;
}

const read = <T = Json>(f: string): T | null => {
  try {
    return JSON.parse(readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};

const meta: Json[] = [];
const collections = new Map<string, { name: string; type: string; is_system?: boolean }[]>();
const actions: Json[] = [];
for (const file of manifests(SIBLING_ROOT)) {
  const m = read<Manifest>(file);
  if (!m?.name) continue;
  const dir = dirname(file);
  const pages = (m.studio?.pages ?? []).map((p) => ({
    ...p,
    schema: typeof p.schema === 'string' ? read(join(dir, 'studio', p.schema)) : p.schema,
  }));
  meta.push({ name: m.name, studio: { pages } });
  for (const c of m.collections ?? []) {
    const name = typeof c === 'string' ? c : c.name;
    const decl = read<{ fields?: { name: string; type: string }[] }>(
      join(dir, 'schema', 'collections', `${name}.json`),
    );
    collections.set(name, [{ name: 'id', type: 'uuid', is_system: true }, ...(decl?.fields ?? [])]);
  }
  for (const a of m.actions ?? [])
    actions.push({ extension: m.name, name: a.name, input: a.input ?? {} });
}

// Kinds the catalogue may have no page of yet: the SDK's own samples of them.
const samples = join(import.meta.dir, '../../sdk/extension-api/samples/views');
meta.push({
  name: 'samples',
  studio: {
    pages: ['files', 'chat'].map((kind) => ({
      path: `/admin/samples/${kind}`,
      label: kind,
      schema: read(join(samples, `${kind}.json`)),
    })),
  },
});
const stored = {
  id: 'f1',
  original_name: 'offer.pdf',
  size: 2048,
  mimetype: 'application/pdf',
  visibility: 'tenant',
  created_at: '2027-01-01T10:00:00Z',
};

const record = (c: string): Json =>
  Object.fromEntries(
    (collections.get(c) ?? []).map((f) => [f.name, f.name === 'id' ? 'r1' : `${c}.${f.name}`]),
  );

const engine = {
  get: async (path: string) => {
    if (path === '/api/extensions') return { extensions: meta.map((m) => m.name), meta };
    if (path === '/api/data')
      return { collections: [...collections].map(([name, fields]) => ({ name, fields })) };
    if (path === '/api/storage/folders')
      return { folders: [{ id: 'd1', name: 'Offers', parent_id: null }] };
    if (path.startsWith('/api/storage?')) return { files: [stored] };
    throw new Error(`unexpected GET ${path}`);
  },
  storage: { quota: async () => ({ used_bytes: 2048, quota_bytes: 4096 }) },
  post: async () => ({ result: null }),
  collection: (c: string) => ({
    list: async () => ({ records: [record(c)], pagination: { total: 1, page: 1, limit: 25 } }),
    get: async () => record(c),
    aggregate: async ({ fn }: AggregateParams) => ({
      data: [{ group: {}, values: Object.fromEntries(fn.map((f) => [f, `${c}.${f}`])) }],
      truncated: false,
    }),
  }),
  actions: { list: async () => ({ actions }) },
} as unknown as ZveltioClient;

/** HTML as both frameworks mean it: no comments, attributes in order, one way to write an empty one. */
const plain = (html: string) =>
  html
    .replace(/<!--.*?-->/gs, '')
    .replace(/<([a-zA-Z0-9]+)((?:\s+[^\s=>/]+(?:="[^"]*")?)*)\s*\/?>/g, (_, tag, attrs: string) => {
      const list = [...attrs.matchAll(/([^\s=]+)(?:="([^"]*)")?/g)]
        .map(([, k = '', v]) => [k.toLowerCase(), v])
        .map(([k, v]) => `${k}="${k === 'style' ? (v ?? '').replace(/;$/, '') : (v ?? '')}"`)
        .sort();
      return `<${[tag, ...list].join(' ')}>`;
    })
    .replace(/&#x27;|&#39;/g, "'");

const kinds = (n: Loaded): string[] => [
  n.from ? `${n.from}→${n.kind}` : n.kind,
  ...('children' in n ? n.children.flatMap(kinds) : []),
  ...('panels' in n ? n.panels.flatMap(kinds) : []),
];

const host: ViewHost = {
  t: (s?: string) => s ?? '',
  scope: {},
  press: () => {},
  select: () => {},
  facet: () => {},
  report: () => {},
  save: () => {},
  file: () => {},
  say: async () => true,
};
const pages = await extensionPages(engine);
const failures: string[] = [];
const drawn = new Map<string, number>();
for (const p of pages) {
  const where = `${p.extension} ${p.path}`;
  if (!p.view.ok) {
    failures.push(
      `${where}: invalid — ${p.view.issues.map((i) => `${i.path} ${i.message}`).join('; ')}`,
    );
    continue;
  }
  try {
    const node = await loadView(engine, p.extension, p.view.view, {
      params: { id: 'r1' },
      // The sample chat is read with its conversation chosen, and so has messages.
      selected: { conversation: 'c1' },
      user: 'u1',
    });
    const html = renderToString(<ViewRenderer node={node} host={host} />);
    if (!html.includes('zv-view')) failures.push(`${where}: drew nothing`);
    if (html.includes('is not drawn here')) failures.push(`${where}: a kind with no fallback`);
    const [react, vue] = [plain(html), plain(await drawWithVue(node, host))];
    if (react !== vue) {
      const at = [...react].findIndex((c, i) => c !== vue[i]);
      const around = (x: string) => x.slice(Math.max(0, at - 60), at + 80);
      failures.push(
        `${where}: Vue draws it differently\n    react …${around(react)}\n    vue   …${around(vue)}`,
      );
    }
    for (const k of kinds(node)) drawn.set(k, (drawn.get(k) ?? 0) + 1);
  } catch (e) {
    failures.push(`${where}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

if (pages.length === 0)
  failures.push(`no view/2 page under ${relative(process.cwd(), SIBLING_ROOT) || '.'}`);
const summary = [...drawn]
  .sort()
  .map(([k, n]) => `${k} ${n}`)
  .join(', ');
if (failures.length) {
  console.error(`✗ proof-views: ${failures.length} of ${pages.length} pages failed`);
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
console.log(
  `✓ proof-views: @zveltio/react and @zveltio/vue drew ${pages.length} pages alike (${summary})`,
);
