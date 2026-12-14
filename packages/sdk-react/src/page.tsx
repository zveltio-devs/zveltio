/**
 * One stored page block drawn in React (ADR 0077 decision 7, slice j): the
 * counterpart of `@zveltio/ui`'s `PageBlock`, so a React front end draws a
 * `content/pages` page the way the Svelte site and the editor canvas do.
 *
 * It reads the block as `@zveltio/sdk/page` defines it, maps it onto the same
 * markup and the same class names as `@zveltio/ui/blocks` (Tailwind and
 * daisyUI), so the site's theme styles both alike. A Tailwind build must scan
 * this package for them (`@source` on its `dist`). Only leaves: a container and a data block
 * hold other blocks, and how a level of blocks is laid out is the caller's.
 *
 * What it draws nothing for (a container, a data block, an unknown type, an
 * image without a source, a video that may not be framed, an icon with no
 * path, empty text, tabs or an accordion with no titled item, an icon box with
 * nothing in it, a counter with no number, a countdown with no valid moment)
 * goes to `placeholder`, or draws nothing.
 *
 * Escaping: React escapes every text it is given. Only the fields that hold
 * HTML (`richtext`/`text`, `html`/`embed`, `columns`, the `content` of a tab or
 * accordion item) pass through `sanitize` and are drawn as HTML; a title, a
 * caption or a label is always text.
 */
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { type Block, safeFrameSrc, safeHref } from '@zveltio/sdk/page';
import { isThemeColor } from '@zveltio/sdk/theme';

export interface PageBlockProps {
  block: Block;
  /** Cleans authored HTML before it is drawn; the renderer draws HTML as given. */
  sanitize: (html: string) => string;
  /** Icon name to SVG path (24×24, stroked). A name with no path is a placeholder. */
  icons?: Record<string, string>;
  /** Draw a video's player. A page that may not frame others passes false. */
  frames?: boolean;
  /** Drawn for a block this renderer draws nothing for. */
  placeholder?: (block: Block) => ReactNode;
}

type LinkVariant = 'primary' | 'secondary' | 'neutral' | 'default' | 'ghost' | 'link';

const VARIANTS: Record<LinkVariant, string> = {
  primary: 'btn btn-primary',
  secondary: 'btn btn-secondary',
  neutral: 'btn btn-neutral',
  default: 'btn',
  ghost: 'btn btn-ghost',
  link: 'btn btn-link',
};

const linkClass = (v: unknown): string =>
  typeof v === 'string' && Object.hasOwn(VARIANTS, v)
    ? VARIANTS[v as LinkVariant]
    : VARIANTS.primary;

// Whole class names: Tailwind generates only class names it finds complete.
const COLS = [
  '',
  'sm:grid-cols-1',
  'sm:grid-cols-2',
  'sm:grid-cols-3',
  'sm:grid-cols-4',
  'sm:grid-cols-5',
  'sm:grid-cols-6',
];
const colsClass = (n: unknown, fallback: number, max = 6): string =>
  COLS[Math.min(Math.max(Math.trunc(Number(n)) || fallback, 1), max)];

const cx = (...c: Array<string | false | undefined>): string => c.filter(Boolean).join(' ');

const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v));
const num = (v: unknown): number | undefined => {
  const n = Number(v);
  return v === '' || v == null || !Number.isFinite(n) ? undefined : n;
};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const color = (v: unknown): string | undefined => (isThemeColor(str(v)) ? str(v) : undefined);

// The stored variants predate the kit's names: `dark` and `light` were the
// builder's words for `neutral` and the plain button.
function variant(v: unknown): LinkVariant {
  if (v === 'dark') return 'neutral';
  if (v === 'light') return 'default';
  return v as LinkVariant;
}

function headingLevel(v: unknown): 1 | 2 | 3 | 4 {
  const n = Number(v);
  return n === 1 || n === 2 || n === 3 || n === 4 ? n : 2;
}

interface Action {
  label: string;
  href: string;
  variant?: LinkVariant;
}

