<script lang="ts">
/**
 * One stored page block drawn with the kit's blocks (`@zveltio/ui/blocks`,
 * ADR 0077 decision 3): the page editor's canvas and a public renderer mount
 * this same component, so what an author sees is what a visitor gets.
 *
 * It reads the block as `content/pages` stores it (`@zveltio/sdk/page`),
 * legacy names included (`heading`, `text`, `html`, `columns`, and `src` /
 * `code` / `url` beside the builder's own fields), and maps it onto the kit
 * components' props. Only leaves: a container and a data block hold other
 * blocks, and how a level of blocks is laid out (the editor's drop zones, the
 * renderer's grid and motion) is the caller's.
 *
 * Whatever the kit draws nothing for (a container, a data block, an unknown
 * type, an image without a source, a video that may not be framed, an icon
 * with no path, empty text, tabs or an accordion with no titled item, an icon
 * box with nothing in it, a counter with no number, a countdown with no valid
 * moment) goes to `placeholder`, so an editor can show the author a box
 * where a visitor sees nothing.
 */
import type { Snippet } from 'svelte';
import type { Block } from '@zveltio/sdk/page';
import Accordion from './Accordion.svelte';
import CallToAction from './CallToAction.svelte';
import Countdown from './Countdown.svelte';
import Counter from './Counter.svelte';
import Divider from './Divider.svelte';
import Figure from './Figure.svelte';
import Gallery from './Gallery.svelte';
import Heading from './Heading.svelte';
import Hero from './Hero.svelte';
import Icon from './Icon.svelte';
import IconBox from './IconBox.svelte';
import LinkButton from './LinkButton.svelte';
import RichText from './RichText.svelte';
import Spacer from './Spacer.svelte';
import Stats from './Stats.svelte';
import TabbedText from './TabbedText.svelte';
import Video from './Video.svelte';
import { colsClass } from './grid.js';
import { type LinkVariant, safeFrameSrc } from './href.js';

let {
  block,
  sanitize,
  icons = {},
  frames = true,
  placeholder,
}: {
  block: Block;
  /** Cleans authored HTML before it is drawn; the kit draws HTML as given. */
  sanitize: (html: string) => string;
  /** Icon name to SVG path (24×24, stroked). A name with no path is a placeholder. */
  icons?: Record<string, string>;
  /** Draw a video's player. An editor whose page may not frame others passes false. */
  frames?: boolean;
  placeholder?: Snippet<[Block]>;
} = $props();

const c = $derived((block.content ?? {}) as Record<string, unknown>);

const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v));
const num = (v: unknown): number | undefined => {
  const n = Number(v);
  return v === '' || v == null || !Number.isFinite(n) ? undefined : n;
};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

// The stored variants predate the kit's names: `dark` and `light` were the
// builder's words for `neutral` and the plain button.
function variant(v: unknown): LinkVariant {
  if (v === 'dark') return 'neutral';
  if (v === 'light') return 'default';
  return v as LinkVariant;
}

function action(label: unknown, href: unknown, v?: unknown) {
  return str(label) ? { label: str(label), href: str(href), variant: variant(v) } : null;
}

function headingLevel(v: unknown): 1 | 2 | 3 | 4 {
  const n = Number(v);
  return n === 1 || n === 2 || n === 3 || n === 4 ? n : 2;
}

const richHtml = $derived(str(c.html ?? c.content));
const rawHtml = $derived(str(c.code ?? c.html ?? c.content));
const imageSrc = $derived(str(c.url ?? c.src));
const iconName = $derived(str(c.name) || 'star');
const iconPath = $derived(Object.hasOwn(icons, iconName) ? icons[iconName] : '');
/** Titled panels of `tabs` and `accordion`: `{ title, content }`, content HTML. */
const panelItems = $derived(
  list(c.items)
    .map((i) => (i ?? {}) as { title?: unknown; content?: unknown })
    .filter((i) => str(i.title)),
);
// Indexed back into `panelItems` so the extension's gate, which reads the
// argument of every sanitize call here, traces this sink to `c.items`.
const panels = $derived(
  panelItems.map((i, n) => ({ title: str(i.title), html: sanitize(str(panelItems[n].content)) })),
);
const boxIcon = $derived(str(c.icon));
const boxPath = $derived(boxIcon && Object.hasOwn(icons, boxIcon) ? icons[boxIcon] : '');
const counterValue = $derived(num(c.value));
/** A countdown's moment: an ISO date-time; anything `Date` cannot read is none. */
const countdownAt = $derived(str(c.target) ? Date.parse(str(c.target)) : Number.NaN);
const images = $derived(
  list(c.images)
    .map((i) =>
      typeof i === 'string'
        ? { url: i }
        : { url: str((i as { url?: unknown })?.url), alt: str((i as { alt?: unknown })?.alt) },
    )
    .filter((i) => i.url),
);
</script>

