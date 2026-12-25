<script lang="ts">
/**
 * A date, an instant or a time of day, as the browser's own input. The value in
 * and out is the data API's: a day as `YYYY-MM-DD`, an instant in ISO, typed and
 * shown in the tenant's zone, as every screen shows it; empty is `''`. What is being typed stays as typed,
 * so a half-written month is not rewritten under the cursor.
 */
import { fromInput, toInput } from '@zveltio/ui/fields';
import { formatSettings } from '#lib/stores/format.svelte.js';

export type TimeKind = 'date' | 'datetime-local' | 'time';

interface Props {
  kind: TimeKind;
  value: unknown;
  onchange: (v: string) => void;
  id?: string;
  label?: string;
  required?: boolean;
  class?: string;
}
const { kind, value, onchange, id, label, required, class: cls = '' }: Props = $props();

const read = (text: string) => String(fromInput(kind, text, '', formatSettings().timezone) ?? '');
let typed = $state('');
const shown = $derived(
  typed !== '' && read(typed) === value
    ? typed
    : (toInput(kind, value, formatSettings().timezone) as string),
);
</script>

<input
  {id}
  type={kind}
  step={kind === 'date' ? undefined : '1'}
  class={['input input-bordered w-full', cls]}
  aria-label={label}
  {required}
  value={shown}
  oninput={(e) => {
    typed = e.currentTarget.value;
    onchange(read(typed));
  }}
/>
