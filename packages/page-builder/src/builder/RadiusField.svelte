<script lang="ts">
/**
 * A block's corners (ADR 0077 decision 5): the theme's three by name, or the
 * author's own number of pixels.
 */
import { BLOCK_RADII, type BlockRadius } from '@zveltio/sdk/page';
import { isThemeRadius } from '@zveltio/sdk/theme';
import { useHost } from '../host.js';

const { m } = useHost();

let {
  value,
  onChange,
}: {
  value: number | BlockRadius | undefined;
  onChange: (value: number | BlockRadius | undefined) => void;
} = $props();

const NAMES: Record<BlockRadius, string> = {
  selector: 'pageBuilder.radiusSelector',
  field: 'pageBuilder.radiusField',
  box: 'pageBuilder.radiusBox',
};

let opened = $state(false);
const named = $derived(isThemeRadius(value) ? value : null);
const own = $derived(opened || (value != null && !named));

function pick(choice: string) {
  opened = choice === 'own';
  if (opened) onChange(named ? undefined : value);
  else onChange(isThemeRadius(choice) ? choice : undefined);
}
</script>

<div>
  <label class="mb-0.5 block text-[10px] text-base-content/65" for="sp-radius">{m['pageBuilder.radius']!()}</label>
  <select
    id="sp-radius"
    class="select select-xs w-full"
    value={own ? 'own' : (named ?? '')}
    onchange={(e) => pick(e.currentTarget.value)}
  >
    <option value="">{m['pageBuilder.none']!()}</option>
    {#each BLOCK_RADII as r (r)}<option value={r}>{m[NAMES[r]]!()}</option>{/each}
    <option value="own">{m['pageBuilder.ownValue']!()}</option>
  </select>
  {#if own}
    <input
      type="number"
      min="0"
      max="1000"
      class="input input-xs mt-1 w-full"
      aria-label={m['pageBuilder.radiusPx']!()}
      value={named ? '' : (value ?? '')}
      oninput={(e) => {
        opened = true;
        onChange(e.currentTarget.value === '' ? undefined : Number(e.currentTarget.value));
      }}
    />
  {/if}
</div>
