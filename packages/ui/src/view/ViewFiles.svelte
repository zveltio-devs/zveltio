<script lang="ts">
/**
 * A `file` field, drawn by the kit (`@zveltio/ui/FileInput.svelte`): stored
 * through the file API and opened through a signed URL, as the user. A view
 * never carries a file's address.
 */
import FileInput from '../FileInput.svelte';
import { type FileHost, type FileValue, storedFiles } from '../fields.js';
import { api, m, toast, uploadFile } from './host.js';
import { openFile } from './engine.js';

interface Props {
  value: unknown;
  /** Editable with this; shown only without it. */
  onchange?: (v: FileValue | FileValue[] | null) => void;
  multiple?: boolean;
  id?: string;
  /** Which files are offered, such as `image/*`. */
  accept?: string;
  /** The field owns its files (ADR 0061), so one used elsewhere is not offered. */
  owns?: boolean;
  /** The folder a new file is stored in; the top level without one. */
  folder?: string;
}
const { folder, ...props }: Props = $props();

const host: FileHost = {
  async upload(f) {
    const file = await uploadFile(f, { folderId: folder });
    return {
      id: file.id,
      name: file.original_name,
      size: Number(file.size),
      type: file.mimetype,
    };
  },
  open: openFile,
  failed: (err) => toast.error((err as Error).message || m['common.uploadFailed']()),
  stored: storedFiles((path) => api.get(path)),
};
</script>

<FileInput
  {...props}
  {host}
  labels={{
    upload: m['common.upload'](),
    uploading: m['common.uploading'](),
    remove: m['common.remove'](),
    choose: m['storage.chooseStored'](),
    folder: m['storage.folder'](),
    noFolder: m['storage.noFolder'](),
    none: m['common.noResults'](),
    more: m['storage.showMore'](),
  }}
/>
