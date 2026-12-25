import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The audit log is two lists: what the engine records about the instance
 * (`/api/admin/audit`) and every write to a record (`/api/revisions`). The page
 * read only the second, through a route that ignores the event, user and date
 * filters it offered, and looked for columns no revision has.
 */
const get = vi.hoisted(() => vi.fn());
vi.mock('#lib/api.js', () => ({ api: { get } }));
vi.mock('#lib/stores/format.svelte.js', () => ({
  fmtDateTime: (v: unknown) => String(v),
  // A tenant two hours ahead of UTC.
  instantOf: (wall: string) => new Date(`${wall}+02:00`).toISOString(),
}));

import Page from './+page.svelte';

const event = (id: string) => ({
  id,
  event_type: 'permission.granted',
  user_id: 'u1',
  user_email: 'ana@example.test',
  resource_type: 'role',
  resource_id: 'manager',
  metadata: { path: '/x' },
  ip: '10.0.0.1',
  created_at: '2026-12-24T10:00:00.000Z',
});
const revision = {
  id: 'r1',
  collection: 'orders',
  record_id: 'a043ac78-9536-4cfc-ae56-342add4c6ba0',
  action: 'update',
  user_id: 'u1',
  user_email: 'ana@example.test',
  created_at: '2026-12-24T10:00:00.000Z',
  data: { title: 'New' },
  delta: { title: 'New' },
};
let events = [event('e1')];
const last = () => new URL(get.mock.calls.at(-1)?.[0], 'http://x');

beforeEach(() => {
  events = [event('e1')];
  get.mockReset();
  get.mockImplementation(async (url: string) =>
    url.startsWith('/api/admin/audit?')
      ? { audit: events }
      : { revisions: [revision], pagination: { total: 60, page: 1, limit: 25 } },
  );
});
afterEach(cleanup);

describe('the audit log', () => {
  it('opens on the system events, and filters them where the engine does', async () => {
    const view = render(Page);
    await view.findByText('Permission granted', { selector: 'td' });
    await fireEvent.change(view.getByLabelText('Event'), { target: { value: 'settings.changed' } });
    await waitFor(() => expect(last().searchParams.get('event_type')).toBe('settings.changed'));
    await fireEvent.input(view.getByLabelText('To'), { target: { value: '2026-12-24' } });
    await fireEvent.change(view.getByLabelText('To'));
    await waitFor(() => expect(last().searchParams.get('to')).toBe('2026-12-24T21:59:59.999Z'));
  });

  it('offers a next page after a full one, as the endpoint sends no total', async () => {
    events = Array.from({ length: 25 }, (_, i) => event(`e${i}`));
    const view = render(Page);
    await fireEvent.click(await view.findByRole('button', { name: '»' }));
    await waitFor(() => expect(last().searchParams.get('page')).toBe('2'));
  });

  it('shows what was done to which fields of a record, and by whom', async () => {
    const view = render(Page);
    await fireEvent.click(view.getByRole('tab', { name: 'Record changes' }));
    await view.findByText('Record updated', { selector: 'span' });
    view.getByText('title');
    expect(last().pathname).toBe('/api/revisions');

    await fireEvent.change(view.getByLabelText('Operation'), { target: { value: 'delete' } });
    await waitFor(() => expect(last().searchParams.get('action')).toBe('delete'));
    await fireEvent.click(await view.findByRole('button', { name: 'ana@example.test' }));
    await waitFor(() => expect(last().searchParams.get('user_id')).toBe('u1'));
    expect(last().searchParams.get('page')).toBe('1');
  });

  it('says that the log could not be read rather than that it is empty', async () => {
    get.mockRejectedValue(new Error('Forbidden'));
    const view = render(Page);
    await view.findByText('Forbidden');
    expect(view.queryByText('No audit entries found')).toBeNull();
  });
});
