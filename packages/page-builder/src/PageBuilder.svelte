<script lang="ts">
/**
 * The page-builder canvas for one page of `content/pages`: a front-end package
 * (ADR 0042 decision 9, ADR 0077 decision 4). Studio draws it instead of the
 * extension's `pages.builder` view; any front end can mount it the same way.
 * It reads and writes only through the data API and the extension's `publish`
 * action, as the user, with the API client the host passes in (`host.ts`).
 */
import { onDestroy, onMount } from 'svelte';
import { ArrowLeft, Monitor, Save, Smartphone, Tablet, Undo2, Redo2 } from '@lucide/svelte';
import { type PageBuilderHost, setHost } from './host.js';
import type { Block } from './lib/builder-types.js';
import {
  ensureIds,
  findById,
  patchById,
  removeById,
  SECTION_TYPE,
  takesChildren,
} from '@zveltio/sdk/page';
import { word } from './lib/builder-types.js';
import { insertAll } from './lib/ready.js';
import type { Breakpoint } from '@zveltio/sdk/page';
import { type Theme, themeOf } from '@zveltio/sdk/theme';
import {
  type SiteFooter,
  type SiteHeader,
  type SiteMenus,
  pageLayout,
  siteFooter,
  siteHeader,
  siteMenu,
} from '@zveltio/sdk/page';
import {
  type CanvasFrame,
  type FramePart,
  type LayoutRow,
  defaultWrites,
  freeName,
  layoutBody,
  layoutOf,
  layoutRow,
} from './lib/frame.js';
import {
  type SectionRow,
  asSection,
  canBeSection,
  detached,
  sectionRow,
  toReference,
} from './lib/sections.js';
import SectionPanel from './builder/SectionPanel.svelte';
import FramePanel from './builder/FramePanel.svelte';
import BlockLibrary from './builder/BlockLibrary.svelte';
import Canvas from './builder/Canvas.svelte';
import PropertiesPanel from './builder/PropertiesPanel.svelte';

const PAGES = '/api/data/pages';
const SITES = '/api/data/page_sites';
const LAYOUTS = '/api/data/page_layouts';
const SECTIONS = '/api/data/page_sections';
const MENUS = '/api/data/page_menus';
const EXT = '/ext/content/pages';

type PageMeta = {
  id: string;
  title: string;
  slug: string;
  blocks?: Block[] | string;
  site_id?: string | null;
  layout_id?: string | null;
};

/** The `page_sites` columns the frame reads. */
type SiteRow = {
  id: string;
  name?: string;
  site_name?: string | null;
  site_logo_url?: string | null;
  header?: unknown;
  footer?: unknown;
  theme?: unknown;
};

/** The site the page belongs to, its frame as last saved, and what the panels changed. */
type FrameState = {
  site: { id: string; name: string; logoUrl: string | null };
  header: SiteHeader;
  footer: SiteFooter;
  menus: SiteMenus;
  layouts: LayoutRow[];
  pageLayoutId: string | null;
  saved: {
    header: string;
    footer: string;
    layouts: Record<string, string>;
    pageLayoutId: string | null;
  };
};

/** The page to edit, and what the editor needs from the front end that mounts it. */
let {
  pageId,
  host,
  unsaved = $bindable(false),
}: {
  pageId: string;
  host: PageBuilderHost;
  /** Bind it to know whether leaving now would lose changes; the host owns the way out. */
  unsaved?: boolean;
} = $props();

// The host is fixed for the editor's life: its parts read it once, at mount.
// svelte-ignore state_referenced_locally
setHost(host);
// svelte-ignore state_referenced_locally
const { api, m, notify: toast } = host;

let meta = $state<PageMeta | null>(null);
let blocks = $state<Block[]>([]);
/** The blocks as last loaded or saved. Every edit replaces the list, so identity says whether it moved. */
let savedBlocks = $state.raw<Block[]>([]);
let selectedId = $state<string | null>(null);
let device = $state<Breakpoint>('base');
let history = $state<Block[][]>([]);
let future = $state<Block[][]>([]);
let loading = $state(true);
let saving = $state(false);
let collections = $state<string[]>([]);
let collectionFields = $state<Record<string, string[]>>({});
let iconNames = $state<string[]>([]);
/** The icon set, name to SVG path, so the canvas draws icons as the site does. */
let iconPaths = $state<Record<string, string>>({});

