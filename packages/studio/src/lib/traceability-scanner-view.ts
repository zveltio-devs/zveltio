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
  // Cards: on a phone a table's row buttons are off the screen.
  present: 'cards',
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
