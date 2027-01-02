<!--
  Before a first second factor, where a mail server is set: the address is
  confirmed by a link that counts only in a browser signed in to the account
  (ADR 0087). The link leads back to this page. The host passes the words.
-->
<script lang="ts">
let {
  send,
  labels,
}: {
  /** Asks the engine for the mail; throws what the person reads. */
  send: () => Promise<void>;
  labels: { intro: string; send: string; sent: string };
} = $props();

let busy = $state(false);
let sent = $state(false);
let problem = $state('');

async function ask() {
  busy = true;
  problem = '';
  try {
    await send();
    sent = true;
  } catch (e) {
    problem = e instanceof Error ? e.message : String(e);
  } finally {
    busy = false;
  }
}
</script>

<div class="flex flex-col items-start gap-3">
  <p class="text-sm">{labels.intro}</p>
  <div role="status">{#if sent}<p class="alert alert-info text-sm">{labels.sent}</p>{/if}</div>
  {#if problem}<p class="text-sm text-error" role="alert">{problem}</p>{/if}
  <button type="button" class={['btn', sent ? 'btn-ghost' : 'btn-primary']} disabled={busy} onclick={ask}>
    {#if busy}<span class="loading loading-spinner loading-sm"></span>{/if}
    {labels.send}
  </button>
</div>