/** What the extension's `/vocabulary` serves. `iconPaths` arrived in pages 2.6.0. */
interface Vocabulary {
  icons?: string[];
  iconPaths?: unknown;
  motion?: string[];
}

/** Keeps only string paths: an older or broken answer leaves icons as placeholders. */
function pathsOf(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, d] of Object.entries(v)) if (typeof d === 'string') out[k] = d;
  return out;
}
let motionTypes = $state<string[]>([]);
/** The site's frame (ADR 0078 slice c); `null` for a page of no site or a site the user may not read. */
let frame = $state<FrameState | null>(null);
/** The site's own theme, and the tenant's (else the instance's) from the public settings. */
let siteOwnTheme = $state.raw<Theme | null>(null);
let baseTheme = $state.raw<Theme | null>(null);
/** What the site is drawn with, picked as `content/pages` `siteTheme` picks it: never the two mixed. */
const theme = $derived(siteOwnTheme ?? baseTheme);
/** The frame panel open on the right, instead of a block's properties. */
let panel = $state<FramePart | null>(null);

/** The site's reusable sections (ADR 0078 slice d), by name. */
let sections = $state.raw<SectionRow[]>([]);
/**
 * The section open for editing in place of the page, and the page as it was
 * left. The canvas, undo and Save then work on the section's blocks.
 */
let editing = $state.raw<{
  id: string;
  name: string;
  page: { blocks: Block[]; savedBlocks: Block[]; history: Block[][]; future: Block[][] };
} | null>(null);

const drawnLayout = $derived(frame ? layoutOf(frame.layouts, frame.pageLayoutId) : null);
const canvasFrame = $derived<CanvasFrame | null>(
  frame
    ? {
        header: frame.header,
        footer: frame.footer,
        // No layout row: the built-in one, as on the site.
        layout: drawnLayout ?? pageLayout(null),
        menus: frame.menus,
        name: frame.site.name,
        logoUrl: frame.site.logoUrl,
      }
    : null,
);

/** The records of a data API list answer. */
function records(res: unknown): unknown[] {
  const r = (res as { records?: unknown } | null)?.records;
  return Array.isArray(r) ? r : [];
}

const filter = (f: Record<string, unknown>) => encodeURIComponent(JSON.stringify(f));

/**
 * The page's site, its layouts and the menus, for the frame. Any of them the
 * user may not read leaves the frame off (no site) or empty (layouts, menus),
 * as the public site does; the page's blocks stay editable either way.
 */
async function loadFrame(page: PageMeta): Promise<void> {
  frame = null;
  siteOwnTheme = null;
  sections = [];
  if (!page.site_id) return;
  try {
    const site = await api.get<SiteRow>(`${SITES}/${page.site_id}`);
    if (!site?.id) return;
    siteOwnTheme = themeOf(site.theme);
    const [layoutRes, menuRes, sectionRes] = await Promise.all([
      api
        .get<unknown>(
          `${LAYOUTS}?filter=${filter({ site_id: site.id })}&limit=200&sort=name&order=asc`,
        )
        .catch(() => null),
      api.get<unknown>(`${MENUS}?limit=50`).catch(() => null),
      api
        .get<unknown>(
          `${SECTIONS}?filter=${filter({ site_id: site.id })}&limit=200&sort=name&order=asc`,
        )
        .catch(() => null),
    ]);
    sections = records(sectionRes).flatMap((r) => sectionRow(r) ?? []);
    const layouts = records(layoutRes).flatMap((r) => layoutRow(r) ?? []);
    const menuRows = records(menuRes) as Array<{ menu_key?: string; items?: unknown }>;
    const menu = (key: string) => siteMenu(menuRows.find((r) => r.menu_key === key)?.items);
    const header = siteHeader(site.header);
    const footer = siteFooter(site.footer);
    const pageLayoutId = page.layout_id ?? null;
    frame = {
      site: {
        id: site.id,
        name: site.site_name || site.name || '',
        logoUrl: site.site_logo_url ?? null,
      },
      header,
      footer,
      menus: { main: menu('main'), footer: menu('footer') },
      layouts,
      pageLayoutId,
      saved: {
        header: JSON.stringify(header),
        footer: JSON.stringify(footer),
        layouts: Object.fromEntries(layouts.map((l) => [l.id, JSON.stringify(layoutBody(l))])),
        pageLayoutId,
      },
    };
  } catch {
    frame = null;
  }
}

