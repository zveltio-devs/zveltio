/**
 * Themes as data (ADR 0007, ADR 0076): the types, the value checks, the
 * contrast rule and the palette generator that the engine, `@zveltio/ui` and
 * every editor share. Pure and dependency-free, so a front end in any framework
 * can import it without the rest of the SDK.
 *
 * A theme holds daisyUI 5 tokens. `colors` is the light palette; `dark.colors`
 * the dark one. `scheme` forces one of them; absent, the device decides
 * (`prefers-color-scheme`). Every value lands in a style attribute of a page
 * anyone can open, so each one is a colour, a length or a name from a fixed
 * list, never free text.
 */

export const THEME_COLORS = [
  'primary',
  'primary-content',
  'secondary',
  'secondary-content',
  'accent',
  'accent-content',
  'neutral',
  'neutral-content',
  'base-100',
  'base-200',
  'base-300',
  'base-content',
  'info',
  'info-content',
  'success',
  'success-content',
  'warning',
  'warning-content',
  'error',
  'error-content',
] as const;

export type ThemeColor = (typeof THEME_COLORS)[number];
export type ThemeColors = Partial<Record<ThemeColor, string>>;

/** The corners a theme rounds: small controls, buttons and fields, cards. */
export const THEME_RADII = ['selector', 'field', 'box'] as const;
export type ThemeRadius = (typeof THEME_RADII)[number];

export const THEME_FONTS = ['system', 'sans', 'serif', 'mono'] as const;
export const THEME_DENSITIES = ['compact', 'normal', 'comfortable'] as const;

export interface Theme {
  /** Forces one palette; absent, the device's preference picks it. */
  scheme?: 'light' | 'dark';
  /** The light palette. */
  colors?: ThemeColors;
  /** The dark palette (ADR 0076 decision 1). */
  dark?: { colors?: ThemeColors };
  radius?: Partial<Record<ThemeRadius, string>>;
  border?: string;
  font?: (typeof THEME_FONTS)[number];
  density?: (typeof THEME_DENSITIES)[number];
}

/**
 * A colour: `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa` or `oklch(L C H)` with
 * plain numbers. Nothing that could close its declaration.
 */
