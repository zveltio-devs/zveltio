<script lang="ts">
/**
 * The floor scanner of `operations/traceability` with the device's camera,
 * drawn in place of its `traceability.scanner` view (see `code-screens.ts`).
 * A lot's label is a QR code of the lot's id: reading one looks the lot up with
 * the extension's own `scanLot` and offers its actions on that lot. Where the
 * camera cannot be used the lot is picked by hand.
 */
import { m } from '#lib/i18n.svelte.js';
import QrCamera from '#lib/components/common/QrCamera.svelte';
import { LOT_VIEW } from '#lib/traceability-scanner-view.js';
import { runAction } from '#lib/view/engine.js';
import ViewPage from '#lib/view/ViewPage.svelte';
import ViewPicker from '@zveltio/ui/view/ViewPicker.svelte';

// The page has no parameters; every code screen is handed them.
const _props: { params: Record<string, string> } = $props();

const EXT = 'operations/traceability';
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

interface Lot {
  item_name?: string;
  lot_number?: string;
  supplier_name?: string;
  quantity_remaining?: number;
  unit?: string;
  best_before_date?: string;
  warehouse?: string;
  row?: string;
  shelf?: string;
}

let lotId = $state<string | null>(null);
let lot = $state<Lot | null>(null);
let notice = $state<{ text: string; tone: 'alert-error' | 'alert-info' } | null>(null);

/**
 * The code last read, and when it was last in view: the camera reports it many
 * times a second, so it counts again only once it has been out of view a while.
 */
const OUT_OF_VIEW_MS = 2000;
let last = '';
let seen = 0;

let seq = 0;
/** `after`: read again because an action ran, which may have used the lot up. */
async function look(id: string, after = false) {
  const mine = ++seq;
  try {
    const found = (await runAction(EXT, 'scanLot', { lot_id: id })) as Lot;
    if (mine !== seq) return;
    lotId = id;
    lot = found;
    notice = null;
  } catch (e) {
    if (mine !== seq) return;
    lotId = null;
    lot = null;
    seen = Date.now();
    notice = {
      text: (e as Error).message || m['common.failed'](),
      tone: after ? 'alert-info' : 'alert-error',
    };
  }
}

function scanned(text: string) {
  const repeat = text === last && Date.now() - seen < OUT_OF_VIEW_MS;
  last = text;
  seen = Date.now();
  if (repeat) return;
  if (!UUID.test(text)) {
    notice = { text: m['traceScan.notALabel'](), tone: 'alert-error' };
    return;
  }
  navigator.vibrate?.(100);
  void look(text);
}

function another() {
  seq++;
  lotId = null;
  lot = null;
  notice = null;
  // The label just handled may still be in front of the camera.
  seen = Date.now();
}

/** The extension's own text; the key itself where its catalogue is not installed. */
const t = (key: string) => (m as Record<string, (() => string) | undefined>)[key]?.() ?? key;

const facts = $derived(
  lot
    ? [
        ['lot', lot.lot_number],
        ['qtyRemaining', `${lot.quantity_remaining} ${lot.unit}`],
        ['supplier', lot.supplier_name],
        ['bbd', lot.best_before_date],
        ['location', [lot.warehouse, lot.row, lot.shelf].filter(Boolean).join(' / ')],
      ]
    : [],
);
</script>

<div class="p-6 max-w-3xl mx-auto space-y-4">
  <h1 class="text-2xl font-bold">{t('operations.traceability.scanner.title')}</h1>

  {#if notice}<div class="alert {notice.tone} text-sm" role="alert">{notice.text}</div>{/if}

  {#if lot && lotId}
    <section class="card bg-base-200" data-testid="scanned-lot">
      <div class="card-body p-4">
        <h2 class="card-title">{lot.item_name}</h2>
        <dl class="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-sm">
          {#each facts as [key, value] (key)}
            <dt class="text-base-content/65">{t(`operations.traceability.col.${key}`)}</dt>
            <dd>{value || '—'}</dd>
          {/each}
        </dl>
      </div>
    </section>
    <button type="button" class="btn w-full" onclick={another}>{m['traceScan.another']()}</button>
    {#key lotId}
      <ViewPage view={LOT_VIEW} ext={EXT} params={{ lot: lotId }} onran={() => lotId && look(lotId, true)} />
    {/key}
  {:else}
    <QrCamera onscan={scanned} />
    <div class="form-control">
      <label class="label" for="trace-scan-lot"><span class="label-text">{m['traceScan.pick']()}</span></label>
      <ViewPicker id="trace-scan-lot" collection="trace_lots" value={null} onchange={(id) => id && look(id)} />
    </div>
  {/if}
</div>