function openPanel(part: FramePart) {
  selectedId = null;
  panel = part;
}

/** A layout edited in the panel; marking it the default clears every other. */
function setLayout(next: LayoutRow) {
  if (!frame) return;
  const was = frame.layouts.find((l) => l.id === next.id);
  let list = frame.layouts.map((l) => (l.id === next.id ? next : l));
  if (next.is_default !== was?.is_default) {
    const writes = defaultWrites(list, next.is_default ? next.id : null);
    // Clearing the only default leaves none: the built-in layout then answers.
    list = list.map((l) => {
      const w = writes.find((x) => x.id === l.id);
      return w ? { ...l, is_default: w.is_default } : l;
    });
  }
  frame.layouts = list;
}

/** A new layout for the site, created at once so the page can name it; the site's default when it is the first. */
async function addLayout(): Promise<void> {
  if (!frame) return;
  const body = {
    site_id: frame.site.id,
    name: freeName(frame.layouts, m['pageBuilder.frameNewLayout']!()),
    is_default: frame.layouts.length === 0,
  };
  try {
    const row = layoutRow(await api.post<unknown>(LAYOUTS, body));
    if (!row) throw new Error(m['pageBuilder.failed']!());
    frame.layouts = [...frame.layouts, row];
    frame.saved.layouts[row.id] = JSON.stringify(layoutBody(row));
    frame.pageLayoutId = row.id;
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['pageBuilder.failed']!());
  }
}

/** Runs the extension's `saveSection`, which checks and sanitizes the blocks, and answers the saved row. */
async function postSection(body: Record<string, unknown>): Promise<SectionRow> {
  const res = await api.post<{ result?: unknown }>(`${EXT}/actions/saveSection`, body);
  const row = sectionRow(res?.result);
  if (!row) throw new Error(m['pageBuilder.failed']!());
  return row;
}

/** Saves the selected block as a section of the site, and leaves the page showing that section in its place. */
async function saveAsSection(block: Block, name: string): Promise<void> {
  if (!frame || saving) return;
  saving = true;
  try {
    const row = await postSection({ site_id: frame.site.id, name, blocks: asSection(block) });
    sections = [...sections, row].sort((a, b) => a.name.localeCompare(b.name));
    // A block deleted while the request ran has no place left to take.
    if (!findById(blocks, block.id)) return;
    const reference = toReference(block, row.id);
    commit(patchById(blocks, block.id, () => reference));
    selectedId = reference.id;
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['pageBuilder.failed']!());
  } finally {
    saving = false;
  }
}

function openSection(section: SectionRow) {
  editing = {
    id: section.id,
    name: section.name,
    page: { blocks, savedBlocks, history, future },
  };
  blocks = section.blocks;
  savedBlocks = blocks;
  history = [];
  future = [];
  selectedId = null;
  panel = null;
}

function closeSection() {
  if (!editing) return;
  if (blocks !== savedBlocks && !confirm(m['pageBuilder.sectionUnsavedConfirm']!())) return;
  ({ blocks, savedBlocks, history, future } = editing.page);
  editing = null;
  selectedId = null;
}

function detachSection(block: Block, section: SectionRow) {
  const copy = detached(block, section);
  commit(patchById(blocks, block.id, () => copy));
  selectedId = copy.id;
}

/** Writes the open section; every page that holds it shows the change at once. */
async function saveSection(): Promise<void> {
  if (!editing || saving) return;
  saving = true;
  const { id, name } = editing;
  const sent = blocks;
  try {
    const row = await postSection({ id, name, blocks: sent });
    savedBlocks = sent;
    sections = sections.map((s) => (s.id === id ? row : s));
    toast.success(m['common.saved']?.() ?? 'Saved');
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['pageBuilder.failed']!());
  } finally {
    saving = false;
  }
}

/** Save, for what the canvas shows: the page, or the section opened in its place. */
const save = () => (editing ? saveSection() : savePage());

