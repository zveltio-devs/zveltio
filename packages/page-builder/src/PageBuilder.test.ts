/**
 * The site frame in the editor (ADR 0078 slice c): the page is drawn inside
 * its site's header and footer, a click on either opens its panel, and Save
 * writes what the panels changed through the data API, keeping one default
 * layout per site.
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PageBuilderHost } from './host.js';
import PageBuilder from './PageBuilder.svelte';

afterEach(cleanup);

// Every message reads as its own key.
const m = new Proxy({}, { get: (_, key) => () => String(key) }) as PageBuilderHost['m'];

const PAGE = {
  id: 'p1',
  title: 'About',
  slug: 'about',
  site_id: 's1',
  layout_id: null,
  blocks: [{ id: 'b1', type: 'spacer', content: { height: 8 } }],
};
const SITE = {
  id: 's1',
  name: 'main',
  site_name: 'Acme',
  header: { arrangement: 'inline', mobile: 'burger' },
  footer: {},
};
// B first: Save must still clear A before it sets B.
const LAYOUTS = [
  {
    id: 'lb',
    site_id: 's1',
    name: 'B',
    is_default: false,
    width: 'wide',
    sidebar: 'left',
    show_header: true,
  },
  {
    id: 'la',
    site_id: 's1',
    name: 'A',
    is_default: true,
    width: 'inherit',
    sidebar: 'none',
    show_header: true,
  },
];
const SECTION_ID = '5d6b7c1e-0000-4000-8000-000000000001';
const SECTIONS = [
  {
    id: SECTION_ID,
    site_id: 's1',
    name: 'Offer',
    blocks: [{ id: 'sb', type: 'heading', content: { text: 'Half price' } }],
  },
];
const MENUS = [{ menu_key: 'main', items: [{ label: 'Contact', slug: 'contact' }] }];

function setup(page: Record<string, unknown> = PAGE, site: Record<string, unknown> = {}) {
  const patch = vi.fn(async (_path: string, _body: unknown) => ({}));
  const post = vi.fn(async (path: string, body: Record<string, unknown>) =>
    path.endsWith('/actions/saveSection')
      ? { result: { id: '5d6b7c1e-0000-4000-8000-000000000002', ...body } }
      : { id: 'lnew', ...body },
  );
  const get = vi.fn(async (path: string) => {
    if (path === '/api/data/pages/p1') return structuredClone(page);
    if (path === '/api/data/page_sites/s1') return structuredClone({ ...SITE, ...site });
    if (path.startsWith('/api/data/page_layouts?')) return { records: structuredClone(LAYOUTS) };
    if (path.startsWith('/api/data/page_sections?')) return { records: structuredClone(SECTIONS) };
    if (path.startsWith('/api/data/page_menus?')) return { records: structuredClone(MENUS) };
    if (path === '/api/settings/public') return { theme: { colors: { primary: '#222222' } } };
    return {};
  });
  const error = vi.fn();
  const host = {
    m,
    api: { get, patch, post },
    notify: { success: vi.fn(), error },
    backHref: '/pages',
  } as unknown as PageBuilderHost;
  let unsaved = false;
  const r = render(PageBuilder, {
    props: {
      pageId: 'p1',
      host,
      get unsaved() {
        return unsaved;
      },
      set unsaved(v: boolean) {
        unsaved = v;
      },
    },
  });
  const save = () =>
    fireEvent.click(r.container.querySelector<HTMLButtonElement>('button.btn-primary')!);
  return { ...r, get, patch, post, error, save, unsaved: () => unsaved };
}

const frameEl = (c: HTMLElement, part: string) =>
  c.querySelector<HTMLElement>(`[data-frame="${part}"]`);

describe('the theme on the canvas', () => {
  const canvas = (c: HTMLElement) => c.querySelector<HTMLElement>('[data-testid="canvas-theme"]');
  const color = (c: HTMLElement) => canvas(c)?.style.getPropertyValue('--color-primary');

  it('is the site’s own theme when it has one, else the tenant’s', async () => {
    const own = setup(PAGE, { theme: { colors: { primary: '#111111' } } });
    await waitFor(() => expect(color(own.container)).toBe('#111111'));
    cleanup();
    const tenant = setup(PAGE);
    await waitFor(() => expect(color(tenant.container)).toBe('#222222'));
  });
});

describe('the site frame in the editor', () => {
  it('draws the page in its site’s header and footer, and a click opens that part’s panel', async () => {
    const { container } = setup();
    await waitFor(() => expect(frameEl(container, 'header')).not.toBeNull());
    expect(frameEl(container, 'header')!.textContent).toContain('Contact');
    expect(frameEl(container, 'footer')!.textContent).toContain('Acme');

    // A menu link in the frame opens the panel; it does not navigate.
    const link = frameEl(container, 'header')!.querySelector('a')!;
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    await waitFor(() => expect(container.querySelector('[data-panel="header"]')).not.toBeNull());

    await fireEvent.click(frameEl(container, 'footer')!);
    await waitFor(() => expect(container.querySelector('[data-panel="footer"]')).not.toBeNull());
  });

  it('Save writes the header the panel changed, with the four phone choices', async () => {
    const { container, patch, save } = setup();
    await waitFor(() => expect(frameEl(container, 'header')).not.toBeNull());
    await fireEvent.click(frameEl(container, 'header')!);
    const mobile = await waitFor(() => container.querySelector<HTMLSelectElement>('#fh-mobile')!);
    expect([...mobile.options].map((o) => o.value)).toEqual([
      'same',
      'compact',
      'burger',
      'hidden',
    ]);
    await fireEvent.change(mobile, { target: { value: 'compact' } });
    await fireEvent.change(container.querySelector('#fh-arrangement')!, {
      target: { value: 'centered' },
    });

    await save();
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith('/api/data/pages/p1', { blocks: PAGE.blocks }),
    );
    expect(patch).toHaveBeenCalledWith('/api/data/page_sites/s1', {
      header: {
        arrangement: 'centered',
        width: 'normal',
        logo: true,
        menu: true,
        sticky: true,
        mobile: 'compact',
        cta: null,
      },
      footer: { arrangement: 'inline', width: 'normal', logo: false, menu: true },
    });
  });

  it('a call to action is kept only once the rule would take it', async () => {
    const { container, patch, save } = setup();
    await waitFor(() => expect(frameEl(container, 'header')).not.toBeNull());
    await fireEvent.click(frameEl(container, 'header')!);
    const label = await waitFor(() => container.querySelector<HTMLInputElement>('#fh-cta-label')!);
    const url = container.querySelector<HTMLInputElement>('#fh-cta-url')!;
    await fireEvent.input(label, { target: { value: 'Call us' } });
    await fireEvent.input(url, { target: { value: 'javascript:alert(1)' } });
    expect(container.querySelector('[data-panel="header"] [role="status"]')).not.toBeNull();
    await fireEvent.input(url, { target: { value: 'tel:+40700000000' } });
    expect(container.querySelector('[data-panel="header"] [role="status"]')).toBeNull();

    await save();
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith(
        '/api/data/page_sites/s1',
        expect.objectContaining({
          header: expect.objectContaining({ cta: { label: 'Call us', url: 'tel:+40700000000' } }),
        }),
      ),
    );
  });

  it('a layout made the default clears the other, cleared first; the page names its layout', async () => {
    const { container, patch, save } = setup();
    await waitFor(() => expect(frameEl(container, 'header')).not.toBeNull());
    await fireEvent.click(
      container.querySelector('[aria-label="pageBuilder.frameSite"] [role="tab"]:nth-child(3)')!,
    );
    const pick = await waitFor(() => container.querySelector<HTMLSelectElement>('#fl-page')!);
    await fireEvent.change(pick, { target: { value: 'lb' } });
    // The canvas draws B: its sidebar holds the main menu.
    await waitFor(() => expect(frameEl(container, 'sidebar')).not.toBeNull());
    const isDefault = container.querySelector<HTMLInputElement>(
      '[data-panel="layout"] input[type="checkbox"]',
    )!;
    await fireEvent.change(isDefault, { target: { checked: true } });

    await save();
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith('/api/data/pages/p1', {
        blocks: PAGE.blocks,
        layout_id: 'lb',
      }),
    );
    const layoutWrites = patch.mock.calls.filter((c) =>
      String(c[0]).startsWith('/api/data/page_layouts/'),
    );
    expect(layoutWrites.map((c) => [c[0], (c[1] as { is_default: boolean }).is_default])).toEqual([
      ['/api/data/page_layouts/la', false],
      ['/api/data/page_layouts/lb', true],
    ]);
    // The site's header was not touched, so it is not written.
    expect(patch.mock.calls.some((c) => c[0] === '/api/data/page_sites/s1')).toBe(false);
  });

  it('Add layout creates one for the site, with a free name, and the page takes it', async () => {
    const { container, post, patch, save } = setup();
    await waitFor(() => expect(frameEl(container, 'header')).not.toBeNull());
    await fireEvent.click(
      container.querySelector('[aria-label="pageBuilder.frameSite"] [role="tab"]:nth-child(3)')!,
    );
    const add = await waitFor(
      () => container.querySelector<HTMLButtonElement>('[data-panel="layout"] button')!,
    );
    await fireEvent.click(add);
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/api/data/page_layouts', {
        site_id: 's1',
        name: 'pageBuilder.frameNewLayout',
        is_default: false,
      }),
    );
    await save();
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith('/api/data/pages/p1', {
        blocks: PAGE.blocks,
        layout_id: 'lnew',
      }),
    );
  });

  it('a page of no site has no frame and no frame panels', async () => {
    const { container, get, findByText } = setup({ ...PAGE, site_id: null });
    await findByText('About');
    expect(frameEl(container, 'header')).toBeNull();
    expect(container.querySelector('[aria-label="pageBuilder.frameSite"]')).toBeNull();
    expect(get.mock.calls.some((c) => String(c[0]).includes('page_sites'))).toBe(false);
  });
});

describe('unsaved changes', () => {
  const undo = (c: HTMLElement) => c.querySelector('[aria-label="pageBuilder.undo"]')!;

  it('an edited block is unsaved until it is saved or undone', async () => {
    const { container, save, patch, unsaved } = setup();
    await waitFor(() => expect(frameEl(container, 'header')).not.toBeNull());
    expect(unsaved()).toBe(false);

    const add = () =>
      fireEvent.click(container.querySelector('button[title="pageBuilder.blockHint.divider"]')!);
    await add();
    expect(unsaved()).toBe(true);
    await fireEvent.click(undo(container));
    expect(unsaved()).toBe(false);

    await add();
    await save();
    await waitFor(() => expect(patch).toHaveBeenCalled());
    await waitFor(() => expect(unsaved()).toBe(false));
  });

  it('a refused save leaves the change unsaved', async () => {
    const { container, save, patch, error, unsaved } = setup();
    await waitFor(() => expect(frameEl(container, 'header')).not.toBeNull());
    patch.mockRejectedValue(new Error('no'));
    await fireEvent.click(
      container.querySelector('button[title="pageBuilder.blockHint.divider"]')!,
    );
    await save();
    await waitFor(() => expect(error).toHaveBeenCalledWith('no'));
    expect(unsaved()).toBe(true);
  });

  it('a changed header is unsaved too', async () => {
    const { container, save, patch, unsaved } = setup();
    await waitFor(() => expect(frameEl(container, 'header')).not.toBeNull());
    await fireEvent.click(frameEl(container, 'header')!);
    const mobile = await waitFor(() => container.querySelector<HTMLSelectElement>('#fh-mobile')!);
    await fireEvent.change(mobile, { target: { value: 'compact' } });
    await waitFor(() => expect(unsaved()).toBe(true));
    await save();
    await waitFor(() => expect(patch).toHaveBeenCalled());
    await waitFor(() => expect(unsaved()).toBe(false));
  });
});

describe('reusable sections (ADR 0078 slice d)', () => {
  const REF = { id: 'ref', type: 'section', content: { section_id: SECTION_ID }, col_span: 6 };
  const SAVE = '/ext/content/pages/actions/saveSection';
  const blockEl = (c: HTMLElement, i = 0) =>
    c.querySelectorAll<HTMLElement>('[role="button"][tabindex="0"]')[i]!;
  const button = (c: HTMLElement, text: string) =>
    [...c.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!;
  const pageBlocks = (patch: { mock: { calls: unknown[][] } }) =>
    (
      patch.mock.calls.filter((c) => c[0] === '/api/data/pages/p1').at(-1)![1] as {
        blocks: Array<Record<string, unknown>>;
      }
    ).blocks;

  it('saves a block as a section and leaves a reference in its place and width', async () => {
    const block = { id: 'b1', type: 'spacer', content: { height: 8 }, col_span: 6 };
    const { container, post, patch, save } = setup({ ...PAGE, blocks: [block] });
    await waitFor(() => expect(frameEl(container, 'header')).not.toBeNull());
    await fireEvent.click(blockEl(container));
    const name = container.querySelector<HTMLInputElement>('[data-panel="section"] input')!;
    await fireEvent.input(name, { target: { value: ' Footer strip ' } });
    await fireEvent.submit(name.form!);
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(SAVE, {
        site_id: 's1',
        name: 'Footer strip',
        blocks: [{ id: 'b1', type: 'spacer', content: { height: 8 } }],
      }),
    );
    await save();
    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(pageBlocks(patch)).toEqual([
      {
        id: expect.any(String),
        type: 'section',
        content: { section_id: '5d6b7c1e-0000-4000-8000-000000000002' },
        col_span: 6,
      },
    ]);
  });

  it('a refused section leaves the block where it was', async () => {
    const { container, post, error, unsaved } = setup();
    await waitFor(() => expect(frameEl(container, 'header')).not.toBeNull());
    await fireEvent.click(blockEl(container));
    post.mockRejectedValue(new Error('no'));
    const name = container.querySelector<HTMLInputElement>('[data-panel="section"] input')!;
    await fireEvent.input(name, { target: { value: 'X' } });
    await fireEvent.submit(name.form!);
    await waitFor(() => expect(error).toHaveBeenCalledWith('no'));
    expect(unsaved()).toBe(false);
  });

  it('is placed from the library, and drawn as it reads now', async () => {
    const { container, patch, save } = setup();
    await waitFor(() => expect(frameEl(container, 'header')).not.toBeNull());
    await fireEvent.click(button(container, 'pageBuilder.sections'));
    await fireEvent.click(button(container, 'Offer'));
    expect(container.textContent).toContain('Half price');
    await save();
    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(pageBlocks(patch)[1]).toMatchObject({
      type: 'section',
      content: { section_id: SECTION_ID },
    });
  });

  it('is edited in place of the page: Save writes the section, not the page', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const { container, post, patch, save, unsaved } = setup({ ...PAGE, blocks: [REF] });
    await waitFor(() => expect(container.textContent).toContain('Half price'));
    await fireEvent.click(blockEl(container));
    await fireEvent.click(button(container, 'pageBuilder.editSection'));
    expect(container.querySelector('[data-testid="editing-section"]')).not.toBeNull();
    // Neither publishing nor another section belongs in a section.
    expect(button(container, 'Publish')).toBeUndefined();
    expect(button(container, 'pageBuilder.sections')).toBeUndefined();

    await fireEvent.click(
      container.querySelector('button[title="pageBuilder.blockHint.divider"]')!,
    );
    expect(unsaved()).toBe(true);
    await save();
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0]).toEqual([
      SAVE,
      {
        id: SECTION_ID,
        name: 'Offer',
        blocks: [SECTIONS[0]!.blocks[0], expect.objectContaining({ type: 'divider' })],
      },
    ]);
    expect(patch).not.toHaveBeenCalled();
    await waitFor(() => expect(unsaved()).toBe(false));

    await fireEvent.click(button(container, 'pageBuilder.backToPage'));
    expect(confirm).not.toHaveBeenCalled();
    await save();
    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(pageBlocks(patch)).toEqual([REF]);
  });

  it('turned into ordinary blocks, the page holds a copy in its place', async () => {
    const { container, patch, save } = setup({ ...PAGE, blocks: [REF] });
    await waitFor(() => expect(container.textContent).toContain('Half price'));
    await fireEvent.click(blockEl(container));
    await fireEvent.click(button(container, 'pageBuilder.detachSection'));
    await save();
    await waitFor(() => expect(patch).toHaveBeenCalled());
    const [copy] = pageBlocks(patch) as unknown as Array<{
      type: string;
      col_span: number;
      content: { children: Array<{ id: string; content: unknown }> };
    }>;
    expect(copy).toMatchObject({ type: 'container', col_span: 6 });
    expect(copy!.content.children[0]!.content).toEqual({ text: 'Half price' });
    expect(copy!.content.children[0]!.id).not.toBe('sb');
  });

  it('a section that is gone says so', async () => {
    const gone = { ...REF, content: { section_id: '5d6b7c1e-0000-4000-8000-00000000dead' } };
    const { container } = setup({ ...PAGE, blocks: [gone] });
    await waitFor(() => expect(frameEl(container, 'header')).not.toBeNull());
    expect(container.textContent).toContain('pageBuilder.sectionMissing');
  });

  it('a layout puts sections before and after its pages', async () => {
    const { container, patch, save } = setup();
    await waitFor(() => expect(frameEl(container, 'header')).not.toBeNull());
    await fireEvent.click(
      container.querySelector('[aria-label="pageBuilder.frameSite"] [role="tab"]:nth-child(3)')!,
    );
    const add = await waitFor(() => container.querySelector<HTMLSelectElement>('#fl-before')!);
    await fireEvent.change(add, { target: { value: SECTION_ID } });
    await waitFor(() => expect(frameEl(container, 'before')?.textContent).toContain('Half price'));
    await save();
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith(
        '/api/data/page_layouts/la',
        expect.objectContaining({
          sections_before: [
            expect.objectContaining({ type: 'section', content: { section_id: SECTION_ID } }),
          ],
          sections_after: [],
        }),
      ),
    );
  });
});
