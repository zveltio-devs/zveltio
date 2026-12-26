/**
 * Framework-agnostic core logic shared by sdk-react and sdk-vue.
 *
 * Each function returns a plain Promise. Framework wrappers (React hooks /
 * Vue composables) are responsible only for binding these to their reactive
 * state primitives (useState/ref) and lifecycle hooks (useEffect/onMounted).
 */

import type { ZveltioClient } from './client.js';
import type { RealtimeRecordEvent, ZveltioRealtime } from './realtime.js';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface CollectionOptions {
  page?: number;
  limit?: number;
  sort?: string;
  order?: 'asc' | 'desc';
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  filter?: Record<string, any>;
  search?: string;
}

export interface CollectionResult<T> {
  records: T[];
  pagination: { total: number; page: number; limit: number; pages: number };
}

export interface AuthState {
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  user: any | null;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  session: any | null;
}

export interface StorageFile {
  id: string;
  /** The name it was uploaded under. */
  original_name: string;
  /** The name it is stored under. */
  filename: string;
  mimetype: string;
  size: number | string;
  /** The address of a public file; null for a private one, whose link `/signed-url` signs. */
  url: string | null;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  [key: string]: any;
}

export interface SyncStatus {
  pendingOps: number;
  isSyncing: boolean;
  lastSyncAt: Date | null;
  isOnline: boolean;
}

// ── Collection ────────────────────────────────────────────────────────────────

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export async function fetchCollection<T = any>(
  client: ZveltioClient,
  collectionName: string,
  options?: CollectionOptions,
): Promise<T[]> {
  const { records } = await client.collection(collectionName).list(options);
  return records as T[];
}

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export async function fetchRecord<T = any>(
  client: ZveltioClient,
  collectionName: string,
  id: string,
): Promise<T> {
  // The answer is the record itself: `data` and `record` are names a field may have.
  return (await client.collection(collectionName).get(id)) as T;
}

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export async function createRecord<T = any>(
  client: ZveltioClient,
  collectionName: string,
  data: Partial<T>,
): Promise<T> {
  return (await client.collection(collectionName).create(data as Record<string, unknown>)) as T;
}

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export async function updateRecord<T = any>(
  client: ZveltioClient,
  collectionName: string,
  id: string,
  data: Partial<T>,
): Promise<T> {
  return (await client.collection(collectionName).update(id, data)) as T;
}

export async function deleteRecord(
  client: ZveltioClient,
  collectionName: string,
  id: string,
): Promise<void> {
  await client.collection(collectionName).delete(id);
}

// ── Auth ──────────────────────────────────────────────────────────────────────

/**
 * Who is signed in. Nobody is an answer (`null`, with a 200), so a request that
 * fails throws: a server that is down has not signed anyone out.
 */
export async function fetchSession(client: ZveltioClient): Promise<AuthState> {
  // `/api/auth/get-session` answers `{ session, user }` (or null): `session`
  // is the envelope's own member, not the envelope.
  const res = await client.auth.session();
  return { user: res?.user ?? null, session: res?.session ?? null };
}

export async function loginUser(
  client: ZveltioClient,
  email: string,
  password: string,
): Promise<AuthState> {
  await client.auth.login(email, password);
  return fetchSession(client);
}

export async function logoutUser(client: ZveltioClient): Promise<AuthState> {
  await client.auth.logout();
  return { user: null, session: null };
}

export async function signupUser(
  client: ZveltioClient,
  email: string,
  password: string,
  name: string,
): Promise<AuthState> {
  await client.auth.signup(email, password, name);
  return fetchSession(client);
}

// ── Storage ───────────────────────────────────────────────────────────────────

export async function uploadFile(
  client: ZveltioClient,
  file: File,
  folder?: string,
): Promise<StorageFile> {
  const { file: stored } = await client.storage.upload(file, folder);
  return stored as StorageFile;
}

export async function listFiles(client: ZveltioClient, folder?: string): Promise<StorageFile[]> {
  const { files } = await client.storage.list(folder);
  return files;
}

export async function removeFile(client: ZveltioClient, fileId: string): Promise<void> {
  await client.storage.delete(fileId);
}

// ── Realtime ──────────────────────────────────────────────────────────────────

export function subscribeToCollection(
  realtime: ZveltioRealtime,
  collection: string,
  callback: (event: RealtimeRecordEvent) => void,
): () => void {
  return realtime.subscribe(collection, callback);
}
