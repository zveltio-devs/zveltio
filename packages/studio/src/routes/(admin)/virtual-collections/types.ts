import type { CollectionField } from '#lib/components/collections/types.js';

/** A collection whose records an external HTTP API holds. */
export interface VirtualCollection {
  name: string;
  display_name?: string;
  source_type: 'virtual';
  fields: CollectionField[];
  virtual_config: {
    source_url: string;
    auth_type: 'none' | 'bearer' | 'api_key' | 'basic';
    list_endpoint?: string;
    get_endpoint?: string;
    list_path?: string;
    id_field?: string;
    field_mapping?: Record<string, string>;
  };
}
