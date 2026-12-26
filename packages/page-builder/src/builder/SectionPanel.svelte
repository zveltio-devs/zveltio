<script lang="ts">
/**
 * Reusable sections in the properties of the selected block (ADR 0078 slice d):
 * a block that shows a section can be opened for editing or turned into
 * ordinary blocks; any other can be saved as a section and replaced by it.
 */
import { type Block, SECTION_TYPE, sectionIdOf } from '@zveltio/sdk/page';
import { useHost } from '../host.js';
import type { SectionRow } from '../lib/sections.js';

const { m } = useHost();

let {
  block,
  sections,
  saving = false,
  onSave,
  onEdit,
  onDetach,
}: {
  block: Block;
  sections: readonly SectionRow[];
  saving?: boolean;
  onSave: (name: string) => void;
  onEdit: (section: SectionRow) => void;
  onDetach: (section: SectionRow) => void;
} = $props();

const section = $derived(sections.find((s) => s.id === sectionIdOf(block)));
let name = $state('');
</script>

<div class="border-b border-base-300 p-3 space-y-2" data-panel="section">
  {#if block.type === SECTION_TYPE}
    {#if section}
      <p class="text-sm font-medium">{section.name}</p>
      <p class="text-[11px] text-base-content/65 leading-snug">{m['pageBuilder.sectionEverywhere']!()}</p>
      <button type="button" class="btn btn-xs btn-primary w-full" onclick={() => onEdit(section)}>{m['pageBuilder.editSection']!()}</button>
      <button type="button" class="btn btn-xs btn-outline w-full" onclick={() => onDetach(section)}>{m['pageBuilder.detachSection']!()}</button>
    {:else}
      <p class="text-[11px] text-base-content/65 leading-snug">{m['pageBuilder.sectionMissing']!()}</p>
    {/if}
  {:else}
    <details>
      <summary class="cursor-pointer text-xs font-medium">{m['pageBuilder.saveAsSection']!()}</summary>
      <form
        class="space-y-2 pt-2"
        onsubmit={(e) => {
          e.preventDefault();
          if (name.trim()) onSave(name.trim());
        }}
      >
        <p class="text-[11px] text-base-content/65 leading-snug">{m['pageBuilder.saveAsSectionHint']!()}</p>
        <input class="input input-xs w-full" maxlength="200" bind:value={name} placeholder={m['pageBuilder.sectionName']!()} aria-label={m['pageBuilder.sectionName']!()} />
        <button type="submit" class="btn btn-xs btn-outline w-full" disabled={saving || !name.trim()}>{m['common.save']?.() ?? 'Save'}</button>
      </form>
    </details>
  {/if}
</div>
