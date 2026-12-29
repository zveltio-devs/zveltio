import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** ADR 0102: the schema tab permits a field to link records its writer cannot see. */
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn(), patch: vi.fn() }));
vi.mock('#lib/api.js', () => ({ api, collectionsApi: { waitForJob: vi.fn() } }));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { m } from '#lib/i18n.svelte.js';
import CollectionSchemaPanel from './CollectionSchemaPanel.svelte';

const field = (name: string, type: string) => ({ name, type });
const open = (extra: object = {}) =>
  render(CollectionSchemaPanel, {
    collectionName: 'orders',
    customFields: [
      field('title', 'text'),
      field('customer', 'm2o'),
      field('tags', 'm2m'),
      field('about', 'm2a'),
      field('legacy', 'uuid'),
      field('plain', 'uuid'),
    ],
    relations: [],
    fieldTypes: [],
    allCollections: [],
    m2oTargetMap: { legacy: 'customers' },
    loading: false,
    onSchemaChanged: vi.fn(),
    ...extra,
  } as never);
const button = (name: string) =>
  screen.queryByRole('button', { name: `${m['fields.linkPermit']()}: ${name}` });
const confirm = (label: string) => fireEvent.click(screen.getByRole('button', { name: label }));

beforeEach(() => {
  api.get.mockResolvedValue({ field_permits: [] });
  api.post.mockResolvedValue({});
  api.delete.mockResolvedValue({});
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('CollectionSchemaPanel: links to unseen records (ADR 0102)', () => {
  it('is offered on every field that links, on an extension’s collection too', async () => {
    open({ ownerExtension: 'shop' });
    await waitFor(() => expect(button('customer')).toBeTruthy());
    for (const f of ['tags', 'about', 'legacy']) expect(button(f)).toBeTruthy();
    for (const f of ['title', 'plain']) expect(button(f)).toBeNull();
    expect(api.get).toHaveBeenCalledWith('/api/admin/field-permits?collection=orders');
  });

  it('says what it opens before it gives it', async () => {
    open();
    await waitFor(() => expect(button('customer')).toBeTruthy());
    await fireEvent.click(button('customer')!);
    expect(screen.getByText(m['fields.linkPermit.giveMsg']({ field: 'customer' }))).toBeTruthy();
    expect(api.post).not.toHaveBeenCalled();
    api.get.mockResolvedValue({
      field_permits: [{ id: 'p1', field_name: 'customer', permit: 'link_unreadable' }],
    });
    await confirm(m['fields.linkPermit.give']());
    await waitFor(() => expect(screen.getByText(m['fields.linkPermit.badge']())).toBeTruthy());
    expect(api.post).toHaveBeenCalledWith('/api/admin/field-permits', {
      collection_name: 'orders',
      field_name: 'customer',
      permit: 'link_unreadable',
    });
    expect(button('customer')!.getAttribute('aria-pressed')).toBe('true');
    expect(button('tags')!.getAttribute('aria-pressed')).toBe('false');

    api.get.mockResolvedValue({ field_permits: [] });
    await fireEvent.click(button('customer')!);
    await confirm(m['fields.linkPermit.take']());
    await waitFor(() => expect(screen.queryByText(m['fields.linkPermit.badge']())).toBeNull());
    expect(api.delete).toHaveBeenCalledWith('/api/admin/field-permits/p1');
  });

  it('is not offered to who may not give it', async () => {
    api.get.mockRejectedValue(new Error('Forbidden'));
    open();
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    expect(button('customer')).toBeNull();
  });
});

describe('CollectionSchemaPanel: the file a record opens (ADR 0106)', () => {
  const files = {
    ownerExtension: 'storage/cloud',
    customFields: [
      { ...field('doc', 'file'), ownsFile: true },
      field('scan', 'file'),
      field('customer', 'm2o'),
    ],
  };
  const opener = (name: string) =>
    screen.queryByRole('button', { name: `${m['fields.filePermit']()}: ${name}` });

  it('is offered only where the record owns the file, and warns before it opens', async () => {
    open(files);
    await waitFor(() => expect(opener('doc')).toBeTruthy());
    expect(opener('scan')).toBeNull();
    expect(opener('customer')).toBeNull();
    expect(button('doc')).toBeNull();

    await fireEvent.click(opener('doc')!);
    expect(screen.getByText(m['fields.filePermit.giveMsg']({ field: 'doc' }))).toBeTruthy();
    expect(api.post).not.toHaveBeenCalled();
    api.get.mockResolvedValue({
      field_permits: [{ id: 'p2', field_name: 'doc', permit: 'open_file' }],
    });
    await confirm(m['fields.filePermit.give']());
    await waitFor(() => expect(screen.getByText(m['fields.filePermit.badge']())).toBeTruthy());
    expect(api.post).toHaveBeenCalledWith('/api/admin/field-permits', {
      collection_name: 'orders',
      field_name: 'doc',
      permit: 'open_file',
    });

    await fireEvent.click(opener('doc')!);
    await confirm(m['fields.filePermit.take']());
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith('/api/admin/field-permits/p2'));
  });
});
