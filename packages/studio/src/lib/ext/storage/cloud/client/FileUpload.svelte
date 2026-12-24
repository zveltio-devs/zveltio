<script lang="ts" module>
  /** The engine's stored file, as an upload answers it. */
  export interface UploadedFile {
    id: string;
    original_name: string;
    mimetype: string;
    size: number;
    visibility: 'personal' | 'tenant';
    /** A public upload's bare URL; a private one's signed URL, which expires. */
    url: string | null;
  }
</script>

<script lang="ts">
  import { Upload, LoaderCircle, CheckCircle, CircleAlert } from '@lucide/svelte';
  import { ZveltioClient } from '@zveltio/sdk';

  interface Props {
    /** Base URL of your Zveltio engine, e.g. 'https://api.myapp.com'; this site's own when absent. */
    engineUrl?: string;
    accept?: string;
    /** A folder of the signed-in user's tenant to store the file in. */
    folderId?: string;
    onUploaded?: (file: UploadedFile) => void;
  }

  let { engineUrl, accept = '*', folderId, onUploaded }: Props = $props();

  let uploading = $state(false);
  /** Percent sent; null while a small file goes in its one request. */
  let progress = $state<number | null>(null);
  let done = $state(false);
  let error = $state('');

  // The engine's own upload, as the signed-in user (session cookie): its size,
  // quota and type checks apply, and the file is private to them. The SDK sends
  // a large file in parts and goes on after a lost connection.
  async function upload(file: File) {
    uploading = true;
    done = false;
    error = '';
    progress = null;
    const client = new ZveltioClient({
      baseUrl: engineUrl || import.meta.env.PUBLIC_ENGINE_URL || window.location.origin,
    });
    try {
      const { file: stored } = await client.storage.upload(file, folderId, {
        onProgress: (sent, total) => {
          progress = Math.round((sent / total) * 100);
        },
      });
      // A file sent in parts comes back as its row, which holds no signed URL.
      stored.url ??= await client
        .get<{ url: string }>(`/api/storage/${stored.id}/signed-url`)
        .then((r) => r.url)
        .catch(() => null);
      done = true;
      onUploaded?.(stored as unknown as UploadedFile);
    } catch (e) {
      error = e instanceof Error && e.message ? e.message : 'Upload failed';
    } finally {
      uploading = false;
    }
  }

  function drop(e: DragEvent) {
    e.preventDefault();
    const file = e.dataTransfer?.files[0];
    if (file && !uploading) upload(file);
  }
</script>

<label
  class="flex flex-col items-center justify-center border-2 border-dashed border-base-300 rounded-xl p-6 cursor-pointer hover:border-primary transition-colors"
  ondragover={(e) => e.preventDefault()}
  ondrop={drop}
>
  <input
    type="file"
    {accept}
    disabled={uploading}
    onchange={(e) => {
      const f = e.currentTarget.files?.[0];
      // Emptied, so choosing the same file again after a failure is a change.
      e.currentTarget.value = '';
      if (f) upload(f);
    }}
    class="sr-only"
  />

  {#if uploading}
    <LoaderCircle size={24} class="animate-spin text-primary mb-2" />
    <progress class="progress progress-primary w-48" value={progress} max="100"></progress>
    {#if progress !== null}<span class="text-sm mt-1">{progress}%</span>{/if}
  {:else if error}
    <CircleAlert size={24} class="text-error mb-2" />
    <span class="text-sm text-error" role="alert">{error}</span>
  {:else if done}
    <CheckCircle size={24} class="text-success mb-2" />
    <span class="text-sm text-success">Uploaded!</span>
  {:else}
    <Upload size={24} class="text-base-content/65 mb-2" />
    <span class="text-sm text-base-content/65">Click or drag to upload</span>
  {/if}
</label>
