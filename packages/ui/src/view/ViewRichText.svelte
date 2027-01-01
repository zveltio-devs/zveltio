<script lang="ts">
/**
 * An untrusted `richtext` value, drawn (ADR 0042 decision 10): sanitised, in a
 * `srcdoc` frame with no `allow-scripts` and a `default-src 'none'` policy, so
 * nothing in it runs and nothing remote loads (`untrusted-html.ts`). Its remote
 * images wait for the reader, who shows those of this value, or trusts where it
 * came from (the view's `remote`): then they are shown without asking.
 */
import type { ViewScope } from '@zveltio/sdk/view';
import { resolveInput, toFilter } from '@zveltio/sdk/view';
import { m } from './host.js';
import { listRecords, type RemoteHint, type ViewHost } from './engine.js';
import { FRAME_SANDBOX, hasRemoteImages, untrustedDocument } from './untrusted-html.js';

interface Props {
  html: unknown;
  /** The field's `remote`, with what resolves and runs it. */
  remote?: RemoteHint;
  host?: ViewHost;
  scope?: ViewScope;
}
const { html, remote, host, scope }: Props = $props();

let wrap = $state<HTMLDivElement>();
let frame = $state<HTMLIFrameElement>();
/** The value the reader asked the images of: another value asks again. */
let asked = $state<unknown>(null);
/** The `question` answered with a record: never read for another, whose images would already load. */
let trustedFor = $state<string | null>(null);
const color = $derived(wrap ? getComputedStyle(wrap).color : undefined);
const remoteImages = $derived(hasRemoteImages(html));

/** As text, so a record read again with the same values asks nothing. */
const question = $derived(
  remote && scope && remoteImages
    ? JSON.stringify([remote.trusted.collection, toFilter(remote.trusted.filter, scope)])
    : null,
);
const images = $derived(
  remoteImages && ((question !== null && question === trustedFor) || asked === html),
);
const doc = $derived(untrustedDocument(html, color, images));
$effect(() => {
  void host?.version;
  const q = question;
  const [collection, filter] = JSON.parse(q ?? '[null,null]') as [string | null, object | null];
  if (!collection || !filter) return;
  let live = true;
  const answer = (found: boolean) => {
    if (live) trustedFor = found ? q : null;
  };
  listRecords(collection, { limit: 1, filter: JSON.stringify(filter) }).then(
    (r) => answer(r.records.length > 0),
    () => answer(false),
  );
  return () => {
    live = false;
  };
});

const trust = $derived(remote?.trust);
const input = $derived(trust && scope ? resolveInput(trust.input, scope) : null);
async function trustSource() {
  if (trust && input && (await host?.run(trust.action, input))) asked = html;
}

/** The frame as tall as its content: same origin, no script, so the parent measures it. */
function fit() {
  const h = frame?.contentDocument?.documentElement?.scrollHeight;
  if (frame && h) frame.style.height = `${h + 2}px`;
}
</script>

<div bind:this={wrap} class="w-full">
  {#if remoteImages && !images}
    <div class="flex flex-wrap items-center gap-2 pb-2 text-sm" data-testid="view-richtext-blocked">
      <span class="text-base-content/65">{m['view.imagesBlocked']()}</span>
      <button type="button" class="btn btn-outline btn-xs" onclick={() => (asked = html)}>
        {m['view.showImages']()}
      </button>
      {#if trust && input && host?.canRun(trust.action)}
        <button type="button" class="btn btn-outline btn-xs" onclick={trustSource}>
          {host.t(trust.label)}
        </button>
      {/if}
    </div>
  {/if}
  <iframe
    bind:this={frame}
    title={m['view.richText']()}
    sandbox={FRAME_SANDBOX}
    referrerpolicy="no-referrer"
    srcdoc={doc}
    onload={fit}
    class="w-full min-h-16 border-0 bg-transparent"
    data-testid="view-richtext"
  ></iframe>
</div>
