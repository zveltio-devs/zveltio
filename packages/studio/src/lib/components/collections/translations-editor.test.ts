import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { m } from '#lib/i18n.svelte.js';
import TranslationsEditor from './TranslationsEditor.svelte';

afterEach(cleanup);

describe('TranslationsEditor (ADR 0073)', () => {
  it('sends the edited map, empty texts left out', async () => {
    const onsave = vi.fn(async () => {});
    render(TranslationsEditor, {
      open: true,
      translations: { ro: { displayName: 'Tichete' } },
      onsave,
    });
    const names = await screen.findAllByLabelText(m['col.translations.displayName']());
    await fireEvent.input(names[0], { target: { value: 'Tichete noi' } });
    await fireEvent.click(screen.getByRole('button', { name: m['common.save']() }));
    await waitFor(() =>
      expect(onsave).toHaveBeenCalledWith({ ro: { displayName: 'Tichete noi' } }),
    );
  });
});
