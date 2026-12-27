#!/usr/bin/env bun
/**
 * Merge core + per-extension studio/messages into messages/{locale}.json for Paraglide.
 *
 * Three modes, by what extension source is on disk:
 *
 *  1. Dev — `zveltio-extensions` sibling present: authoritative full regen from
 *     messages/core + every sibling extension. A key removed from an extension
 *     disappears from the bundle (dev is the source of truth).
 *
 *  2. Install-time rebuild — no sibling but `EXTENSIONS_DIR` present (studio-builder
 *     runs `bun run build` on the server at enable). The shipped
 *     messages/{locale}.json is ALREADY the full release bundle. Rewriting it from
 *     core-only would silently drop every extension's keys, so the compiled
 *     Paraglide loses functions like `compliance.ro.etransport.subtitle` and the
 *     page crashes with "… is not a function". Instead we OVERLAY the installed
 *     extensions' messages on top of the committed bundle — the result is never
 *     smaller than what shipped.
 *
 *  3. No extension source at all — release runner: leave the committed bundle
 *     untouched and let Paraglide compile it as-is.
 *
 * NOT run by `predev` any more, and that is deliberate. Merely starting the dev
 * server used to rewrite all nine tracked `messages/*.json` — `git status` went
 * dirty for a reason unrelated to anything the developer had edited, so the
 * change read as build noise and got discarded. That is exactly how eight
 * locales stayed stale while `en.json` did not: someone had regenerated once,
 * the other eight diffs looked like noise, and nobody committed them.
 *
 * Regeneration is now an explicit step — `bun run i18n:merge`, or `i18n:compile`
 * to compile after it — and still automatic in `prebuild`, where producing the
 * bundle IS the job. A forgotten merge does not ship silently: `i18n-core` in CI
 * fails on any key a page calls that the bundle does not resolve.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import {
  findExtensions,
  LOCALES,
  sortKeys,
  type Locale,
  type Message,
} from './lib/extension-i18n.ts';

const STUDIO = join(import.meta.dir, '..');
const DEV_SIBLING = join(STUDIO, '../../../zveltio-extensions');
const INSTALLED_DIR = process.env.EXTENSIONS_DIR ?? '';
const CORE_DIR = join(STUDIO, 'messages/core');
const OUT_DIR = join(STUDIO, 'messages');

const hasDevSibling = existsSync(DEV_SIBLING);
const hasInstalledDir = Boolean(INSTALLED_DIR) && existsSync(INSTALLED_DIR);

// Dev sibling wins as the authoritative source; otherwise merge from the
// installed extensions directory.
const EXT_ROOT = hasDevSibling ? DEV_SIBLING : INSTALLED_DIR;

function readJson(path: string): Record<string, Message> {
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, Message>;
}

/** JSON as the formatter writes it: a plural message's one declaration on its own line. */
const asFormatted = (messages: Record<string, Message>): string =>
  `${JSON.stringify(messages, null, 2).replace(/\[\n\s+("[^"\n]*")\n\s+\]/g, '[$1]')}\n`;

function loadBundle(locale: Locale): Record<string, Message> {
  const merged: Record<string, Message> = {};
  const enFallback = locale === 'en' ? {} : readJson(join(CORE_DIR, 'en.json'));

  const layers: Record<string, Message>[] = [];

  // Install-time overlay: floor = the full committed bundle so we never shrink
  // below what shipped. No-op in dev (dev regen is authoritative).
  if (!hasDevSibling) {
    layers.push(readJson(join(OUT_DIR, `${locale}.json`)));
  }

  layers.push(readJson(join(CORE_DIR, `${locale}.json`)));
  for (const ext of findExtensions(EXT_ROOT)) {
    layers.push(readJson(join(EXT_ROOT, ext, 'studio', 'messages', `${locale}.json`)));
  }

  for (const layer of layers) {
    for (const [k, v] of Object.entries(layer)) {
      if (k === '$schema') continue;
      merged[k] = v;
    }
  }

  // Fill missing keys from English (fr/de bootstrap).
  if (locale !== 'en') {
    for (const [k, v] of Object.entries(enFallback)) {
      if (!(k in merged)) merged[k] = v;
    }
    for (const ext of findExtensions(EXT_ROOT)) {
      const enExt = readJson(join(EXT_ROOT, ext, 'studio', 'messages', 'en.json'));
      for (const [k, v] of Object.entries(enExt)) {
        if (!(k in merged)) merged[k] = v;
      }
    }
  }

  return sortKeys(merged);
}