export const COLOR_PATTERN =
  /^(#[0-9a-f]{3,4}|#[0-9a-f]{6}|#[0-9a-f]{8}|oklch\(\d{1,3}(\.\d{1,4})?%? \d(\.\d{1,4})? \d{1,3}(\.\d{1,4})?\))$/i;
/** A length: `0`, or up to two integer digits of `rem` or `px`. */
export const LENGTH_PATTERN = /^(0|\d{1,2}(\.\d{1,4})?(rem|px))$/;

export const isThemeColor = (v: unknown): v is string =>
  typeof v === 'string' && COLOR_PATTERN.test(v);
export const isThemeLength = (v: unknown): v is string =>
  typeof v === 'string' && LENGTH_PATTERN.test(v);

/**
 * A theme held in a `json` field: the object, or `null` when there is none. A
 * string is parsed, for a host that reads the column raw. The values are not
 * checked here: whatever draws a theme drops the ones that are not valid.
 */
export function themeOf(value: unknown): Theme | null {
  let t = value;
  if (typeof t === 'string') {
    try {
      t = JSON.parse(t);
    } catch {
      return null;
    }
  }
  return t && typeof t === 'object' && !Array.isArray(t) && Object.keys(t).length > 0
    ? (t as Theme)
    : null;
}

// ── A stored colour or corner, as CSS ────────────────────────────────────────
//
// What an author picks for one block is stored as the NAME of a theme token
// (`primary`, `box`), or as a value of their own. The name keeps the page out
// of CSS and out of one theme: it is drawn as whatever the theme says today, in
// light and in dark. These two functions are where a name becomes CSS, for
// every renderer.

export const isThemeToken = (v: unknown): v is ThemeColor =>
  typeof v === 'string' && (THEME_COLORS as readonly string[]).includes(v);
export const isThemeRadius = (v: unknown): v is ThemeRadius =>
  typeof v === 'string' && (THEME_RADII as readonly string[]).includes(v);

/** A hex colour or a bare keyword (`red`, `transparent`, `currentColor`). */
const CSS_COLOR_TOKEN = /^(?:#[0-9a-f]{3,8}|[a-z]{3,20})$/i;
/**
 * The characters a colour function may hold. No `;` `:` `{` `}` (a new
 * declaration or rule), no quote, no `\` (an escape that spells `url`), no
 * `*` (a comment).
 */
const CSS_COLOR_FN_CHARS = /^[a-z0-9#%.,\s()/_-]+$/i;
/** The functions a colour may call: no `url()`, `image-set()`, `expression()`. */
const CSS_COLOR_FNS: ReadonlySet<string> = new Set([
  'rgb',
  'rgba',
  'hsl',
  'hsla',
  'hwb',
  'lab',
  'lch',
  'oklab',
  'oklch',
  'color',
  'color-mix',
  'light-dark',
  'var',
]);

/** One balanced colour function call over the whole value, calling only colour functions. */
function isColorFunction(value: string): boolean {
  if (!CSS_COLOR_FN_CHARS.test(value)) return false;
  if (!/^[a-z][a-z-]*\(/i.test(value) || !value.endsWith(')')) return false;
  let depth = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '(') {
      // Every `(` opens a named colour function: no bare group, no `url(`.
      const name = /([a-z][a-z-]*)$/i.exec(value.slice(0, i))?.[1]?.toLowerCase();
      if (!name || !CSS_COLOR_FNS.has(name)) return false;
      // `var()` names a custom property: `var(--brand)`, `var(--brand, red)`.
      if (name === 'var' && !/^\s*--[a-z0-9_-]+\s*[,)]/i.test(value.slice(i + 1))) return false;
      depth++;
    } else if (value[i] === ')') {
      depth--;
      if (depth < 0 || (depth === 0 && i !== value.length - 1)) return false;
    }
  }
  return depth === 0;
}

/**
 * A stored colour as CSS, or `undefined` when it is not one: a theme token by
 * name (`primary` gives `var(--color-primary)`), a hex colour, a CSS colour
 * keyword, or one colour function (`rgb()`, `oklch()`, `color-mix()`,
 * `var(--brand)`, nested). The value is free text an author typed and the
 * result lands in a style attribute of a page anyone can open, so nothing that
 * could end the declaration or load a file passes.
 */
export function cssColor(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.trim();
  if (isThemeToken(v)) return `var(--color-${v})`;
  if (v.length === 0 || v.length > 100) return undefined;
  return CSS_COLOR_TOKEN.test(v) || isColorFunction(v) ? v : undefined;
}

/**
 * A stored corner as CSS, or `undefined` when it is not one: a theme corner by
 * name (`box` gives `var(--radius-box)`) or a number of pixels, 0 to 1000.
 */
export function cssRadius(value: unknown): string | undefined {
  if (isThemeRadius(value)) return `var(--radius-${value})`;
  if (value === null || value === undefined || value === '') return undefined;
  const n = typeof value === 'number' || typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isFinite(n) ? `${Math.min(1000, Math.max(0, n))}px` : undefined;
}

// ── Colour math ──────────────────────────────────────────────────────────────
// sRGB channels are 0–1, gamma-encoded unless named `linear`.

type Rgb = [number, number, number];
interface Oklch {
  l: number;
  c: number;
  h: number;
}

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGamma = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

function oklchToLinear({ l, c, h }: Oklch): Rgb {
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
    -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
    -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
  ];
}

function linearToOklch([r, g, b]: Rgb): Oklch {
  const l_ = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m_ = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s_ = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_;
  const A = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_;
  const B = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_;
  const c = Math.hypot(A, B);
  const h = c < 1e-6 ? 0 : ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360;
  return { l: L, c, h };
}

