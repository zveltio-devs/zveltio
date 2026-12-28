/**
 * i18n helper (S5-10). Wraps Paraglide JS's runtime with a Svelte 5
 * reactive `locale` so components re-render when the user switches
 * language. Defaults to the value persisted in localStorage, falling
 * back to the browser's `navigator.language`, then to the project's
 * `baseLocale` (en).
 *
 * Usage in a component:
 *
 *   <script lang="ts">
 *     import { m, i18n } from '#lib/i18n.svelte.js';
 *   </script>
 *
 *   <h1>{m['account.profile']()}</h1>
 *   <button onclick={() => i18n.setLocale('ro')}>Română</button>
 *
 * Adding a new string:
 *   1. Edit messages/core/{locale}.json and/or extension studio/messages/{locale}.json.
 *   2. Run `bun run i18n:compile` (merge + compile).
 *      Locales: en, ro, fr, de, es, it, nl, pl, hu.
 *   See packages/studio/messages/README.md.
 *
 * `paraglide-js` is invoked via the package.json script — wire into CI
 * once we want to fail builds when messages are missing translations.
 */

// The generated runtime exposes `m` (typed message accessors), `getLocale`,
// `setLocale`, and `locales`. Paraglide emits JS without .d.ts in compile
// output, so we relax to `any` and trust runtime correctness — the compile
// step (`bun run i18n:compile`) catches every breakage at message-key
// level when a message is missing from one of the locales.
// @ts-ignore — runtime is JS-only output from paraglide-js compile
import * as paraglide from './paraglide/runtime.js';
// @ts-ignore — runtime is JS-only output from paraglide-js compile
import * as messages from './paraglide/messages.js';

const STORAGE_KEY = 'zveltio-locale';

/** Languages a person has read through. The rest are offered as not checked yet. */
export const CHECKED_LOCALES: readonly string[] = ['en', 'ro'];

function detectInitialLocale(): string {
  if (typeof window === 'undefined') return paraglide.baseLocale;
  // Persisted user choice wins.
  const stored = (() => {
    try {
      return localStorage.getItem(STORAGE_KEY);
    } catch {
      return null;
    }
  })();
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  if (stored && paraglide.locales.includes(stored as any)) return stored;
  // Browser-Detected fallback.
  const nav = (navigator?.language ?? '').split('-')[0];
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  if (nav && paraglide.locales.includes(nav as any)) return nav;
  return paraglide.baseLocale;
}

let _locale = $state<string>(detectInitialLocale());

// Push the initial locale into the Paraglide runtime so `m.*()` calls
// resolve correctly from the very first render.
if (typeof window !== 'undefined') {
  try {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    paraglide.setLocale(_locale as any, { reload: false });
  } catch {
    /* paraglide >=2.0 doesn't take a reload option; fall through */
  }
  // Screen readers and the browser's offer to translate go by it.
  document.documentElement.lang = _locale;
}

export const i18n = {
  /** Current locale id, e.g. 'en' or 'ro'. Reactive. */
  get locale() {
    return _locale;
  },
  /** List of locales the project ships translations for. */
  get availableLocales(): readonly string[] {
    return paraglide.locales as unknown as readonly string[];
  },
  /** Persist + apply a new locale. */
  setLocale(next: string): void {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    if (!paraglide.locales.includes(next as any)) {
      console.warn(`[i18n] unknown locale "${next}"; available: ${paraglide.locales.join(', ')}`);
      return;
    }
    _locale = next;
    document.documentElement.lang = next;
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* */
    }
    try {
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      paraglide.setLocale(next as any, { reload: false });
    } catch {
      /* paraglide >= 2 — newer API */ try {
        // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
        paraglide.setLocale(next as any);
      } catch {
        /* */
      }
    }
  },
};

/**
 * Typed message accessors. Each property is a function that returns the
 * translated string for the current locale.
 *
 *   m['common.save']()           // "Save" / "Salvează"
 *   m['passkey.empty']({ action: 'Add passkey' })
 */
export const m = messages;

/** The installed extensions' own messages, as the engine sent them, by key. */
let installed = $state.raw<Readonly<Record<string, string>>>({});

export function setExtensionTexts(texts: Readonly<Record<string, string>>): void {
  installed = texts;
}

/**
 * A label an extension wrote, in a view or in its manifest: the message of
 * that key when there is one, the text itself otherwise. Follows the locale.
 * The installed extension's words come first: the bundle holds those of the
 * extensions as they were when this Studio was built.
 */
export function labelText(s?: string): string {
  void _locale;
  if (!s) return '';
  if (Object.hasOwn(installed, s)) return installed[s] as string;
  // Own keys only: `toString` or `constructor` is literal text, not the bundle's.
  const fn = Object.hasOwn(m, s) ? (m as Record<string, unknown>)[s] : undefined;
  return typeof fn === 'function' ? (fn as () => string)() : s;
}
