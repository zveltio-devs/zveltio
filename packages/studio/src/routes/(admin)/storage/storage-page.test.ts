import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The checkboxes on the file cards selected files and nothing else.
 *
 * `bulkDelete` existed and was never called from anywhere in the markup, so an
 * operator could tick thirty files and find no button to act on them. The
 * selection now has an action, and — unlike the single-file delete, which did
 * ask — that action asks before removing anything.
 *
 * A failed load is the second half: the `catch` set `files = []` and fell
 * through to the empty state, so a 403 or a storage driver that was down read
 * as "no files have ever been uploaded".
 */
const { get, del, post, patch } = vi.hoisted(() => ({
  get: vi.fn(
    async (_path: string): Promise<unknown> => ({
      folders: [
        { id: 'd1', name: 'Contracts', parent_id: null },
        { id: 'd2', name: 'Signed', parent_id: 'd1' },
      ],
      url: '/signed',
      files: [
        {
          id: 'f1',
          original_name: 'a.png',
          mimetype: 'image/png',
          size: '10',
          url: '/a',
          storage_path: 'uploads/a.png',
          visibility: 'personal',
          created_at: '2026-01-01',
        },
        {
          id: 'f2',
          original_name: 'b.pdf',
          mimetype: 'application/pdf',
          size: '2048',
          url: '/b',
          storage_path: 'public/b.pdf',
          visibility: 'tenant',
          created_at: '2026-01-01',
        },
      ],
    }),
  ),
  del: vi.fn(async (_path: string) => ({})),
  post: vi.fn(async (_path: string, _body: unknown) => ({})),
  patch: vi.fn(async (_path: string, _body: unknown) => ({})),
}));

vi.mock('#lib/api.js', () => ({ api: { get, delete: del, post, patch, fetch: vi.fn() } }));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('#lib/clipboard.js', () => ({ copyText: vi.fn(async () => true) }));

import { copyText } from '#lib/clipboard.js';
import Page from './+page.svelte';

const answer = get.getMockImplementation()!;
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  get.mockReset();
  get.mockImplementation(answer);
});

describe('storage — selection', () => {
  it('asks before deleting the selected files, and deletes them on confirm', async () => {
    const { container } = render(Page);
    await waitFor(() => expect(document.body.textContent).toContain('a.png'));

    const boxes = [...container.querySelectorAll('input[type="checkbox"]')] as HTMLInputElement[];
    expect(boxes).toHaveLength(2);
    for (const b of boxes) b.click();

    // The selection bar's button, not a card's — the cards carry `btn-xs`.
    const bulk = await waitFor(() => {
      const b = container.querySelector('button.btn-error.btn-sm');
      if (!b) throw new Error('no bulk delete button');
      return b as HTMLButtonElement;
    });
    bulk.click();

    // The confirmation is up and nothing has been deleted yet.
    await waitFor(() => expect(document.body.textContent).toMatch(/2/));
    expect(del).not.toHaveBeenCalled();

    const confirm = [...document.querySelectorAll('.modal button, dialog button')].find((b) =>
      /delete|șterge/i.test(b.textContent ?? ''),
    ) as HTMLButtonElement;
    confirm.click();

    await waitFor(() => expect(del).toHaveBeenCalledTimes(2));
  });

  it('says the load failed instead of showing the empty state', async () => {
    get.mockImplementation(async (path) => {
      if (path.startsWith('/api/storage?')) throw new Error('Admin access required');
      return {};
    });
    render(Page);
    await waitFor(() => expect(document.body.textContent).toContain('Admin access required'));
    expect(document.body.textContent).not.toMatch(/no files yet/i);
  });
});

/**
 * The screen read `mime_type`, a field the engine never sent, so the first
 * uploaded file replaced the whole screen with an error; this file's own
 * fixture carried the invented name. The rows here are as `GET /api/storage`
 * answers them: `mimetype`, which may be null, and the size as a string.
 */
describe('storage: the files as the engine answers them', () => {
  it('draws a file of every type, and sorts them into images and documents', async () => {
    const row = { size: '5', url: '/x', storage_path: 'uploads/x', created_at: '2026-01-01' };
    get.mockResolvedValue({
      files: [
        { ...row, id: 'f1', original_name: 'photo.png', mimetype: 'image/png' },
        { ...row, id: 'f2', original_name: 'sheet.pdf', mimetype: 'application/pdf', size: '2048' },
        { ...row, id: 'f3', original_name: 'unknown', mimetype: null as unknown as string },
      ],
    });
    const { container, getByText } = render(Page);
    await waitFor(() => expect(document.body.textContent).toContain('unknown'));
    expect(container.querySelector('img[alt="photo.png"]')).toBeTruthy();
    expect(document.body.textContent).toContain('2.0 KB');

    getByText('Images').click();
    await waitFor(() => expect(document.body.textContent).not.toContain('sheet.pdf'));
    expect(document.body.textContent).toContain('photo.png');
  });
});

