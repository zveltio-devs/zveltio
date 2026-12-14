<script lang="ts">
/**
 * One block while its text is typed on the canvas (ADR 0077 slice g).
 *
 * It mounts the same `PageBlock` as the rest of the canvas, with each text
 * field holding a marker, then turns the markers into editable elements
 * (`lib/inline.ts`). It is drawn once: the editable elements replace text the
 * kit drew, so the block is not redrawn under the author's typing. Leaving the
 * block (focus moves out, Enter in a one-line field) hands the typed text to
 * `onCommit` in one change; Escape drops it.
 */
import { onDestroy, onMount, untrack } from 'svelte';
import PageBlock from '@zveltio/ui/blocks/PageBlock.svelte';
import { useHost } from '../host.js';
import type { Block } from '../lib/builder-types.js';
import { markBlock, mountFields, readFields, readPath, type MountedField } from '../lib/inline.js';
import { safeHtml } from '../lib/sanitize.js';

const { m } = useHost();

let {
  block,
  icons = {},
  point = null,
  onCommit,
  onDone,
}: {
  block: Block;
  icons?: Record<string, string>;
  /** Where the author double-clicked: the field under it takes the caret. */
  point?: { x: number; y: number } | null;
  /** Field path to what the author left in it. */
  onCommit: (typed: Map<string, string>) => void;
  onDone: () => void;
} = $props();

const stored = untrack(() => block);
const marked = markBlock(stored, crypto.randomUUID().replaceAll('-', '').slice(0, 10));

let root: HTMLElement | undefined = $state();
let fields: MountedField[] = [];
let finished = false;

onMount(() => {
  if (!root) return;
  fields = mountFields(
    root,
    marked.markers,
    (f) => readPath(stored.content, f.path),
    safeHtml,
    m['pageBuilder.typeHere'](),
  );
  if (fields.length === 0) {
    finish(false);
    return;
  }
  placeCaret(root.ownerDocument);
});

/**
 * The caret goes where the author double-clicked: into the text under the
 * pointer, else the field inside the element under it (a full-width line
 * around short text), else the first field.
 */
function placeCaret(doc: Document) {
  const caret = point ? doc.caretPositionFromPoint?.(point.x, point.y) : null;
  const at = caret?.offsetNode ?? (point ? doc.elementFromPoint?.(point.x, point.y) : null);
  const hit =
    (at && fields.find((f) => f.el.contains(at))) ||
    (at && fields.find((f) => at.contains(f.el))) ||
    fields[0]!;
  hit.el.focus();
  if (caret && hit.el.contains(caret.offsetNode)) {
    doc.getSelection()?.collapse(caret.offsetNode, caret.offset);
  }
}

// A block removed while a field still holds the caret gets no focusout.
onDestroy(() => finish(true));

function finish(save: boolean) {
  if (finished) return;
  finished = true;
  if (save) onCommit(readFields(fields, safeHtml));
  onDone();
}

function onFocusOut(e: FocusEvent) {
  const next = e.relatedTarget as Node | null;
  if (next && root?.contains(next)) return;
  finish(true);
}

function onKeyDown(e: KeyboardEvent) {
  // Save while typing: the text joins the page first, then the editor's own
  // shortcut (which this lets through) saves it.
  if ((e.metaKey || e.ctrlKey) && e.key === 's') {
    finish(true);
    return;
  }
  if (e.key === 'Escape') {
    // Kept from the canvas, where Escape clears the selection.
    e.stopPropagation();
    e.preventDefault();
    finish(false);
    return;
  }
  const el = e.target as HTMLElement;
  if (
    e.key === 'Enter' &&
    !e.shiftKey &&
    el.getAttribute?.('contenteditable') === 'plaintext-only'
  ) {
    e.stopPropagation();
    e.preventDefault();
    finish(true);
  }
}
</script>

<!--
  Not inert, unlike the other blocks: the author types here. A link in the
  block (a button, a hero's call to action) does not navigate while editing.
-->
<!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
<div
  bind:this={root}
  class="inline-edit"
  data-testid="inline-block"
  onfocusout={onFocusOut}
  onkeydown={onKeyDown}
  onclick={(e) => {
    if ((e.target as HTMLElement).closest?.('a')) e.preventDefault();
  }}
>
  <PageBlock block={marked.block} sanitize={safeHtml} {icons} frames={false} />
</div>

<style>
  .inline-edit :global([data-inline-field]) {
    cursor: text;
    outline: 1px dashed color-mix(in oklab, currentColor 35%, transparent);
    outline-offset: 2px;
    border-radius: 2px;
  }
  .inline-edit :global([data-inline-field]:focus) {
    outline: 2px solid var(--color-primary, currentColor);
  }
  .inline-edit :global([data-inline-field]:empty)::before {
    content: attr(data-placeholder);
    opacity: 0.5;
  }
</style>
