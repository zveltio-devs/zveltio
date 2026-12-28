import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '#lib/i18n.svelte.js';
import LanguageSection from './LanguageSection.svelte';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  return i18n.setLocale('en');
});

const answer = (status: number) => {
  const asked = vi.fn(async () => new Response('{}', { status }));
  vi.stubGlobal('fetch', asked);
  return asked;
};

describe('LanguageSection', () => {
  it('names each language in its own words, the unread ones apart', () => {
    answer(200);
    const { container } = render(LanguageSection, { engineUrl: '' });
    const names = (within: string) =>
      [...container.querySelectorAll(within)].map((o) => o.textContent?.trim());
    expect(names('select > option')).toEqual(['English', 'Română']);
    expect(container.querySelector('optgroup')?.label).toBe('Not checked by a person yet');
    expect(names('optgroup option')).toHaveLength(7);
    expect(names('optgroup option')).toContain('Français');
  });

  it('changes the App and tells the engine', async () => {
    const asked = answer(200);
    render(LanguageSection, { engineUrl: '' });
    await fireEvent.change(screen.getByRole('combobox', { name: 'Language' }), {
      target: { value: 'ro' },
    });
    await vi.waitFor(() => expect(i18n.locale).toBe('ro'));
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    const [url, init] = asked.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/auth/update-user');
    expect(init.body).toBe('{"language":"ro"}');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says so when the engine did not take it', async () => {
    answer(500);
    render(LanguageSection, { engineUrl: '' });
    await fireEvent.change(screen.getByRole('combobox'), { target: { value: 'ro' } });
    await vi.waitFor(() => expect(i18n.locale).toBe('ro'));
    expect(await screen.findByRole('alert')).toBeTruthy();
  });
});
