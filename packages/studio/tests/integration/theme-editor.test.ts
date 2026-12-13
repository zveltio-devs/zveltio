import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The theme editor, mounted against a live engine (ADR 0076 slice d).
 *
 * Its unit sibling mocks the API, so it cannot notice that the engine refuses
 * what the editor sends: a `dark` palette (`.strict()` schema before #2093) or
 * a palette from one colour whose pairs the engine judges below AA. This saves
 * what the editor makes and reads it back from the engine.
 */
import { api, settingsApi } from '#lib/api.js';
import { toast } from '#lib/stores/toast.svelte.js';
import ThemeEditor from '../../src/lib/components/admin/ThemeEditor.svelte';

let before: unknown;

beforeAll(async () => {
  // A fresh database has no theme setting yet: the GET answers `null`, not 404.
  before = (await api.get<{ value: unknown }>('/api/settings/theme')).value;
});

afterAll(async () => {
  await settingsApi.update('theme', before ?? {}).catch(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('theme editor — against the engine', () => {
  it('saves both palettes made from one colour, and the engine keeps them', async () => {
    render(ThemeEditor);
    const seed = await screen.findByRole('textbox', { name: /^Palette from one colour/ });
    await fireEvent.input(seed, { target: { value: '#0369a1' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Make palettes' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Save theme' }));

    await waitFor(async () => {
      const { value } = await api.get<{
        value: { colors?: Record<string, string>; dark?: { colors?: Record<string, string> } };
      }>('/api/settings/theme');
      expect(Object.keys(value?.dark?.colors ?? {}).length, 'engine lost dark.colors').toBe(
        Object.keys(value?.colors ?? {}).length,
      );
      expect(value?.dark?.colors?.['base-100']).not.toBe(value?.colors?.['base-100']);
    });
  });

  it('every ready-made theme is one the engine accepts', async () => {
    const { readyThemes } = await import('@zveltio/sdk/theme');
    for (const r of readyThemes()) {
      await expect(settingsApi.update('theme', r.theme), r.id).resolves.toBeDefined();
    }
  });

  it('says after the save which advised pair the engine warned about', async () => {
    const warning = vi.spyOn(toast, 'warning');
    const success = vi.spyOn(toast, 'success');
    render(ThemeEditor);
    // base-content on base-200 reads 2.8:1: accepted, with a warning.
    await fireEvent.input(await screen.findByLabelText(/Import a daisyUI theme/), {
      target: {
        value:
          '[data-theme=x]{--color-base-100:#ffffff;--color-base-200:#555555;--color-base-content:#000000}',
      },
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Save theme' }));
    await waitFor(() => expect(warning).toHaveBeenCalledTimes(1));
    expect(warning.mock.calls[0]?.[0]).toContain('base-content on base-200: 2.8');
    expect(success).not.toHaveBeenCalledWith('Settings saved');
    const { value } = await api.get<{ value: { colors?: Record<string, string> } }>(
      '/api/settings/theme',
    );
    expect(value?.colors?.['base-200']).toBe('#555555');
  });
});
