// extension-api v2. Frozen since 2027-01-01, as published in 3.0.0-beta.158
// (ADR 0108): it only grows, and a breaking change needs a v3.
//
// What an extension's engine code may rely on from `@zveltio/sdk/extension`,
// copied from the live types without their comments. `compat.ts` checks that
// the live types still accept every extension written against this file. When
// that fails, the change breaks extensions: make it additive (a new optional
// member, a wider union, a new export) and leave this file alone. A new member
// is copied here once it is meant to stay.
//
// Left out, so they may still change:
// - `RouteIdentity.signIn` and `signInRefused`, with `SignInInput` and
//   `SignInResult`: experimental, no extension in the catalogue uses them;
// - what the engine and the CLI share through the same file and no
//   documentation names: `RequestUser`, `OPERATOR_FIELD_PREFIX`, the reserved
//   paths and the numeric helpers.

export declare const ACTION_REFUSAL: unique symbol;

export type RefusalStatus = 400 | 403 | 404 | 409 | 410 | 412 | 422 | 423 | 429;

export interface RefusalReason {
  pointer: string;
  detail: string;
  code?: string;
}

export declare class ActionRefusal extends Error {
  readonly status: RefusalStatus;
  readonly code: string;
  readonly [ACTION_REFUSAL] = true;
  readonly errors?: readonly RefusalReason[];
  constructor(
    status: RefusalStatus,
    code: string,
    message: string,
    errors?: readonly RefusalReason[],
  );
}

export declare function todayIn(timeZone: string, now?: Date): string;

export interface DataApiReadQuery {
  page?: number;
  limit?: number;
  sort?: string;
  order?: 'asc' | 'desc';
  filter?: Record<string, unknown> | string;
  search?: string;
  cursor?: string;
  count?: 'exact' | 'none';
  expand?: string;
  fields?: string;
}

export type FilterOp =
  | 'eq'
  | 'neq'
  | 'lt'
  | 'lte'
  | 'gt'
  | 'gte'
  | 'like'
  | 'ilike'
  | 'not_contains'
  | 'starts_with'
  | 'ends_with'
  | 'in'
  | 'not_in'
  | 'null'
  | 'not_null'
  | 'near'
  | 'within';

export interface ZveltioExtension {
  actions?: Record<string, ExtensionAction>;
  routes?: Record<string, RouteHandler>;
}

export type RouteHandler = (
  request: Request,
  ctx: RouteHandlerContext,
) => Response | Promise<Response>;

export interface RouteHandlerContext {
  params: Record<string, string>;
  host: DeclaredRouteHost;
}

export interface DeclaredRouteHost extends RouteHost {
  enqueue?: (job: string, input: unknown) => Promise<string>;
  own?: OwnCollections;
  identity?: RouteIdentity;
}

export interface RouteIdentity {
  provision?(input: DirectoryProvisionInput): Promise<DirectoryAccount>;
  update?(
    subject: string,
    patch: {
      email?: string;
      name?: string;
    },
  ): Promise<DirectoryAccount>;
  setActive?(subject: string, active: boolean): Promise<DirectoryAccount>;
  remove?(subject: string): Promise<void>;
  list?(query?: { email?: string; limit?: number; offset?: number }): Promise<DirectoryAccount[]>;
  get?(subject: string): Promise<DirectoryAccount | null>;
}

export interface DirectoryProvisionInput {
  subject: string;
  email: string;
  name?: string;
  active?: boolean;
}

