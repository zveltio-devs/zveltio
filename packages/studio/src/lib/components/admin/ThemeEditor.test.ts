import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The theme editor (ADR 0007): a pasted daisyUI theme becomes data and shows in
 * the preview, a value that is not a colour holds Save shut, and a tenant that
 * resets goes back to the instance's theme (`null`), not to daisyUI's defaults.
 * ADR 0076: the dark palette is edited beside the light one, both can come from
 * one colour or a ready-made theme (undone in one click), and a text colour that
 * does not read on its surface shows its ratio and holds Save shut.
 */
const { get, put, update } = vi.hoisted(() => ({
  get: vi.fn(async (url: string): Promise<unknown> => {
    if (url === '/api/settings/theme') return { value: { colors: { primary: '#112233' } } };
    return { theme: null };
  }),
  put: vi.fn(async (_url: string, body: { theme: unknown }) => body),
  update: vi.fn(async (_key: string, _value: unknown) => ({})),
}));
vi.mock('#lib/api.js', () => ({ api: { get, put }, settingsApi: { update } }));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import ThemeEditor from './ThemeEditor.svelte';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const preview = (mode = 'dark') => screen.getByTestId(`theme-preview-${mode}`);
const token = (k: string, mode = 'dark') =>
  preview(mode).style.getPropertyValue(`--color-${k}`).trim();
const saveButton = () => screen.getByRole('button', { name: 'Save theme' }) as HTMLButtonElement;

describe('theme editor', () => {
  it('imports a daisyUI theme into the preview and saves it as data', async () => {
    render(ThemeEditor);
    await waitFor(() => expect(token('primary')).toBe('#112233'));
    await fireEvent.input(screen.getByLabelText(/Import a daisyUI theme/), {
      target: {
        value: `[data-theme=x]{color-scheme:dark;--color-primary:oklch(58% 0.233 277.117);--color-accent:red;background:url(x);--radius-box:0.5rem}`,
      },
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    expect(preview().getAttribute('data-theme')).toBe('dark');
    expect(token('primary')).toBe('oklch(58% 0.233 277.117)');
    expect(token('accent')).toBe('');
    await fireEvent.click(screen.getByRole('button', { name: 'Save theme' }));
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0]).toEqual([
      'theme',
      {
        scheme: 'dark',
        colors: { primary: 'oklch(58% 0.233 277.117)' },
        radius: { box: '0.5rem' },
      },
    ]);
  });

  it('holds Save shut while a colour is not a colour', async () => {
    render(ThemeEditor);
    const primary = await screen.findByRole('textbox', { name: 'primary' });
    await fireEvent.input(primary, { target: { value: 'red;background:url(x)' } });
    expect(saveButton().disabled).toBe(true);
    expect(preview().getAttribute('style') ?? '').not.toContain('url(');
  });

  it('resets a tenant to the instance theme, not to the defaults', async () => {
    render(ThemeEditor);
    const target = await screen.findByLabelText('Applies to');
    await fireEvent.change(target, { target: { value: 'tenant' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Use the instance theme' }));
    await waitFor(() =>
      expect(put).toHaveBeenCalledWith('/api/tenants/current/theme', { theme: null }),
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('makes both palettes from one colour and saves the dark one', async () => {
    render(ThemeEditor);
    const seed = await screen.findByRole('textbox', { name: /^Palette from one colour/ });
    await fireEvent.input(seed, { target: { value: '#0369a1' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Make palettes' }));
    // No forced scheme: one preview per device mode, each colour a light/dark pair.
    expect(token('primary', 'light')).toMatch(/^light-dark\(/);
    expect(preview('dark').getAttribute('data-theme')).toBe('dark');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(saveButton().disabled).toBe(false);
    await fireEvent.click(saveButton());
    await waitFor(() => expect(update).toHaveBeenCalled());
    const saved = update.mock.calls[0]![1] as {
      colors: Record<string, string>;
      dark: { colors: Record<string, string> };
    };
    expect(Object.keys(saved.colors).length).toBeGreaterThanOrEqual(20);
    expect(Object.keys(saved.dark.colors).length).toBeGreaterThanOrEqual(20);
    expect(saved.dark.colors['base-100']).not.toBe(saved.colors['base-100']);
  });

  it('edits the dark palette apart and holds Save shut on a pair that does not read', async () => {
    render(ThemeEditor);
    await screen.findByRole('textbox', { name: 'primary' });
    await fireEvent.click(screen.getByRole('tab', { name: 'Dark' }));
    await fireEvent.input(screen.getByRole('textbox', { name: 'primary' }), {
      target: { value: '#777777' },
    });
    await fireEvent.input(screen.getByRole('textbox', { name: 'primary-content' }), {
      target: { value: '#888888' },
    });
    expect(screen.getByLabelText(/primary-content on primary: 1\.\d:1/)).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('1 text colours');
    expect(saveButton().disabled).toBe(true);
    // The light palette kept its own primary.
    await fireEvent.click(screen.getByRole('tab', { name: 'Light' }));
    expect((screen.getByRole('textbox', { name: 'primary' }) as HTMLInputElement).value).toBe(
      '#112233',
    );
    await fireEvent.input(screen.getByRole('textbox', { name: 'primary-content' }), {
      target: { value: '#ffffff' },
    });
    await fireEvent.click(screen.getByRole('tab', { name: /Dark/ }));
    await fireEvent.input(screen.getByRole('textbox', { name: 'primary-content' }), {
      target: { value: '#000000' },
    });
    expect(saveButton().disabled).toBe(false);
    await fireEvent.click(saveButton());
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0]).toEqual([
      'theme',
      {
        colors: { primary: '#112233', 'primary-content': '#ffffff' },
        dark: { colors: { primary: '#777777', 'primary-content': '#000000' } },
      },
    ]);
  });

  it('applies a ready-made theme and undoes it in one click', async () => {
    render(ThemeEditor);
    await screen.findByRole('textbox', { name: 'primary' });
    await fireEvent.click(screen.getByRole('button', { name: 'Use the forest theme' }));
    expect((screen.getByRole('textbox', { name: 'primary' }) as HTMLInputElement).value).not.toBe(
      '#112233',
    );
    await fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect((screen.getByRole('textbox', { name: 'primary' }) as HTMLInputElement).value).toBe(
      '#112233',
    );
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });
});
