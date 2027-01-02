import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const own = { subject: 'Reset', body: 'Open {link}' };
let stored: Record<string, unknown> = {};
const updateBulk = vi.fn(async (values: Record<string, unknown>) => {
  stored = { ...stored, ...values };
});
vi.mock('#lib/api.js', () => ({
  api: {
    get: async () => ({
      mails: [
        {
          id: 'reset_password',
          texts: { en: own, ro: { subject: 'Resetare', body: 'Deschide {link}' } },
          placeholders: ['link', 'site'],
          required: ['link'],
        },
      ],
    }),
  },
  settingsApi: {
    getAll: async () => stored,
    updateBulk: (values: Record<string, unknown>) => updateBulk(values),
  },
}));

import AccountMailsPanel from './AccountMailsPanel.svelte';

describe('AccountMailsPanel', () => {
  beforeEach(() => {
    stored = { account_mail_texts: { invitation: { ro: { subject: 'a', body: '{link}' } } } };
    updateBulk.mockClear();
  });

  it('saves one text beside the others, and puts the engine’s own back', async () => {
    render(AccountMailsPanel);
    const subject = (await screen.findByLabelText('Subject')) as HTMLInputElement;
    expect(subject.value).toBe('Reset');
    await fireEvent.input(subject, { target: { value: 'New key' } });
    await fireEvent.click(screen.getByText('Save this text'));
    const saved = { reset_password: { en: { subject: 'New key', body: 'Open {link}' } } };
    await waitFor(() => expect(updateBulk).toHaveBeenCalledTimes(1));
    expect(updateBulk.mock.calls[0]?.[0]).toEqual({
      account_mail_texts: { invitation: { ro: { subject: 'a', body: '{link}' } }, ...saved },
    });

    await fireEvent.click(await screen.findByText('Use the original text'));
    await waitFor(() => expect(updateBulk).toHaveBeenCalledTimes(2));
    expect(updateBulk.mock.calls[1]?.[0]).toEqual({
      account_mail_texts: {
        invitation: { ro: { subject: 'a', body: '{link}' } },
        reset_password: {},
      },
    });
    await waitFor(() => expect(subject.value).toBe('Reset'));
  });
});
