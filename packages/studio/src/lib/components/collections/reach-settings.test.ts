import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { m } from '#lib/i18n.svelte.js';
import ReachSettings from './ReachSettings.svelte';

afterEach(cleanup);

const readSelect = () => screen.getByLabelText(m['col.reach.read']()) as HTMLSelectElement;
const writeSelect = () => screen.getByLabelText(m['col.reach.write']()) as HTMLSelectElement;
const saveButton = () => screen.getByRole('button', { name: m['common.save']() });

describe('ReachSettings (ADR 0074)', () => {
  it('member: update reach is held back, no warning, nothing to save', () => {
    render(ReachSettings, { onsave: vi.fn() });
    expect(readSelect().value).toBe('member');
    expect(writeSelect().disabled).toBe(true);
    expect(screen.getByText(m['col.reach.write.needsRead']())).toBeTruthy();
    expect(screen.queryByText(m['col.reach.warn.read']())).toBeNull();
    expect((saveButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it('tree read: warns about reading, unique keys and files, and sends both values', async () => {
    const onsave = vi.fn(async () => {});
    render(ReachSettings, { unownedFileFields: ['scan'], onsave });
    await fireEvent.change(readSelect(), { target: { value: 'tree' } });
    expect(writeSelect().disabled).toBe(false);
    expect(screen.getByText(m['col.reach.warn.read']())).toBeTruthy();
    expect(screen.getByText(m['col.reach.warn.unique']())).toBeTruthy();
    expect(screen.getByText(m['col.reach.warn.files']())).toBeTruthy();
    expect(screen.getByText(m['col.reach.warn.unownedFiles']({ fields: 'scan' }))).toBeTruthy();
    expect(screen.queryByText(m['col.reach.warn.write']())).toBeNull();
    await fireEvent.click(saveButton());
    await waitFor(() =>
      expect(onsave).toHaveBeenCalledWith({ readReach: 'tree', writeReach: 'member' }),
    );
  });

  it('tree update shows its own warning', async () => {
    render(ReachSettings, { readReach: 'tree', onsave: vi.fn() });
    await fireEvent.change(writeSelect(), { target: { value: 'tree' } });
    expect(screen.getByText(m['col.reach.warn.write']())).toBeTruthy();
  });

  it('back to member read takes the update reach back too', async () => {
    const onsave = vi.fn(async () => {});
    render(ReachSettings, { readReach: 'tree', writeReach: 'tree', onsave });
    await fireEvent.change(readSelect(), { target: { value: 'member' } });
    expect(writeSelect().value).toBe('member');
    await fireEvent.click(saveButton());
    await waitFor(() =>
      expect(onsave).toHaveBeenCalledWith({ readReach: 'member', writeReach: 'member' }),
    );
  });

  it('names the unique fields, and the records that repeat a value across units', async () => {
    const loadKeys = vi.fn(async () => [
      {
        fields: ['code'],
        repeated: 1,
        records: [
          { id: 'rec-1', tenant_id: 'u1', tenant_name: 'North' },
          { id: 'rec-2', tenant_id: 'u2', tenant_name: null },
        ],
      },
      { fields: ['serial'], repeated: 0, records: [] },
      { fields: ['tag'], repeated: null, records: [] },
    ]);
    render(ReachSettings, { loadKeys, onsave: vi.fn() });
    expect(loadKeys).not.toHaveBeenCalled();
    await fireEvent.change(readSelect(), { target: { value: 'tree' } });
    await screen.findByText(m['col.reach.keys']({ fields: 'code; serial; tag' }));
    expect(screen.getByText('rec-1').parentElement?.textContent).toContain('North');
    expect(screen.getByText('rec-2').parentElement?.textContent).toContain('u2');
    expect(screen.getByText(m['col.reach.keyUnchecked']({ fields: 'tag' }))).toBeTruthy();
    expect(
      screen.queryByText(m['col.reach.keyRepeats']({ fields: 'serial', count: 0 })),
    ).toBeNull();
  });

  it("shows the engine's refusal", async () => {
    const onsave = vi.fn(async () => {
      throw new Error('unique key "code" already repeats across units');
    });
    render(ReachSettings, { onsave });
    await fireEvent.change(readSelect(), { target: { value: 'tree' } });
    await fireEvent.click(saveButton());
    expect((await screen.findByRole('alert')).textContent).toContain('already repeats');
  });
});
