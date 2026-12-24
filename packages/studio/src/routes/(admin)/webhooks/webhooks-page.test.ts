import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Editing a webhook used to overwrite its signing secret with the mask.
 *
 * `GET /api/webhooks` masks the secret — the engine never sends the plaintext —
 * and the edit dialog copied that masked value into its form field. Saving
 * after changing only the URL sent `secret: '••••••••'`, which the engine
 * encrypted and stored, so every later delivery was signed with eight bullet
 * characters and every receiver's HMAC check failed. Nothing on screen said so.
 */
const { list, update, deliveries, abandoned, replayAbandoned } = vi.hoisted(() => {
  const delivery = (id: string, over: Record<string, unknown>) => ({
    id,
    payload: { event: 'insert', collection: `orders_${id}` },
    attempt: 1,
    max_attempts: 3,
    status: null,
    response_body: null,
    error: null,
    delivered_at: null,
    created_at: '2026-12-24T10:00:00Z',
    ...over,
  });
  return {
    deliveries: vi.fn(async () => [
      delivery('1', { delivered_at: '2026-12-24T10:00:00Z', status: 200, attempt: 1 }),
      delivery('2', { status: 503, attempt: 2, error: 'HTTP 503' }),
      delivery('3', { attempt: 4, error: 'connection refused' }),
    ]),
    abandoned: vi.fn(async () => [{ webhookId: 'w1' }]),
    replayAbandoned: vi.fn(async () => ({ replayed: 1 })),
    list: vi.fn(async () => [
      {
        id: 'w1',
        name: 'Billing',
        url: 'https://example.com/hook',
        method: 'POST',
        events: ['insert'],
        collections: [],
        active: true,
        secret: '••••••••',
        retry_attempts: 3,
        timeout: 5000,
      },
    ]),
    update: vi.fn(async (_id: string, _data: Record<string, unknown>) => ({})),
  };
});

vi.mock('#lib/api.js', () => ({
  webhooksApi: {
    list,
    update,
    deliveries,
    abandoned,
    replayAbandoned,
    create: vi.fn(),
    delete: vi.fn(),
    test: vi.fn(),
  },
  collectionsApi: { list: vi.fn(async () => ({ collections: [] })) },
  heldRoles: vi.fn(async () => ['member', 'tenant_member']),
  defaultRunAsRole: () => 'tenant_member',
}));
vi.mock('#lib/stores/toast.svelte.js', () => ({
  toast: { error: vi.fn(), success: vi.fn(), undoable: vi.fn() },
}));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/admin/webhooks') } }));
vi.mock('$app/navigation', () => ({ replaceState: vi.fn() }));

import Page from './+page.svelte';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('webhooks — the signing secret', () => {
  it('does not send the mask back when the secret is left alone', async () => {
    const { container } = render(Page);
    await waitFor(() => expect(document.body.textContent).toContain('Billing'));

    const edit = [...container.querySelectorAll('button')].find((b) =>
      /edit/i.test(b.getAttribute('aria-label') ?? ''),
    ) as HTMLButtonElement;
    edit.click();

    const field = await waitFor(() => {
      const el = document.querySelector('#webhook-secret') as HTMLInputElement;
      if (!el) throw new Error('no secret field');
      return el;
    });
    // The field opens EMPTY, not pre-filled with the mask.
    expect(field.value).toBe('');

    const submit = [...document.querySelectorAll('button')].find(
      (b) => b.getAttribute('type') === 'submit',
    ) as HTMLButtonElement;
    submit.click();

    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0][1]).toMatchObject({ secret: undefined });
  });

  it('sends a secret the operator actually typed', async () => {
    const { container } = render(Page);
    await waitFor(() => expect(document.body.textContent).toContain('Billing'));
    (
      [...container.querySelectorAll('button')].find((b) =>
        /edit/i.test(b.getAttribute('aria-label') ?? ''),
      ) as HTMLButtonElement
    ).click();

    const field = await waitFor(() => {
      const el = document.querySelector('#webhook-secret') as HTMLInputElement;
      if (!el) throw new Error('no secret field');
      return el;
    });
    field.value = 'a-new-secret';
    field.dispatchEvent(new Event('input', { bubbles: true }));

    (
      [...document.querySelectorAll('button')].find(
        (b) => b.getAttribute('type') === 'submit',
      ) as HTMLButtonElement
    ).click();

    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0][1]).toMatchObject({ secret: 'a-new-secret' });
  });
});

/**
 * The form offered `data.create`, `collection.create`, `user.login`. A write
 * announces `insert`, `update` or `delete`, and the engine matches the name as
 * it stands: no webhook made here ever fired.
 */
describe('webhooks: the events', () => {
  it('offers the names a write announces, and saves them', async () => {
    const { container } = render(Page);
    await waitFor(() => expect(document.body.textContent).toContain('Billing'));
    (
      [...container.querySelectorAll('button')].find((b) =>
        /edit/i.test(b.getAttribute('aria-label') ?? ''),
      ) as HTMLButtonElement
    ).click();

    const boxes = await waitFor(() => {
      const found = [...document.querySelectorAll<HTMLInputElement>('input.checkbox')];
      expect(found.length).toBe(3);
      return found;
    });
    expect(boxes.map((b) => b.checked)).toEqual([true, false, false]);
    boxes[2]!.click();
    (document.querySelector('button[type="submit"]') as HTMLButtonElement).click();
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0]![1].events).toEqual(['insert', 'delete']);
  });

  it('opens a webhook for every event with every box ticked', async () => {
    const [hook] = await list();
    list.mockResolvedValueOnce([{ ...hook!, events: ['*'] }]);
    const { container } = render(Page);
    await waitFor(() => expect(document.body.textContent).toContain('All events'));
    (
      [...container.querySelectorAll('button')].find((b) =>
        /edit/i.test(b.getAttribute('aria-label') ?? ''),
      ) as HTMLButtonElement
    ).click();
    await waitFor(() => expect(document.querySelectorAll('input.checkbox:checked').length).toBe(3));
  });
});

/** The engine kept every delivery and its error; no screen showed them, so a receiver that was down went unseen. */
describe('webhooks — deliveries', () => {
  it('says what became of each event', async () => {
    const { getByText, getByLabelText } = render(Page);
    await waitFor(() => getByText('Billing'));
    await fireEvent.click(getByLabelText('Deliveries of Billing'));
    const row = (id: string) => getByText(`orders_${id}`).closest('li')?.textContent ?? '';
    await waitFor(() => row('1'));
    expect(row('1')).toContain('Delivered');
    expect(row('2')).toMatch(/Retrying.*HTTP 503/s);
    expect(row('3')).toMatch(/Given up.*connection refused/s);
  });

  it('counts the deliveries given up and sends them again', async () => {
    const { getByText, queryByText } = render(Page);
    await waitFor(() => getByText('Deliveries given up after the last retry: 1'));
    abandoned.mockResolvedValueOnce([]);
    await fireEvent.click(getByText('Send all again'));
    await waitFor(() => expect(queryByText('Send all again')).toBeNull());
    expect(replayAbandoned).toHaveBeenCalledTimes(1);
  });
});
