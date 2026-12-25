import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * POST /api/flows takes `trigger: { type, collection?, cron? }`. The page sent
 * `trigger_type` and `trigger_config` instead, so the engine answered 400 and
 * no flow could be created from Studio.
 */
const { post, goto } = vi.hoisted(() => ({
  goto: vi.fn(async () => {}),
  post: vi.fn(async (_path: string, body: Record<string, unknown>) => ({
    flow: { id: 'f1', name: body.name, trigger_type: 'cron', trigger_config: {}, is_active: true },
  })),
}));

vi.mock('$app/navigation', () => ({ goto }));
vi.mock('$app/paths', () => ({ resolve: (p: string) => `/${p}` }));
vi.mock('#lib/api.js', () => ({
  api: { get: vi.fn(async () => ({ flows: [], total: 0, entries: [] })), post },
  collectionsApi: { list: vi.fn(async () => ({ collections: [{ name: 'orders' }] })) },
  heldRoles: vi.fn(async () => ['member']),
  defaultRunAsRole: vi.fn(() => 'member'),
}));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import Page from './+page.svelte';

afterEach(cleanup);

describe('flow create', () => {
  it('sends the trigger the engine expects', async () => {
    const { container, getAllByText } = render(Page);
    await fireEvent.click(getAllByText('Create Flow')[0]);

    const nameInput = await waitFor(() => {
      const el = container.ownerDocument.getElementById('flow-name') as HTMLInputElement | null;
      if (!el) throw new Error('modal not open');
      return el;
    });
    await fireEvent.input(nameInput, { target: { value: 'Nightly' } });
    const select = container.ownerDocument.querySelector(
      'select[id$="-type"]',
    ) as HTMLSelectElement;
    await fireEvent.change(select, { target: { value: 'cron' } });

    const submit = [...container.ownerDocument.querySelectorAll('button.btn-primary')].at(
      -1,
    ) as HTMLButtonElement;
    await fireEvent.click(submit);

    await waitFor(() => expect(post).toHaveBeenCalled());
    const body = post.mock.calls[0][1];
    expect(body.trigger).toEqual({ type: 'cron', cron: '0 * * * *' });
    expect(body).not.toHaveProperty('trigger_type');
    expect(body).not.toHaveProperty('trigger_config');
    // A new flow has no steps; they are added in the editor, which nothing linked to.
    await waitFor(() => expect(goto).toHaveBeenCalledWith('/flows/f1'));
  });

  it('asks for the collection of a data trigger, which never fires without one', async () => {
    const { container, getAllByText } = render(Page);
    await fireEvent.click(getAllByText('Create Flow')[0]);
    const doc = container.ownerDocument;
    await waitFor(() => expect(doc.getElementById('flow-name')).toBeTruthy());
    await fireEvent.input(doc.getElementById('flow-name')!, { target: { value: 'Welcome' } });
    const type = doc.querySelector('select[id$="-type"]') as HTMLSelectElement;
    expect([...type.options].map((o) => o.value)).not.toContain('webhook');
    await fireEvent.change(type, { target: { value: 'on_create' } });

    const submit = [...doc.querySelectorAll('button.btn-primary')].at(-1) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await fireEvent.change(doc.querySelector('select[id$="-collection"]')!, {
      target: { value: 'orders' },
    });
    await waitFor(() => expect(submit.disabled).toBe(false));
    await fireEvent.click(submit);
    await waitFor(() =>
      expect(post.mock.calls.at(-1)?.[1].trigger).toEqual({
        type: 'on_create',
        collection: 'orders',
      }),
    );
  });
});