{#if block.type === 'hero'}
  <Hero
    title={str(c.title)}
    subtitle={str(c.subtitle)}
    imageUrl={str(c.image_url)}
    action={action(c.cta_text, c.cta_url)}
    background={str(c.bg_color)}
    color={str(c.text_color)}
  />
{:else if block.type === 'heading'}
  <Heading text={str(c.text ?? c.content)} level={headingLevel(c.level)} />
{:else if (block.type === 'richtext' || block.type === 'text') && richHtml}
  <!-- `text` is the textarea editor's name and keeps `html`; `richtext` keeps `content`. -->
  <RichText html={sanitize(richHtml)} />
{:else if (block.type === 'html' || block.type === 'embed') && rawHtml}
  <!-- `html` is the legacy name and carries `code`; `embed` carries `html`. -->
  <RichText html={sanitize(rawHtml)} raw />
{:else if block.type === 'image' && imageSrc}
  <Figure src={imageSrc} alt={str(c.alt)} href={str(c.link)} width={str(c.width)} caption={str(c.caption)} />
{:else if block.type === 'button'}
  <LinkButton label={str(c.label ?? c.text) || 'Button'} href={str(c.href ?? c.url)} variant={variant(c.variant)} />
{:else if block.type === 'cta'}
  <CallToAction
    heading={str(c.heading)}
    text={str(c.text)}
    action={action(c.button_text, c.button_url, c.variant)}
  />
{:else if block.type === 'columns'}
  <div class={['grid gap-6', colsClass(c.count, 2, 4)]}>
    {#each list(c.items) as col, i (i)}
      <RichText html={sanitize(str(col))} />
    {/each}
  </div>
{:else if block.type === 'stats'}
  <Stats
    items={list(c.items).map((s) => ({
      value: str((s as { value?: unknown })?.value),
      label: str((s as { label?: unknown })?.label),
    }))}
    columns={num(c.columns)}
  />
{:else if block.type === 'video' && frames && safeFrameSrc(c.url)}
  <Video url={str(c.url)} title={str(c.caption) || 'video'} caption={str(c.caption)} />
{:else if block.type === 'gallery' && images.length > 0}
  <Gallery {images} columns={num(c.columns)} />
{:else if block.type === 'icon' && iconPath}
  <Icon path={iconPath} size={num(c.size)} color={str(c.color)} label={str(c.label)} />
{:else if block.type === 'divider'}
  <Divider thickness={num(c.thickness)} color={str(c.color)} />
{:else if block.type === 'spacer'}
  <Spacer height={num(c.height)} />
{:else if block.type === 'tabs' && panels.length > 0}
  <TabbedText items={panels} label={str(c.label) || undefined} />
{:else if block.type === 'accordion' && panels.length > 0}
  <Accordion items={panels} openFirst={c.open_first === true} />
{:else if block.type === 'icon_box' && (boxPath || str(c.title) || str(c.text))}
  <IconBox
    path={boxPath}
    title={str(c.title)}
    text={str(c.text)}
    href={str(c.href)}
    color={str(c.color)}
    size={num(c.size)}
    align={c.align === 'left' ? 'left' : 'center'}
  />
{:else if block.type === 'counter' && counterValue !== undefined}
  <Counter
    value={counterValue}
    prefix={str(c.prefix)}
    suffix={str(c.suffix)}
    label={str(c.label)}
    duration={num(c.duration)}
  />
{:else if block.type === 'countdown' && Number.isFinite(countdownAt)}
  <Countdown target={countdownAt} label={str(c.label)} expiredText={str(c.expired_text)} />
{:else if placeholder}
  {@render placeholder(block)}
{/if}
