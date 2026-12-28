<script lang="ts">
import type { PageProps } from './$types';
import InstanceHome from './InstanceHome.svelte';
import UnitHome from './UnitHome.svelte';

const { data }: PageProps = $props();
</script>

{#if data.instance}<InstanceHome />{:else}<UnitHome />{/if}