// No extension source on disk → the committed messages/{locale}.json are already
// the full merged release bundle. Touching them would corrupt the Studio.
if (!hasDevSibling && !hasInstalledDir) {
  console.log('[i18n:merge] No extension source — keeping committed merged bundles untouched.');
  process.exit(0);
}

// An empty or half-cloned sibling is not "every extension left": regenerated
// from it, the bundles lost every extension key.
const holdsManifest = (dir: string, depth: number): boolean =>
  readdirSync(dir, { withFileTypes: true }).some(
    (e) =>
      (e.isFile() && e.name === 'manifest.json') ||
      (depth > 0 &&
        e.isDirectory() &&
        !e.name.startsWith('.') &&
        e.name !== 'node_modules' &&
        holdsManifest(join(dir, e.name), depth - 1)),
  );
if (hasDevSibling && !holdsManifest(DEV_SIBLING, 2)) {
  console.error(
    `[i18n:merge] FAIL — ${DEV_SIBLING} holds no extension manifest; bundles left untouched.`,
  );
  process.exit(1);
}

console.log(
  `[i18n:merge] source: ${hasDevSibling ? 'dev sibling (authoritative regen)' : `installed dir overlay (${INSTALLED_DIR})`}`,
);

mkdirSync(CORE_DIR, { recursive: true });
mkdirSync(OUT_DIR, { recursive: true });

// A key the regen drops but Studio's own source still names (a core SDUI
// `schema.ts`, `nav-model.ts`) lived only in the committed bundle: the
// extension that owned it left. Refuse, so it moves to messages/core instead of
// shipping as a raw key (#1531 left 26 such keys; `i18n-core` sees `m['…']` only).
const nextEn = loadBundle('en');
const dropped = Object.keys(readJson(join(OUT_DIR, 'en.json'))).filter((k) => !(k in nextEn));
if (dropped.length) {
  const source = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory()
        ? e.name === 'paraglide'
          ? []
          : source(join(dir, e.name))
        : /\.(ts|svelte)$/.test(e.name)
          ? [readFileSync(join(dir, e.name), 'utf8')]
          : [],
    );
  const text = source(join(STUDIO, 'src')).join('\n');
  const named = dropped.filter((k) => text.includes(`'${k}'`) || text.includes(`"${k}"`));
  if (named.length) {
    console.error(
      `[i18n:merge] ${named.length} key(s) Studio source names would leave the bundle; add them to messages/core:\n  ${named.join('\n  ')}`,
    );
    process.exit(1);
  }
}

const collisions: string[] = [];
for (const locale of LOCALES) {
  const merged = loadBundle(locale);
  writeFileSync(join(OUT_DIR, `${locale}.json`), asFormatted(merged));
  console.log(`[i18n:merge] ${locale}.json — ${Object.keys(merged).length} keys`);
}

// Collision check (same key, different values across layers — last wins; log duplicates at merge time)
for (const ext of findExtensions(EXT_ROOT)) {
  for (const locale of LOCALES) {
    const p = join(EXT_ROOT, ext, 'studio', 'messages', `${locale}.json`);
    if (!existsSync(p)) continue;
    const extKeys = Object.keys(readJson(p));
    const core = readJson(join(CORE_DIR, `${locale}.json`));
    for (const k of extKeys) {
      if (k in core && core[k] !== readJson(p)[k]) {
        collisions.push(`${locale}:${k} (core vs ${ext})`);
      }
    }
  }
}

if (collisions.length) {
  console.warn(
    `[i18n:merge] warning: ${collisions.length} core/extension key overlaps (extension wins in bundle)`,
  );
}

console.log('[i18n:merge] done');