/** Writes what the frame panels changed: the site's header and footer, then each layout. */
async function saveFrame(): Promise<void> {
  if (!frame) return;
  const f = frame;
  const header = JSON.stringify(f.header);
  const footer = JSON.stringify(f.footer);
  if (header !== f.saved.header || footer !== f.saved.footer) {
    await api.patch(`${SITES}/${f.site.id}`, { header: f.header, footer: f.footer });
    f.saved.header = header;
    f.saved.footer = footer;
  }
  // Clear a default before setting another, so a reader between two writes sees at most one.
  const changed = f.layouts
    .filter((l) => JSON.stringify(layoutBody(l)) !== f.saved.layouts[l.id])
    .sort((a, b) => Number(a.is_default) - Number(b.is_default));
  for (const l of changed) {
    await api.patch(`${LAYOUTS}/${l.id}`, layoutBody(l));
    f.saved.layouts[l.id] = JSON.stringify(layoutBody(l));
  }
}

const frameUnsaved = $derived(
  frame !== null &&
    (JSON.stringify(frame.header) !== frame.saved.header ||
      JSON.stringify(frame.footer) !== frame.saved.footer ||
      frame.pageLayoutId !== frame.saved.pageLayoutId ||
      frame.layouts.some((l) => JSON.stringify(layoutBody(l)) !== frame!.saved.layouts[l.id])),
);
$effect(() => {
  unsaved =
    blocks !== savedBlocks ||
    (editing !== null && editing.page.blocks !== editing.page.savedBlocks) ||
    frameUnsaved;
});

const selectedBlock = $derived(findById(blocks, selectedId));

function commit(next: Block[]) {
  history = [...history, blocks];
  future = [];
  blocks = next;
}

function undo() {
  if (!history.length) return;
  future = [blocks, ...future];
  blocks = history[history.length - 1]!;
  history = history.slice(0, -1);
}

function redo() {
  if (!future.length) return;
  history = [...history, blocks];
  blocks = future[0]!;
  future = future.slice(1);
}

/** Add blocks (one, or a ready-made part's few) at the end of the selected container, else of the page. */
function onAdd(added: Block[]) {
  if (!added.length) return;
  const selectedBlk = findById(blocks, selectedId);
  if (selectedBlk && takesChildren(selectedBlk)) {
    const kids = (selectedBlk.content?.children ?? []) as Block[];
    commit(insertAll(blocks, selectedBlk.id, kids.length, added));
  } else {
    commit(insertAll(blocks, null, blocks.length, added));
  }
  selectedId = added[0]!.id;
}

function onPatch(fn: (b: Block) => Block) {
  if (!selectedId) return;
  commit(patchById(blocks, selectedId, fn));
}

async function loadPage(): Promise<void> {
  if (!pageId) return;
  loading = true;
  try {
    meta = await api.get<PageMeta>(`${PAGES}/${pageId}`);
    if (!meta) throw new Error(m['pageBuilder.pageNotFound']!());
    const raw =
      typeof meta.blocks === 'string' ? JSON.parse(meta.blocks || '[]') : (meta.blocks ?? []);
    blocks = ensureIds(Array.isArray(raw) ? raw : []);
    savedBlocks = blocks;
    history = [];
    future = [];
    selectedId = null;
    panel = null;
    editing = null;
    void loadFrame(meta);
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['pageBuilder.failed']!());
    meta = null;
  } finally {
    loading = false;
  }
}

async function loadExtras(): Promise<void> {
  try {
    const [vocab, cols, settings] = await Promise.all([
      // The fallback is typed, not bare: `.catch(() => ({}))` widens the result
      // to `{…} | {}`, and neither `icons` nor `motion` exists on `{}` — so the
      // two reads below were type errors that nothing ran.
      api.get<Vocabulary>(`${EXT}/vocabulary`).catch((): Vocabulary => ({})),
      api
        .get<{ collections?: Array<{ name: string; fields?: Array<{ name: string }> }> }>(
          '/api/collections',
        )
        .catch(() => ({ collections: [] })),
      api.get<{ theme?: unknown }>('/api/settings/public').catch(() => null),
    ]);
    baseTheme = themeOf(settings?.theme);
    iconNames = vocab.icons ?? [];
    iconPaths = pathsOf(vocab.iconPaths);
    motionTypes = vocab.motion ?? [];
    const list = cols.collections ?? [];
    collections = list.map((c) => c.name);
    const fields: Record<string, string[]> = {};
    for (const c of list) {
      fields[c.name] = (c.fields ?? []).map((f) => f.name);
    }
    collectionFields = fields;
  } catch {
    /* non-fatal */
  }
}

