<script lang="ts" module>
import type { View } from '@zveltio/sdk/view';

/**
 * What can be done with the scanned lot (`$param.lot`): its invoiced dispatches
 * waiting for a confirm come first, so goods already on an invoice are not also
 * dispatched directly.
 */
export const LOT_VIEW: View = {
  type: 'list',
  title: 'operations.traceability.scanner.tab.confirmDispatch',
  collection: 'trace_dispatches',
  filter: [
    { field: 'lot_id', op: 'eq', value: { $param: 'lot' } },
    { field: 'status', op: 'eq', value: 'pending' },
  ],
  fields: ['customer_name', 'invoice_number', 'quantity_invoiced', 'unit'],
  rowActions: [
    {
      action: 'confirmDispatch',
      label: 'operations.traceability.scanner.tab.confirmDispatch',
      input: { id: { $record: 'id' } },
      prompt: ['quantity_dispatched', 'notes'],
    },
  ],
  actions: [
    {
      action: 'consumeLot',
      label: 'operations.traceability.scanner.tab.consume',
      input: { lot_id: { $param: 'lot' } },
      prompt: ['production_order_id', 'quantity_used'],
      pick: { production_order_id: 'trace_production_orders' },
    },
    {
      action: 'directDispatch',
      label: 'operations.traceability.scanner.tab.directDispatch',
      input: { lot_id: { $param: 'lot' } },
      prompt: ['customer_name', 'quantity_dispatched', 'invoice_number', 'notes'],
    },
  ],
};
</script>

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
import { runAction } from '#lib/view/engine.js';
import ViewPage from '#lib/view/ViewPage.svelte';
import ViewPicker from '#lib/view/ViewPicker.svelte';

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