const EPS = 1e-6;
const inGamut = (rgb: Rgb) => rgb.every((v) => v >= -EPS && v <= 1 + EPS);
const clip = (v: number) => Math.min(1, Math.max(0, v));

/**
 * An OKLCH colour shown on an sRGB screen: lightness and hue kept, chroma
 * lowered until it fits (CSS Color 4 gamut mapping, without its ΔE shortcut).
 */
function oklchToRgb(colour: Oklch): Rgb {
  const l = clip(colour.l);
  if (l >= 1) return [1, 1, 1];
  if (l <= 0) return [0, 0, 0];
  let c = Math.max(0, colour.c);
  if (!inGamut(oklchToLinear({ l, c, h: colour.h }))) {
    let lo = 0;
    let hi = c;
    for (let i = 0; i < 24; i++) {
      const mid = (lo + hi) / 2;
      if (inGamut(oklchToLinear({ l, c: mid, h: colour.h }))) lo = mid;
      else hi = mid;
    }
    c = lo;
  }
  return oklchToLinear({ l, c, h: colour.h }).map((v) => clip(toGamma(clip(v)))) as Rgb;
}

/** A colour's sRGB channels and alpha, or null when it is not a theme colour. */
function parseColor(value: string): { rgb: Rgb; alpha: number } | null {
  if (!isThemeColor(value)) return null;
  const v = value.toLowerCase();
  if (v.startsWith('#')) {
    const hex = v.length <= 5 ? [...v.slice(1)].map((d) => d + d).join('') : v.slice(1);
    const n = (i: number) => Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return { rgb: [n(0), n(2), n(4)], alpha: hex.length === 8 ? n(6) : 1 };
  }
  const [l, c, h] = v.slice(6, -1).split(' ');
  const lightness = l!.endsWith('%') ? Number(l!.slice(0, -1)) / 100 : Number(l);
  return { rgb: oklchToRgb({ l: lightness, c: Number(c), h: Number(h) % 360 }), alpha: 1 };
}

