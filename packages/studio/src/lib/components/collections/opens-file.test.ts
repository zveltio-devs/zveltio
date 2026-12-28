/** ADR 0106: the administrator opens a field's files in the Schema tab, one field at a time. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { m } from '#lib/i18n.svelte.js';
import { api } from '#lib/api.js';
import CollectionSchemaPanel from './CollectionSchemaPanel.svelte';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const show = (field: Record<string, unknown>) =>
  render(CollectionSchemaPanel, {
    collectionName: 'documents',
    customFields: [{ name: 'doc', type: 'file', ...field }],
    relations: [],
    fieldTypes: [],
    allCollections: [],
    m2oTargetMap: {},
    loading: false,
    ownerExtension: 'storage/cloud',
    onSchemaChanged: () => {},
  } as never);
const button = (name: string) => screen.queryByRole('button', { name });

describe('the button that opens a field’s files', () => {
  it('asks before it opens them, on an extension’s collection too', async () => {
    const patch = vi.spyOn(api, 'patch').mockResolvedValue({ success: true } as never);
    show({ ownsFile: true });
    await fireEvent.click(button(m['fields.opensFile.open']())!);
    expect(patch).not.toHaveBeenCalled();
    await screen.findByText(m['fields.opensFile.warning']({ field: 'doc' }));
    const confirm = screen.getAllByRole('button', { name: m['fields.opensFile.open']() });
    await fireEvent.click(confirm[confirm.length - 1]);
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith('/api/collections/documents/fields/doc', {
        opens_file: true,
      }),
    );
  });

  it('closes them at once', async () => {
    const patch = vi.spyOn(api, 'patch').mockResolvedValue({ success: true } as never);
    show({ ownsFile: true, opensFile: true });
    await fireEvent.click(button(m['fields.opensFile.close']())!);
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith('/api/collections/documents/fields/doc', {
        opens_file: false,
      }),
    );
  });

  it('is not there for a field that does not own its files', () => {
    show({});
    expect(button(m['fields.opensFile.open']())).toBeNull();
  });
});
