import type { CollectionField } from '#lib/components/collections/types.js';

export type AuthType = 'none' | 'bearer' | 'api_key' | 'basic';

/** A collection whose records an external HTTP API holds. */
export interface VirtualCollection {
  name: string;
  display_name?: string;
  source_type: 'virtual';
  fields: CollectionField[];
  virtual_config: {
    /** `tenant`: each tenant's administrator gives the address and credential (ADR 0088). */
    source?: 'shared' | 'tenant';
    source_url?: string;
    auth_type?: AuthType;
    list_endpoint?: string;
    get_endpoint?: string;
    list_path?: string;
    id_field?: string;
    field_mapping?: Record<string, string>;
  };
}
