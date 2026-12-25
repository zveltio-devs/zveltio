import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

const openFile = vi.fn(async (_id: string) => {});
vi.mock('@zveltio/ui/view/engine', async (orig) => ({
  ...(await orig<typeof import('@zveltio/ui/view/engine')>()),
  openFile: (id: string) => openFile(id),
}));

import './host.js';

afterEach(cleanup);

describe('ViewFiles', () => {
  it('opening a shown file does not also click the row around it', async () => {
    const { default: ViewFiles } = await import('@zveltio/ui/view/ViewFiles.svelte');
    const row = vi.fn();
    const { getByText } = render(ViewFiles, {
      value: { id: 'f1', name: 'invoice.pdf', size: 1, type: 'application/pdf' },
    });
    // Svelte delegates `onclick` to the mount root, so a row's handler hears a
    // click above the root, the way ViewList's card and row do in the page.
    document.body.addEventListener('click', row);
    await fireEvent.click(getByText('invoice.pdf'));
    expect(openFile).toHaveBeenCalledWith('f1');
    expect(row).not.toHaveBeenCalled();
    document.body.removeEventListener('click', row);
  }, 60_000);

  it('an image field offers the images stored before, not the other files', async () => {
    const { api } = await import('#lib/api.js');
    const row = (id: string, original_name: string, mimetype: string) => ({
      id,
      original_name,
      size: 1,
      mimetype,
    });
    const get = vi.spyOn(api, 'get').mockImplementation((async (path: string) =>
      path === '/api/storage/folders'
        ? { folders: [] }
        : {
            files: [row('f1', 'a.pdf', 'application/pdf'), row('f2', 'b.png', 'image/png')],
          }) as never);
    const { default: ViewFiles } = await import('@zveltio/ui/view/ViewFiles.svelte');
    const onchange = vi.fn();
    const { getByRole, findByRole, queryByRole } = render(ViewFiles, {
      value: null,
      accept: 'image/*',
      onchange,
    });
    await fireEvent.click(getByRole('button', { name: 'Choose a stored file' }));
    await fireEvent.click(await findByRole('button', { name: 'b.png' }));
    expect(onchange).toHaveBeenCalledWith({ id: 'f2', name: 'b.png', size: 1, type: 'image/png' });
    // One file is what the field holds: the list closes.
    expect(queryByRole('button', { name: 'a.pdf' })).toBeNull();
    expect(
      getByRole('button', { name: 'Choose a stored file' }).getAttribute('aria-expanded'),
    ).toBe('false');
    get.mockRestore();
  });
});