/** Save the draft; `publish` then snapshots it for the site (the `publish` action). */
async function savePage(publish = false): Promise<void> {
  if (!meta || saving) return;
  saving = true;
  const sent = blocks;
  try {
    await saveFrame();
    const layoutMoved = frame !== null && frame.pageLayoutId !== frame.saved.pageLayoutId;
    await api.patch(
      `${PAGES}/${meta.id}`,
      layoutMoved ? { blocks: sent, layout_id: frame!.pageLayoutId } : { blocks: sent },
    );
    savedBlocks = sent;
    if (layoutMoved) frame!.saved.pageLayoutId = frame!.pageLayoutId;
    if (publish) await api.post(`${EXT}/actions/publish`, { id: meta.id });
    toast.success(m['common.saved']?.() ?? 'Saved');
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['pageBuilder.failed']!());
  } finally {
    saving = false;
  }
}

function onKeydown(e: KeyboardEvent) {
  const mod = e.metaKey || e.ctrlKey;
  // Text typed on the canvas keeps the browser's own undo and deletion keys;
  // the page's undo and block deletion are for when no text has the caret.
  const typing = !!(e.target as HTMLElement | null)?.closest?.('[contenteditable]');
  if (typing && (e.key === 'Delete' || e.key === 'Backspace' || (mod && /^[zy]$/i.test(e.key)))) {
    return;
  }
  if (mod && e.key === 'z' && !e.shiftKey) {
    e.preventDefault();
    undo();
    return;
  }
  if (mod && (e.key === 'y' || (e.key === 'z' && e.shiftKey))) {
    e.preventDefault();
    redo();
    return;
  }
  if (mod && e.key === 's') {
    e.preventDefault();
    void save();
    return;
  }
  if (e.key === 'Escape') {
    selectedId = null;
    return;
  }
  if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId) {
    const active = document.activeElement;
    if (active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName)) return;
    e.preventDefault();
    commit(removeById(blocks, selectedId));
    selectedId = null;
  }
}

$effect(() => {
  void pageId;
  void loadPage();
});

onMount(() => {
  void loadExtras();
  window.addEventListener('keydown', onKeydown);
});
onDestroy(() => window.removeEventListener('keydown', onKeydown));
</script>