/** Only the first 50 files of the top level were listed, and no folder was shown at all. */
describe('storage: folders and pages', () => {
  it('opens a folder in a folder, and makes, renames and deletes one', async () => {
    const { getByRole, findByRole, getByLabelText } = render(Page);
    await fireEvent.click(await findByRole('button', { name: 'Contracts' }));
    await waitFor(() =>
      expect(get).toHaveBeenCalledWith('/api/storage?limit=100&page=1&folder_id=d1'),
    );
    expect(getByRole('navigation', { name: 'Folders' }).textContent).toContain('Contracts');

    await fireEvent.click(getByRole('button', { name: 'New folder' }));
    await fireEvent.input(getByLabelText('Folder name'), { target: { value: ' Drafts ' } });
    await fireEvent.click(getByRole('button', { name: 'Save' }));
    expect(post).toHaveBeenCalledWith('/api/storage/folders', { name: 'Drafts', parent_id: 'd1' });

    await fireEvent.click(await findByRole('button', { name: 'Rename or move Signed' }));
    await fireEvent.input(getByLabelText('Folder name'), { target: { value: 'Closed' } });
    await fireEvent.click(getByRole('button', { name: 'Save' }));
    expect(patch).toHaveBeenCalledWith('/api/storage/folders/d2', { name: 'Closed' });

    await fireEvent.click(await findByRole('button', { name: 'Rename or move Signed' }));
    const into = getByLabelText('Folder') as HTMLSelectElement;
    // Never into itself.
    expect([...into.options].map((o) => o.textContent)).toEqual(['No folder', 'Contracts']);
    await fireEvent.change(into, { target: { value: '' } });
    await fireEvent.click(getByRole('button', { name: 'Save' }));
    expect(patch).toHaveBeenCalledWith('/api/storage/folders/d2', {
      name: 'Signed',
      parent_id: null,
    });

    await fireEvent.click(await findByRole('button', { name: 'Delete Signed' }));
    expect(del).not.toHaveBeenCalled();
    await fireEvent.click(getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(del).toHaveBeenCalledWith('/api/storage/folders/d2'));
  });

  it('reads the files after the first page', async () => {
    const page = (from: number, n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `p${from + i}`,
        original_name: `n${from + i}.txt`,
        mimetype: 'text/plain',
        size: '1',
        url: '',
        storage_path: 'uploads/n',
        visibility: 'personal',
        created_at: '2026-01-01',
      }));
    get.mockImplementation(async (path) => ({
      folders: [],
      files: path.includes('page=2') ? page(99, 5) : page(0, 100),
    }));
    // By text: a query by role reads the styles of every ancestor of 100 rows, seconds in jsdom.
    const { findByText, container, queryByText } = render(Page);
    await fireEvent.click(await findByText('Show more'));
    await waitFor(() => expect(container.textContent).toContain('n103.txt'));
    expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(104);
    expect(queryByText('Show more')).toBeNull();
  });
});

/** The address stored with a private file ends a day after its upload. */
describe('storage: who sees a file, and its address', () => {
  it('signs the address of a private file, and keeps that of a public one', async () => {
    const { findAllByRole } = render(Page);
    const [ofPrivate, ofPublic] = await findAllByRole('button', { name: 'Copy URL' });
    await fireEvent.click(ofPrivate!);
    await waitFor(() => expect(copyText).toHaveBeenLastCalledWith('/signed'));
    expect(get).toHaveBeenCalledWith('/api/storage/f1/signed-url');
    await fireEvent.click(ofPublic!);
    await waitFor(() => expect(copyText).toHaveBeenLastCalledWith('/b'));
  });

  it('shows a private file to the organization, and offers no such change on a public one', async () => {
    const { findByRole, getByText } = render(Page);
    await fireEvent.click(await findByRole('button', { name: 'Only its owner sees it' }));
    expect(patch).toHaveBeenCalledWith('/api/storage/f1', { visibility: 'tenant' });
    await findByRole('button', { name: 'Everyone in the organization sees it' });
    expect(getByText('Anyone with the address sees it').closest('button')).toBeNull();
  });
});

describe('storage: renaming and moving', () => {
  it('renames a file without its ending, and sends only what changed', async () => {
    const page = render(Page);
    await fireEvent.click(await page.findByRole('button', { name: 'Rename or move a.png' }));
    const dialog = await page.findByRole('dialog');
    await waitFor(() =>
      expect([...dialog.querySelectorAll('option')].map((o) => o.textContent)).toEqual([
        'No folder',
        'Contracts',
        'Contracts / Signed',
      ]),
    );
    const name = dialog.querySelector('input')!;
    expect(name.value).toBe('a');
    await fireEvent.input(name, { target: { value: 'logo' } });
    await fireEvent.submit(dialog.querySelector('form')!);
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith('/api/storage/f1', { original_name: 'logo.png' }),
    );
  });

  it('moves the selected files into a folder', async () => {
    const page = render(Page);
    await fireEvent.click(await page.findByRole('checkbox', { name: 'a.png' }));
    await fireEvent.click(page.getByRole('checkbox', { name: 'b.pdf' }));
    await fireEvent.click(page.getByRole('button', { name: 'Move' }));
    const dialog = await page.findByRole('dialog');
    await waitFor(() => expect(dialog.querySelectorAll('option')).toHaveLength(3));
    await fireEvent.change(dialog.querySelector('select')!, { target: { value: 'd2' } });
    await fireEvent.submit(dialog.querySelector('form')!);
    await waitFor(() =>
      expect(patch.mock.calls).toEqual([
        ['/api/storage/f1', { folder_id: 'd2' }],
        ['/api/storage/f2', { folder_id: 'd2' }],
      ]),
    );
  });
});
