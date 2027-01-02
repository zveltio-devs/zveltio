export { ZveltioClient, createZveltioClient, encodeVector } from './client.js';
export type {
  ApiKeySelf,
  MemberApiKey,
  MemberApiKeyInput,
  RunnableAction,
  TenantShare,
  TenantShareInput,
  ZveltioClientConfig,
  AggregateParams,
  Account,
  AppNotification,
  BatchOperation,
  BatchRef,
  BatchResult,
  ImageOptions,
  InvokeOptions,
  RecordComment,
  RecordParams,
  Revision,
  StorageFolder,
  UniqueKey,
  AggregateResult,
  ListParams,
  ListResult,
} from './client.js';
export { ZveltioApiError, PROBLEM_CONTENT_TYPE } from './errors.js';
export type { FieldError, ProblemDetails } from './errors.js';
export { ZveltioRealtime } from './realtime.js';
export type { PresentUser, RealtimeRecordEvent } from './realtime.js';
export { LocalStore } from './local-store.js';
export { SyncManager } from './sync-manager.js';
export { generateUUID } from './utils.js';
export type { ZveltioExtension } from './extension/index.js';
export type {
  StudioExtensionAPI,
  StudioRoute,
  StudioFieldType,
  AssetPreviewHandler,
} from './studio/index.js';
export type { LocalRecord, SyncQueueItem } from './local-store.js';
export type { SyncManagerConfig, WaitingWrite } from './sync-manager.js';
export { useSyncCollection, useSyncStatus } from './svelte.js';
export * from './crdt.js';
export * from './core.js';

// Schema watcher (for dev mode type generation)
export { watchSchema, generateTypes } from './schema-watcher.js';
export type { CollectionSchema, CollectionField, WatchSchemaOptions } from './schema-watcher.js';
