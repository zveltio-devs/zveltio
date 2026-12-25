/**
 * What the editor needs from the front end that mounts it.
 *
 * `@zveltio/page-builder` (ADR 0077 decision 4) is a package, not a Studio
 * folder, so it imports nothing of Studio: no API client, no message bundle,
 * no toast store, no router. The front end hands those over once, as `host`,
 * and every part of the editor reads them from the Svelte context.
 */
import { getContext, setContext } from 'svelte';

/**
 * Message accessors by key, called with the parameters a message names. The editor reads the
 * `pageBuilder.*` keys, which the host must have (a missing one throws, as a
 * missing Paraglide message does; the words of a stored value, such as
 * `pageBuilder.block.<type>`, show the value instead), and `common.save`, `common.saved` and
 * `common.publish`, which fall back to English.
 */
export type PageBuilderMessages = Record<string, (params?: Record<string, string>) => string>;

export interface PageBuilderHost {
  m: PageBuilderMessages;
  /** Calls the engine as the signed-in user; rejects with an `Error` on a failed response. */
  api: {
    get<T>(path: string): Promise<T>;
    patch<T = unknown>(path: string, body: unknown): Promise<T>;
    post<T = unknown>(path: string, body: unknown): Promise<T>;
  };
  notify: {
    success(message: string): void;
    error(message: string): void;
  };
  /** Where the editor's Back link goes: the host's list of pages. */
  backHref: string;
}

const KEY = Symbol('zveltio.page-builder.host');

/** The context entry a test (or a host mounting a part on its own) passes to `render`/`mount`. */
export function hostContext(host: PageBuilderHost): Map<symbol, PageBuilderHost> {
  return new Map([[KEY, host]]);
}

export function setHost(host: PageBuilderHost): void {
  setContext(KEY, host);
}

/** The host, read during component initialisation. */
export function useHost(): PageBuilderHost {
  const host = getContext<PageBuilderHost | undefined>(KEY);
  if (!host) throw new Error('@zveltio/page-builder: mount <PageBuilder> with a host');
  return host;
}