function luminance([r, g, b]: Rgb): number {
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/**
 * WCAG 2 contrast ratio (1–21) of text in `foreground` on `background`, or null
 * when either is not a theme colour. A translucent foreground is laid over the
 * background first; the background's own alpha is ignored (it sits on a page
 * this module cannot see).
 */
export function contrastRatio(foreground: string, background: string): number | null {
  const fg = parseColor(foreground);
  const bg = parseColor(background);
  if (!fg || !bg) return null;
  const text = fg.rgb.map((c, i) => c * fg.alpha + bg.rgb[i]! * (1 - fg.alpha)) as Rgb;
  const a = luminance(text);
  const b = luminance(bg.rgb);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

// ── The contrast rule (ADR 0076 decision 2) ─────────────────────────────────

/** WCAG AA for body text. */
export const MIN_CONTRAST = 4.5;

/** Text pairs that must read: `X-content` on `X`. Below AA, a write is refused. */
export const REQUIRED_PAIRS: ReadonlyArray<readonly [ThemeColor, ThemeColor]> = [
  ['primary-content', 'primary'],
  ['secondary-content', 'secondary'],
  ['accent-content', 'accent'],
  ['neutral-content', 'neutral'],
  ['base-content', 'base-100'],
  ['info-content', 'info'],
  ['success-content', 'success'],
  ['warning-content', 'warning'],
  ['error-content', 'error'],
];

/** Text pairs that should read. Below AA, a write is answered with a warning. */
export const ADVISED_PAIRS: ReadonlyArray<readonly [ThemeColor, ThemeColor]> = [
  ['base-content', 'base-200'],
  ['base-content', 'base-300'],
];

export interface ThemeContrastIssue {
  /** JSON Pointer to the text colour to change, e.g. `/dark/colors/primary-content`. */
  path: string;
  foreground: ThemeColor;
  background: ThemeColor;
  /** The pair's ratio, two decimals. */
  ratio: number;
  min: number;
}

export interface ThemeCheck {
  /** Required pairs below AA: refuse the theme. */
  errors: ThemeContrastIssue[];
  /** Advised pairs below AA: accept, and say so. */
  warnings: ThemeContrastIssue[];
}

function checkPalette(
  colors: ThemeColors | undefined,
  base: string,
  pairs: ReadonlyArray<readonly [ThemeColor, ThemeColor]>,
): ThemeContrastIssue[] {
  const issues: ThemeContrastIssue[] = [];
  if (!colors || typeof colors !== 'object') return issues;
  for (const [foreground, background] of pairs) {
    const fg = colors[foreground];
    const bg = colors[background];
    // A pair with a side unset draws daisyUI's default there, which this
    // module does not hold: only pairs the theme sets whole are judged.
    if (typeof fg !== 'string' || typeof bg !== 'string') continue;
    const ratio = contrastRatio(fg, bg);
    if (ratio !== null && ratio < MIN_CONTRAST) {
      issues.push({
        path: `${base}/${foreground}`,
        foreground,
        background,
        ratio: Math.floor(ratio * 100) / 100,
        min: MIN_CONTRAST,
      });
    }
  }
  return issues;
}

/**
 * Whether every text pair of both palettes reads. Values that are not colours
 * are left to the value checks (`isThemeColor`): only parsed pairs are judged.
 */
export function checkTheme(theme: Theme | null | undefined): ThemeCheck {
  if (!theme || typeof theme !== 'object') return { errors: [], warnings: [] };
  const dark = theme.dark && typeof theme.dark === 'object' ? theme.dark.colors : undefined;
  return {
    errors: [
      ...checkPalette(theme.colors, '/colors', REQUIRED_PAIRS),
      ...checkPalette(dark, '/dark/colors', REQUIRED_PAIRS),
    ],
    warnings: [
      ...checkPalette(theme.colors, '/colors', ADVISED_PAIRS),
      ...checkPalette(dark, '/dark/colors', ADVISED_PAIRS),
    ],
  };
}

// ── A palette from one colour (ADR 0076 decision 3) ──────────────────────────

const round = (n: number, digits: number) => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

/** An OKLCH colour as the theme writes it (matches `COLOR_PATTERN`). */
function formatOklch({ l, c, h }: Oklch): string {
  const hue = round(((h % 360) + 360) % 360, 2) % 360;
  return `oklch(${round(clip(l) * 100, 2)}% ${round(Math.max(0, Math.min(c, 0.4)), 4)} ${hue})`;
}

const ratioOf = (fg: Oklch, bg: Oklch) => contrastRatio(formatOklch(fg), formatOklch(bg)) ?? 1;

/**
 * A surface and the text on it that reads at AA. The text is a near-white or a
 * near-dark of the surface's hue, whichever reads better; when neither reaches
 * AA, the surface's lightness moves away from the text only as far as needed.
 */
function pair(surface: Oklch): [string, string] {
  const light: Oklch = { l: 0.985, c: Math.min(surface.c, 0.015), h: surface.h };
  const dark: Oklch = { l: 0.2, c: Math.min(surface.c, 0.03), h: surface.h };
  const text = ratioOf(light, surface) >= ratioOf(dark, surface) ? light : dark;
  let bg = surface;
  if (ratioOf(text, bg) < MIN_CONTRAST) {
    // Away from the text: darker under light text, lighter under dark text.
    let near = surface.l;
    let far = text === light ? 0 : 1;
    for (let i = 0; i < 30; i++) {
      const mid = (near + far) / 2;
      if (ratioOf(text, { ...surface, l: mid }) >= MIN_CONTRAST) far = mid;
      else near = mid;
    }
    bg = { ...surface, l: far };
  }
  return [formatOklch(bg), formatOklch(text)];
}

/** Hues of the status colours: fixed, so an error reads as an error whatever the brand. */
const STATUS = { info: 235, success: 150, warning: 80, error: 25 } as const;

function palette(seed: Oklch, mode: 'light' | 'dark'): Record<ThemeColor, string> {
  const out = {} as Record<ThemeColor, string>;
  const set = (key: 'primary' | 'secondary' | 'accent' | 'neutral', c: Oklch) => {
    const [bg, fg] = pair(c);
    out[key] = bg;
    out[`${key}-content`] = fg;
  };
  // On a dark page a deep brand colour would sink into the background.
  const accentL = mode === 'dark' ? Math.max(seed.l, 0.65) : seed.l;
  set('primary', { ...seed, l: accentL });
  set('secondary', { ...seed, l: accentL, h: (seed.h + 60) % 360 });
  set('accent', { ...seed, l: accentL, h: (seed.h + 180) % 360 });
  set('neutral', { l: mode === 'dark' ? 0.18 : 0.3, c: 0.02, h: seed.h });

  const tint = Math.min(seed.c, mode === 'dark' ? 0.012 : 0.006);
  const levels = mode === 'dark' ? [0.25, 0.22, 0.19] : [0.99, 0.965, 0.925];
  out['base-100'] = formatOklch({ l: levels[0]!, c: tint, h: seed.h });
  out['base-200'] = formatOklch({ l: levels[1]!, c: tint, h: seed.h });
  out['base-300'] = formatOklch({ l: levels[2]!, c: tint, h: seed.h });
  out['base-content'] = formatOklch({
    l: mode === 'dark' ? 0.93 : 0.25,
    c: Math.min(seed.c, 0.02),
    h: seed.h,
  });

  for (const [key, h] of Object.entries(STATUS) as [keyof typeof STATUS, number][]) {
    const l = mode === 'dark' ? 0.72 : key === 'warning' ? 0.8 : 0.65;
    const [bg, fg] = pair({ l, c: 0.15, h });
    out[key] = bg;
    out[`${key}-content`] = fg;
  }
  return out;
}

/**
 * The light and dark palettes one colour makes: it is the primary, its hue
 * tints the rest, and every required text pair reads at AA (`checkTheme`
 * finds no error in either). Null when `colour` is not a theme colour.
 */
export function paletteFromColor(
  colour: string,
): { light: Record<ThemeColor, string>; dark: Record<ThemeColor, string> } | null {
  const parsed = parseColor(colour);
  if (!parsed) return null;
  const seed = linearToOklch(parsed.rgb.map(toLinear) as Rgb);
  return { light: palette(seed, 'light'), dark: palette(seed, 'dark') };
}

// ── Ready-made themes ────────────────────────────────────────────────────────

/** Ready-made themes as data: a name, its seed colour, and the theme it makes. */
export interface ReadyTheme {
  id: string;
  seed: string;
  theme: Theme;
}

const SEEDS: ReadonlyArray<readonly [string, string, Omit<Theme, 'colors' | 'dark'>]> = [
  ['ocean', '#0369a1', {}],
  ['forest', '#15803d', {}],
  ['sunset', '#c2410c', { radius: { selector: '1rem', field: '0.5rem', box: '1rem' } }],
  ['grape', '#7e22ce', {}],
  ['rose', '#be123c', { radius: { selector: '1rem', field: '0.5rem', box: '1rem' } }],
  ['slate', '#475569', { radius: { selector: '0.25rem', field: '0.25rem', box: '0.25rem' } }],
  ['amber', '#b45309', { font: 'serif' }],
  ['teal', '#0f766e', { density: 'compact' }],
];

let ready: ReadonlyArray<ReadyTheme> | null = null;

/** The ready-made themes, light and dark each. Computed once, on first call. */
export function readyThemes(): ReadonlyArray<ReadyTheme> {
  ready ??= Object.freeze(
    SEEDS.map(([id, seed, rest]) => {
      const p = paletteFromColor(seed)!;
      return Object.freeze({
        id,
        seed,
        theme: { ...rest, colors: p.light, dark: { colors: p.dark } },
      });
    }),
  );
  return ready;
}