export interface DirectoryAccount {
  subject: string;
  id: string;
  email: string;
  name: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export type ExtensionAction = (input: unknown, host: ActionHost) => Promise<unknown>;

export interface ActionHost {
  collections: HostCollections;
  timezone: string;
  enqueue(
    job: string,
    input: unknown,
    options?: {
      files?: true;
    },
  ): Promise<string>;
  actions?: {
    run(extension: string, action: string, input: unknown): Promise<unknown>;
  };
  files?: ActionHostFiles;
  pdf?: ActionHostPdf;
}

export interface ActionHostPdf {
  render(html: string, options?: PdfRenderOptions): Promise<Uint8Array>;
}

export interface PdfRenderOptions {
  pageSize?: 'A4' | 'A3' | 'A5' | 'Letter' | 'Legal' | '80mm';
  orientation?: 'portrait' | 'landscape';
  margin?: number;
}

export interface ActionHostFiles {
  read(id: string): Promise<
    HostFile & {
      bytes: Uint8Array;
    }
  >;
  share(id: string): Promise<HostFile>;
  put(
    bytes: Uint8Array,
    options?: {
      contentType?: string;
      tenantId?: string;
    },
  ): Promise<HostFile>;
}

export interface HostCollections {
  read<
    T extends {
      [K in keyof T]: unknown;
    } = Record<string, unknown>,
  >(collection: string, id: string): Promise<T | null>;
  list<
    T extends {
      [K in keyof T]: unknown;
    } = Record<string, unknown>,
  >(collection: string, query?: DataApiReadQuery): Promise<RecordList<T>>;
  insert(collection: string, data: Record<string, unknown>): Promise<Record<string, unknown>>;
  update(
    collection: string,
    id: string,
    data: Record<string, unknown>,
    options?: {
      expect?: UpdateExpect;
    },
  ): Promise<Record<string, unknown>>;
  delete(collection: string, id: string): Promise<void>;
  catalog?(): Promise<{
    collections: CatalogCollection[];
  }>;
}

export interface RecordList<
  T extends {
    [K in keyof T]: unknown;
  } = Record<string, unknown>,
> {
  records: T[];
  [member: string]: unknown;
}

export interface CatalogCollection {
  name: string;
  display_name: string | null;
  singular_name: string | null;
  icon: string | null;
  fields: CatalogField[];
}

export interface CatalogField {
  name: string;
  type: string;
  label: string | null;
  description: string | null;
  required: boolean;
  options: unknown;
  readonly?: true;
}

export type UpdateExpect = Record<string, readonly (string | number | boolean | null)[]>;

export type ExtensionJob = (input: unknown, host: JobHost) => Promise<void>;

export interface JobHost {
  collections: HostCollections;
  timezone: string;
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  egress?: {
    slot: (name: string) => Promise<string[]>;
    connect?: (slot: string, options: JobTcpOptions) => Promise<JobTcpStream>;
  };
  files?: HostFiles;
  pdf: ActionHostPdf;
  mail: JobMail;
  enqueue(job: string, input: unknown): Promise<string>;
}

export interface JobMail {
  send(message: JobMailMessage): Promise<void>;
}

export interface JobMailMessage {
  to: string[];
  subject: string;
  text: string;
  replyTo?: string;
  attachments?: {
    filename: string;
    contentType?: string;
    content: Uint8Array | string;
  }[];
}

export interface ActionFiles {
  read?: string[];
  write?: {
    name: string;
    maxBytes: number;
  };
}

export interface HostFiles {
  get(id: string): Promise<
    | (HostFile & {
        bytes: Uint8Array;
      })
    | null
  >;
  put(bytes: Uint8Array): Promise<HostFile>;
  expire(rule: ExpireRule): Promise<{
    ids: string[];
    more: boolean;
  }>;
}

export interface ExpireRule {
  folder: string;
  olderThanDays: number;
  extension?: string;
}

export interface HostFile {
  id: string;
  name: string;
  contentType: string;
  size: number;
}

export interface JobTcpOptions {
  host: string;
  port: number;
  tls: 'implicit' | 'starttls' | 'none';
}

export interface JobTcpStream {
  read(max?: number): Promise<Uint8Array | null>;
  write(data: Uint8Array | string): Promise<void>;
  startTls(): Promise<void>;
  close(): Promise<void>;
}

export type OwnCollections = Pick<HostCollections, 'read' | 'list'>;

export interface RouteHost {
  collections: HostCollections;
  files?: CallerFiles;
}

export interface CallerFiles {
  put(
    name: string,
    bytes: Uint8Array,
    options?: {
      folderId?: string;
      tenantId?: string;
    },
  ): Promise<HostFile>;
  delete(id: string): Promise<void>;
}