function action(label: unknown, href: unknown, v?: unknown): Action | null {
  return str(label) ? { label: str(label), href: str(href), variant: variant(v) } : null;
}

function LinkButton({ label, href, variant: v = 'primary', extra }: Action & { extra?: string }) {
  return (
    <a href={safeHref(href)} className={cx(linkClass(v), extra)}>
      {label}
    </a>
  );
}

/** `html` must already be sanitized: it is drawn as given. */
function RichText({ html, raw = false }: { html: string; raw?: boolean }) {
  return (
    <div
      className={raw ? undefined : 'prose max-w-none'}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: authored HTML, cleaned by the caller's `sanitize` before it gets here
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

interface Panel {
  title: string;
  html: string;
}

/**
 * Tabs with the WAI-ARIA tab pattern: arrow keys, Home and End move between
 * tabs, only the selected tab is in the tab order, and only its panel renders.
 */
function TabbedText({ items, label }: { items: Panel[]; label: string }) {
  const [active, setActive] = useState(0);
  const base = useId();
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const current = active < items.length ? active : 0;

  function onKey(e: KeyboardEvent) {
    const last = items.length - 1;
    const to =
      e.key === 'ArrowRight'
        ? current === last
          ? 0
          : current + 1
        : e.key === 'ArrowLeft'
          ? current === 0
            ? last
            : current - 1
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? last
              : null;
    if (to === null) return;
    e.preventDefault();
    setActive(to);
    refs.current[to]?.focus();
  }

  return (
    <div>
      <div role="tablist" aria-label={label} className="tabs tabs-border" onKeyDown={onKey}>
        {items.map((t, i) => (
          <button
            // biome-ignore lint/suspicious/noArrayIndexKey: a stored block's own list, drawn whole each time
            key={i}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="tab"
            id={`${base}-tab-${i}`}
            aria-selected={i === current}
            aria-controls={`${base}-panel-${i}`}
            tabIndex={i === current ? 0 : -1}
            className="tab"
            onClick={() => setActive(i)}
          >
            {t.title}
          </button>
        ))}
      </div>
      <div
        role="tabpanel"
        id={`${base}-panel-${current}`}
        aria-labelledby={`${base}-tab-${current}`}
        className="pt-4"
      >
        <RichText html={items[current]?.html ?? ''} />
      </div>
    </div>
  );
}

/** Native `<details>`: opens with no script, and find-in-page reaches folded text. */
function Accordion({ items, openFirst }: { items: Panel[]; openFirst: boolean }) {
  return (
    <div className="flex flex-col gap-2">
      {items.map((item, i) => (
        <details
          // biome-ignore lint/suspicious/noArrayIndexKey: a stored block's own list, drawn whole each time
          key={i}
          className="collapse-arrow border-base-300 rounded-box collapse border"
          open={openFirst && i === 0}
        >
          <summary className="collapse-title font-semibold">{item.title}</summary>
          <div className="collapse-content">
            <RichText html={item.html} />
          </div>
        </details>
      ))}
    </div>
  );
}

/**
 * A figure that counts up when it scrolls into view. The server and a reader
 * whose script never runs see the final figure; the count runs only for a
 * counter that starts below the fold, and never under reduced motion.
 */
function Counter(p: {
  value: number;
  prefix: string;
  suffix: string;
  label: string;
  duration?: number;
}) {
  const { value, duration = 1500 } = p;
  const decimals = Math.min((String(value).split('.')[1] ?? '').length, 3);
  const [shown, setShown] = useState<number | null>(null);
  const el = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const node = el.current;
    if (!node || typeof IntersectionObserver === 'undefined') return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    let frame = 0;
    let first = true;
    const io = new IntersectionObserver((entries) => {
      const seen = entries.some((e) => e.isIntersecting);
      if (first) {
        first = false;
        if (seen) io.disconnect();
        else setShown(0);
        return;
      }
      if (!seen) return;
      io.disconnect();
      const start = performance.now();
      const ms = Math.max(0, duration);
      const step = (t: number) => {
        const k = ms === 0 ? 1 : Math.min((t - start) / ms, 1);
        setShown(k < 1 ? value * (1 - (1 - k) ** 3) : null);
        if (k < 1) frame = requestAnimationFrame(step);
      };
      frame = requestAnimationFrame(step);
    });
    io.observe(node);
    return () => {
      io.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [value, duration]);

  return (
    <div ref={el} className="text-center">
      <p className="text-4xl font-bold tabular-nums">
        {p.prefix}
        {(shown ?? value).toFixed(decimals)}
        {p.suffix}
      </p>
      {p.label && <p className="mt-1 text-sm opacity-60">{p.label}</p>}
    </div>
  );
}

const UNITS = [
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
  ['second', 1000],
] as const;

/** `n`'s unit name in the reader's language (`Intl`). */
function unitName(unit: string, n: number, lang: string | undefined): string {
  try {
    return new Intl.NumberFormat(lang, { style: 'unit', unit, unitDisplay: 'long' })
      .formatToParts(n)
      .filter((x) => x.type === 'unit')
      .map((x) => x.value)
      .join('');
  } catch {
    return unit;
  }
}

/**
 * Time left until a moment, by the reader's clock: the server draws dashes and
 * the browser fills them in once mounted, so a cached page never shows a stale
 * count. Past the moment it shows `expiredText`, or zeros when there is none.
 */
function Countdown({
  target,
  label,
  expiredText,
}: {
  target: number;
  label: string;
  expiredText: string;
}) {
  const [now, setNow] = useState<number | null>(null);
  const [lang, setLang] = useState<string | undefined>(undefined);

  useEffect(() => {
    setLang(document.documentElement.lang || undefined);
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const left = now === null ? null : Math.max(0, target - now);
  const cells = UNITS.map(([unit, ms], i) => {
    if (left === null) return { unit, value: '--', name: '' };
    const above = i === 0 ? Number.POSITIVE_INFINITY : UNITS[i - 1][1];
    const n = Math.floor((left % above) / ms);
    return { unit, value: String(n).padStart(i === 0 ? 1 : 2, '0'), name: unitName(unit, n, lang) };
  });

  return (
    <div className="text-center">
      {label && <p className="mb-3 font-semibold">{label}</p>}
      {left === 0 && expiredText ? (
        <p className="text-2xl font-bold">{expiredText}</p>
      ) : (
        <div className="inline-flex flex-wrap justify-center gap-3" role="timer" aria-live="off">
          {cells.map((c) => (
            <div key={c.unit} className="bg-base-200 rounded-box min-w-20 px-3 py-4">
              <p className="text-3xl font-bold tabular-nums">{c.value}</p>
              <p className="mt-1 min-h-4 text-xs opacity-60">{c.name}</p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function StrokeIcon({
  path,
  size,
  label,
  stroke,
  className,
  style,
}: {
  path: string;
  size: number;
  label?: string;
  stroke: string;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={stroke}
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      style={style}
      role={label ? 'img' : 'presentation'}
      aria-label={label || undefined}
      aria-hidden={label ? undefined : true}
    >
      <path d={path} />
    </svg>
  );
}

/** What `PageBlock` draws for `block`, or null when it draws nothing. */
function draw(
  block: Block,
  sanitize: (html: string) => string,
  icons: Record<string, string>,
  frames: boolean,
): ReactNode {
  const c = (block.content ?? {}) as Record<string, unknown>;
  const panels = (): Panel[] =>
    list(c.items)
      .map((i) => (i ?? {}) as { title?: unknown; content?: unknown })
      .filter((i) => str(i.title))
      .map((i) => ({ title: str(i.title), html: sanitize(str(i.content)) }));
  const path = (name: string) => (name && Object.hasOwn(icons, name) ? icons[name] : '');

  switch (block.type) {
    case 'hero': {
      const a = action(c.cta_text, c.cta_url);
      const imageUrl = str(c.image_url);
      return (
        <section
          className="bg-base-200 text-base-content rounded-box px-6 py-14 text-center"
          style={{ backgroundColor: color(c.bg_color), color: color(c.text_color) }}
        >
          {imageUrl && <img src={imageUrl} alt="" className="rounded-box mx-auto mb-6 max-w-sm" />}
          <h1 className="text-4xl font-bold tracking-tight sm:text-5xl">{str(c.title)}</h1>
          {str(c.subtitle) && <p className="mt-4 text-lg opacity-80">{str(c.subtitle)}</p>}
          {a && <LinkButton {...a} extra="mt-6" />}
        </section>
      );
    }
    case 'heading': {
      const level = headingLevel(c.level);
      const Tag = `h${level}` as const;
      const size = level === 1 ? 'text-4xl sm:text-5xl' : level === 2 ? 'text-3xl' : 'text-2xl';
      return <Tag className={cx('font-bold tracking-tight', size)}>{str(c.text ?? c.content)}</Tag>;
    }
    case 'richtext':
    case 'text': {
      // `text` is the textarea editor's name and keeps `html`; `richtext` keeps `content`.
      const html = str(c.html ?? c.content);
      return html ? <RichText html={sanitize(html)} /> : null;
    }
    case 'html':
    case 'embed': {
      // `html` is the legacy name and carries `code`; `embed` carries `html`.
      const html = str(c.code ?? c.html ?? c.content);
      return html ? <RichText html={sanitize(html)} raw /> : null;
    }
    case 'image': {
      const src = str(c.url ?? c.src);
      if (!src) return null;
      const width = str(c.width);
      // Only a plain length reaches the style attribute.
      const w = /^\d{1,4}(\.\d{1,4})?(px|rem|em|%)$/.test(width) ? width : undefined;
      const img = (
        <img
          src={src}
          alt={str(c.alt)}
          className="rounded-box h-auto max-w-full"
          style={{ width: w }}
        />
      );
      return (
        <figure>
          {str(c.link) ? <a href={safeHref(c.link)}>{img}</a> : img}
          {str(c.caption) && (
            <figcaption className="mt-1 text-sm opacity-60">{str(c.caption)}</figcaption>
          )}
        </figure>
      );
    }
    case 'button':
      return (
        <LinkButton
          label={str(c.label ?? c.text) || 'Button'}
          href={str(c.href ?? c.url)}
          variant={variant(c.variant)}
        />
      );
    case 'cta': {
      const a = action(c.button_text, c.button_url, c.variant);
      return (
        <section className="bg-base-200 rounded-box px-6 py-10 text-center">
          {str(c.heading) && <h2 className="text-2xl font-bold">{str(c.heading)}</h2>}
          {str(c.text) && <p className="mt-2 opacity-70">{str(c.text)}</p>}
          {a && <LinkButton {...a} extra="mt-5" />}
        </section>
      );
    }
    case 'columns':
      return (
        <div className={cx('grid gap-6', colsClass(c.count, 2, 4))}>
          {list(c.items).map((col, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a stored block's own list, drawn whole each time
            <RichText key={i} html={sanitize(str(col))} />
          ))}
        </div>
      );
    case 'stats':
      return (
        <div className={cx('grid grid-cols-2 gap-4', colsClass(num(c.columns) ?? 4, 4))}>
          {list(c.items).map((s, i) => {
            const item = (s ?? {}) as { value?: unknown; label?: unknown };
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: a stored block's own list, drawn whole each time
              <div key={i} className="border-base-300 rounded-box border px-4 py-5 text-center">
                <p className="text-3xl font-bold">{str(item.value)}</p>
                <p className="mt-1 text-sm opacity-60">{str(item.label)}</p>
              </div>
            );
          })}
        </div>
      );
    case 'video': {
      const src = frames ? safeFrameSrc(c.url) : null;
      if (!src) return null;
      const caption = str(c.caption);
      return (
        <figure>
          <div className="aspect-video">
            <iframe
              src={src}
              title={caption || 'video'}
              className="rounded-box h-full w-full"
              allowFullScreen
            />
          </div>
          {caption && <figcaption className="mt-1 text-sm opacity-60">{caption}</figcaption>}
        </figure>
      );
    }
    case 'gallery': {
      const images = list(c.images)
        .map((i) =>
          typeof i === 'string'
            ? { url: i, alt: '' }
            : { url: str((i as { url?: unknown })?.url), alt: str((i as { alt?: unknown })?.alt) },
        )
        .filter((i) => i.url);
      if (images.length === 0) return null;
      return (
        <div className={cx('grid grid-cols-2 gap-3', colsClass(num(c.columns) ?? 3, 3))}>
          {images.map((img, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a stored block's own list, drawn whole each time
            <img key={i} src={img.url} alt={img.alt} className="rounded-box h-auto w-full" />
          ))}
        </div>
      );
    }
    case 'icon': {
      const d = path(str(c.name) || 'star');
      if (!d) return null;
      const label = str(c.label);
      return (
        <span className="inline-flex items-center gap-2">
          <StrokeIcon
            path={d}
            size={num(c.size) ?? 32}
            label={label}
            stroke={str(c.color) || 'currentColor'}
          />
          {label && <span aria-hidden="true">{label}</span>}
        </span>
      );
    }
    case 'divider': {
      const t = num(c.thickness) ?? 0;
      return (
        <hr
          className="border-base-300"
          style={{ borderTopWidth: t > 0 ? `${t}px` : undefined, borderColor: color(c.color) }}
        />
      );
    }
    case 'spacer': {
      const h = Number(num(c.height) ?? 48);
      return <div aria-hidden="true" style={{ height: `${h > 0 ? h : 48}px` }} />;
    }
    case 'tabs': {
      const items = panels();
      return items.length > 0 ? <TabbedText items={items} label={str(c.label) || 'Tabs'} /> : null;
    }
    case 'accordion': {
      const items = panels();
      return items.length > 0 ? (
        <Accordion items={items} openFirst={c.open_first === true} />
      ) : null;
    }
    case 'icon_box': {
      const d = path(str(c.icon));
      const title = str(c.title);
      const text = str(c.text);
      if (!d && !title && !text) return null;
      const own = color(c.color);
      const link = str(c.href).trim() ? safeHref(c.href) : '';
      const left = c.align === 'left';
      return (
        <div
          className={cx(
            'flex flex-col gap-3',
            left ? 'items-start text-left' : 'items-center text-center',
          )}
        >
          {d && (
            <StrokeIcon
              path={d}
              size={num(c.size) ?? 40}
              stroke="currentColor"
              className={own ? undefined : 'text-primary'}
              style={own ? { color: own } : undefined}
            />
          )}
          {title && (
            <h3 className="text-lg font-semibold">
              {link ? (
                <a href={link} className="link link-hover">
                  {title}
                </a>
              ) : (
                title
              )}
            </h3>
          )}
          {text && <p className="opacity-70">{text}</p>}
        </div>
      );
    }
    case 'counter': {
      const value = num(c.value);
      if (value === undefined) return null;
      return (
        <Counter
          value={value}
          prefix={str(c.prefix)}
          suffix={str(c.suffix)}
          label={str(c.label)}
          duration={num(c.duration)}
        />
      );
    }
    case 'countdown': {
      const at = str(c.target) ? Date.parse(str(c.target)) : Number.NaN;
      if (!Number.isFinite(at)) return null;
      return <Countdown target={at} label={str(c.label)} expiredText={str(c.expired_text)} />;
    }
    default:
      return null;
  }
}

/**
 * Draw one stored page block. `sanitize` cleans every HTML field before it is
 * drawn (the SDK holds no sanitiser: pick DOMPurify in a browser, a server
 * library on a server). `placeholder` draws what this renders nothing for.
 */
export function PageBlock({
  block,
  sanitize,
  icons = {},
  frames = true,
  placeholder,
}: PageBlockProps) {
  const drawn = draw(block, sanitize, icons, frames);
  if (drawn !== null) return drawn;
  return placeholder ? placeholder(block) : null;
}
