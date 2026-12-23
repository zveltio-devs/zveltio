<script lang="ts">
/**
 * The device's rear camera, reading QR codes: `onscan` gets the text of every
 * code read, the same one again for as long as it is in view. The camera is
 * open only while this is mounted. When there is no camera to use it says why,
 * so the screen around it needs another way to enter the code.
 */
import { frameLoop, QRCanvas, rearCamera } from 'qr/dom.js';
import { m } from '#lib/i18n.svelte.js';

const { onscan }: { onscan: (text: string) => void } = $props();

let video = $state<HTMLVideoElement>();
let problem = $state<string | null>(null);

function reason(e: unknown): string {
  // Browsers hide the camera API altogether outside https and localhost.
  if (!navigator.mediaDevices) return m['qrCamera.needsHttps']();
  return (e as Error)?.name === 'NotAllowedError'
    ? m['qrCamera.blocked']()
    : m['qrCamera.none']();
}

$effect(() => {
  const player = video;
  if (!player) return;
  let gone = false;
  let stop = () => {};
  rearCamera(player).then(
    (camera) => {
      // Left the page while the browser was still asking for the camera.
      if (gone) return camera.stop();
      const canvas = new QRCanvas();
      const cancel = frameLoop(async () => {
        const text = await camera.readFrame(canvas).catch(() => undefined);
        if (!gone && typeof text === 'string') onscan(text);
      }, player);
      stop = () => {
        cancel();
        camera.stop();
      };
    },
    (e) => {
      if (!gone) problem = reason(e);
    },
  );
  return () => {
    gone = true;
    stop();
  };
});
</script>

{#if problem}
  <div class="alert alert-warning text-sm" role="status">{problem}</div>
{:else}
  <!-- svelte-ignore a11y_media_has_caption -->
  <video
    bind:this={video}
    class="w-full max-h-[60vh] aspect-square object-cover rounded-box bg-neutral"
    aria-label={m['qrCamera.label']()}
    autoplay
    muted
    playsinline
  ></video>
  <p class="text-sm text-base-content/65 text-center">{m['qrCamera.aim']()}</p>
{/if}
