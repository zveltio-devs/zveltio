/**
 * storage/cloud — Client Components
 *
 * Import in your SvelteKit app:
 *   import { FileUpload } from 'zveltio-extensions/storage/cloud/client';
 *
 * Uploads through the engine's `/api/storage` as the signed-in user: a large file
 * in parts, which go on after a lost connection.
 */
export { default as FileUpload } from './FileUpload.svelte';
