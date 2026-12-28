/**
 * The words of the Console and of the App: one catalogue per language, only the
 * person's own one loaded. A message is a text with `{name}` where a value
 * goes, or a text per plural form of one of its values:
 *
 *   "common.save": "Save"
 *   "erd.collectionCount": { "declarations": ["local n = count: plural"],
 *     "match": { "n=one": "{count} collection", "n=*": "{count} collections" } }
 */

type Plural = { declarations: string[]; match: Record<string, string> };
type Message = string | Plural | Plural[];
type Catalogue = Readonly<Record<string, Message>>;

export type Inputs = Readonly<Record<string, unknown>>;
type Say = (inputs?: Inputs) => string;
/** A known key is there; another one, met at run time, may not be. */
export type Messages<Key extends string> = { readonly [K in Key]: Say } & {
  readonly [key: string]: Say | undefined;
};

/**
 * `message` in `locale`, its `{name}` filled in. One that has no value stays as
 * written, and so does `{{name}}`, which a page or a template fills in itself.
 */
export function say(message: Message, inputs: Inputs, locale: string): string {
  const one = Array.isArray(message) ? (message[0] as Plural) : message;
  let text: string;
  if (typeof one === 'string') text = one;
  else {
    const [, name, input] = /^local (\w+) = (\w+): plural$/.exec(one.declarations[0] ?? '') ?? [];
    const form = new Intl.PluralRules(locale).select(Number(inputs[input as string]));
    text = one.match[`${name}=${form}`] ?? one.match[`${name}=*`] ?? '';
  }
  return text.replace(/(?<!\{)\{(\w+)\}/g, (whole, name) =>
    Object.hasOwn(inputs, name) ? String(inputs[name]) : whole,
  );
}

const STORAGE_KEY = 'zveltio-locale';

/** The language kept in this browser, else the browser's own, else the base one. */
function firstLocale(locales: readonly string[], base: string): string {
  if (typeof window === 'undefined') return base;
  let kept: string | null = null;
  try {
    kept = window.localStorage.getItem(STORAGE_KEY);
  } catch {
    // Storage is blocked (private mode, an embedded page).
  }
  if (kept && locales.includes(kept)) return kept;
  // A full tag, `ro-RO`; the catalogues go by its first part.
  const own = window.navigator.language?.split('-')[0];
  return own && locales.includes(own) ? own : base;
}

/** The `ro` of `../../messages/ro.json`. */
const localeOf = (path: string) => path.replace(/^.*\/|\.json$/g, '');

/**
 * `files` is `import.meta.glob('…/messages/*.json', { import: 'default' })`.
 * Await `i18n.ready` before the first screen is drawn (`init` in the hooks).
 */
export function createI18n<Key extends string>(
  files: Record<string, () => Promise<unknown>>,
  base = 'en',
) {
  const loaders = new Map(Object.entries(files).map(([path, load]) => [localeOf(path), load]));
  const locales: readonly string[] = [
    base,
    ...[...loaders.keys()].filter((l) => l !== base).sort(),
  ];

  const first = firstLocale(locales, base);
  let locale = $state(first);
  let texts = $state.raw<Catalogue>({});
  let asked = first;

  const mark = () => {
    // Screen readers and the browser's offer to translate go by it.
    if (typeof document !== 'undefined') document.documentElement.lang = locale;
  };

  async function use(next: string): Promise<void> {
    asked = next;
    const loaded = (await (loaders.get(next) as () => Promise<unknown>)()) as Catalogue;
    // Another choice was made meanwhile: the last one stands.
    if (asked !== next) return;
    texts = loaded;
    locale = next;
    mark();
  }

  mark();
  // Asked for as soon as the module runs, not when the first screen needs it.
  const ready = use(first).catch((err) => {
    if (first === base) throw err;
    return use(base);
  });
  // Whoever awaits it hears of the failure; it is not an unhandled one before that.
  ready.catch(() => undefined);

  const i18n = {
    /** The words are here. */
    ready,
    /** The language shown, `en` or `ro`. Reactive. */
    get locale(): string {
      return locale;
    },
    /** The languages there are, the base one first. */
    locales,
    /** Show another language and keep the choice in this browser. */
    async setLocale(next: string): Promise<void> {
      if (!loaders.has(next)) return;
      await use(next);
      if (locale !== next) return;
      try {
        window.localStorage.setItem(STORAGE_KEY, next);
      } catch {
        // Storage is blocked: the choice holds until the page is closed.
      }
    },
  };

  const said = new Map<string, Say>();
  /** `m['common.save']()`; a key that is no message is `undefined`. Follows the language. */
  const m = new Proxy({} as Messages<Key>, {
    get(_, key) {
      if (typeof key !== 'string' || !Object.hasOwn(texts, key)) return undefined;
      let fn = said.get(key);
      if (!fn) {
        fn = (inputs = {}) => say(texts[key] as Message, inputs, locale);
        said.set(key, fn);
      }
      return fn;
    },
    has: (_, key) => Object.hasOwn(texts, key),
  });

  return { i18n, m };
}