<div class="flex flex-col h-[calc(100vh-5rem)] min-h-[32rem]">
  <header class="flex items-center gap-2 px-3 py-2 border-b border-base-300 bg-base-100 shrink-0 flex-wrap">
    <a href={host.backHref} class="btn btn-ghost btn-sm gap-1" aria-label={m['pageBuilder.backToPages']!()}>
      <ArrowLeft size={14} />
      <span class="hidden sm:inline">{m['pageBuilder.backToPages']!()}</span>
    </a>
    <div class="min-w-0 flex-1">
      {#if meta}
        <div class="font-medium text-sm truncate">{meta.title}</div>
        <div class="text-xs opacity-75 font-mono truncate">/{meta.slug}</div>
      {:else}
        <div class="text-sm opacity-75">…</div>
      {/if}
    </div>

    <div class="join">
      <button type="button" class="btn btn-sm join-item {device === 'base' ? 'btn-active' : ''}" onclick={() => (device = 'base')} title={word(m, 'device', 'base')} aria-label={word(m, 'device', 'base')} aria-pressed={device === 'base'}>
        <Smartphone size={14} />
      </button>
      <button type="button" class="btn btn-sm join-item {device === 'tablet' ? 'btn-active' : ''}" onclick={() => (device = 'tablet')} title={word(m, 'device', 'tablet')} aria-label={word(m, 'device', 'tablet')} aria-pressed={device === 'tablet'}>
        <Tablet size={14} />
      </button>
      <button type="button" class="btn btn-sm join-item {device === 'desktop' ? 'btn-active' : ''}" onclick={() => (device = 'desktop')} title={word(m, 'device', 'desktop')} aria-label={word(m, 'device', 'desktop')} aria-pressed={device === 'desktop'}>
        <Monitor size={14} />
      </button>
    </div>

    <button type="button" class="btn btn-ghost btn-sm" disabled={!history.length} onclick={undo} aria-label={m['pageBuilder.undo']!()} title={m['pageBuilder.undo']!()}>
      <Undo2 size={14} />
    </button>
    <button type="button" class="btn btn-ghost btn-sm" disabled={!future.length} onclick={redo} aria-label={m['pageBuilder.redo']!()} title={m['pageBuilder.redo']!()}>
      <Redo2 size={14} />
    </button>

    <button type="button" class="btn btn-primary btn-sm gap-1" disabled={saving || !meta} onclick={() => void save()}>
      <Save size={14} />
      {saving ? '…' : (m['common.save']?.() ?? 'Save')}
    </button>
    {#if !editing}
      <button type="button" class="btn btn-success btn-sm" disabled={saving || !meta} onclick={() => void savePage(true)}>
        {m['common.publish']?.() ?? 'Publish'}
      </button>
    {/if}
  </header>

  {#if editing}
    <div class="flex items-center gap-3 px-3 py-2 border-b border-base-300 bg-info/10 text-sm shrink-0 flex-wrap" role="status" data-testid="editing-section">
      <span class="font-medium">{m['pageBuilder.editingSection']!({ name: editing.name })}</span>
      <span class="flex-1 text-xs text-base-content/65">{m['pageBuilder.sectionEverywhere']!()}</span>
      <button type="button" class="btn btn-xs" disabled={saving} onclick={closeSection}>{m['pageBuilder.backToPage']!()}</button>
    </div>
  {/if}
  {#if loading}
    <div class="flex-1 flex items-center justify-center">
      <span class="loading loading-spinner loading-lg opacity-40"></span>
    </div>
  {:else if !meta}
    <div class="flex-1 flex items-center justify-center text-sm opacity-75">{m['pageBuilder.pageNotFound']!()}</div>
  {:else}
    <div class="flex-1 flex min-h-0">
      <aside class="w-56 shrink-0 border-r border-base-300 overflow-y-auto bg-base-200/30">
        <BlockLibrary {onAdd} sections={frame && !editing ? sections : null} />
      </aside>
      <div class="flex-1 min-w-0 overflow-auto bg-base-200/20">
        <Canvas
          {blocks}
          {selectedId}
          {device}
          icons={iconPaths}
          onChange={commit}
          {sections}
          frame={editing ? null : canvasFrame}
          {theme}
          onFrame={openPanel}
          onSelect={(id) => {
            selectedId = id;
            if (id) panel = null;
          }}
        />
      </div>
      <aside class="w-72 shrink-0 border-l border-base-300 overflow-y-auto bg-base-100">
        {#if selectedBlock}
          {#if frame && !editing && (selectedBlock.type === SECTION_TYPE || canBeSection(blocks, selectedBlock))}
            {const block = $derived(selectedBlock)}
            {#key block.id}
              <SectionPanel
                {block}
                {sections}
                {saving}
                onSave={(name) => void saveAsSection(block, name)}
                onEdit={openSection}
                onDetach={(section) => detachSection(block, section)}
              />
            {/key}
          {/if}
          <PropertiesPanel
            block={selectedBlock}
            {theme}
            {onPatch}
            {collections}
            {collectionFields}
            {device}
            {iconNames}
            {motionTypes}
          />
        {:else if frame && !editing}
          <div class="flex border-b border-base-300" role="tablist" aria-label={m['pageBuilder.frameSite']!()}>
            {#each [['header', 'pageBuilder.frameHeader'], ['footer', 'pageBuilder.frameFooter'], ['layout', 'pageBuilder.layout']] as const as [part, key] (part)}
              <button
                type="button"
                role="tab"
                aria-selected={panel === part}
                class="flex-1 py-2 text-xs font-medium transition-colors {panel === part ? 'text-primary border-b-2 border-primary' : 'text-base-content/65 hover:text-base-content'}"
                onclick={() => openPanel(part)}
              >
                {m[key]!()}
              </button>
            {/each}
          </div>
          {#if panel}
            {#key panel}
              <FramePanel
                part={panel}
                header={frame.header}
                footer={frame.footer}
                layouts={frame.layouts}
                pageLayoutId={frame.pageLayoutId}
                layout={drawnLayout}
                {sections}
                onHeader={(h) => { if (frame) frame.header = h; }}
                onFooter={(f) => { if (frame) frame.footer = f; }}
                onPageLayout={(id) => { if (frame) frame.pageLayoutId = id; }}
                onLayout={setLayout}
                onAddLayout={() => void addLayout()}
              />
            {/key}
          {:else}
            <div class="p-4 text-sm opacity-75">{m['pageBuilder.frameHint']!()}</div>
          {/if}
        {:else}
          <div class="p-4 text-sm opacity-75">{m['pageBuilder.selectBlock']!()}</div>
        {/if}
      </aside>
    </div>
  {/if}
</div>
