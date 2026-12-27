import { beforeEach, describe, expect, it, vi } from 'vitest';

const forgetWorkspace = vi.fn(async () => {});
const clearLocalData = vi.fn(async () => {});
vi.mock('#lib/offline.js', () => ({ forgetWorkspace }));
vi.mock('#lib/zveltio.js', () => ({ sync: { clearLocalData } }));

const { ownWorkspace } = await import('./workspace-owner');

describe('ownWorkspace', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  it('keeps what is there for the person who left it', async () => {
    await ownWorkspace('a');
    vi.clearAllMocks();
    expect(await ownWorkspace('a')).toBe(false);
    expect(forgetWorkspace).not.toHaveBeenCalled();
    expect(clearLocalData).not.toHaveBeenCalled();
  });

  it('deletes it for anyone else, and when nobody is known', async () => {
    expect(await ownWorkspace('a')).toBe(true);
    expect(await ownWorkspace('b')).toBe(true);
    expect(forgetWorkspace).toHaveBeenCalledTimes(2);
    expect(clearLocalData).toHaveBeenCalledTimes(2);
  });

  it('tries again when the local store could not be emptied', async () => {
    clearLocalData.mockRejectedValueOnce(new Error('refused'));
    await ownWorkspace('b');
    expect(await ownWorkspace('b')).toBe(true);
    expect(await ownWorkspace('b')).toBe(false);
  });
});
