/**
 * The engine refuses a session without the second factor it demands on every
 * request (ADR 0087); the App leaves for the page that asks for it, once.
 */
import { describe, expect, it, vi } from 'vitest';
import { watchSecondFactor } from './second-factor';

function win(path: string, status: number, body: unknown) {
  const url = new URL(path, 'http://app.test');
  const assign = vi.fn();
  const w = {
    fetch: vi.fn(async () => Response.json(body, { status })),
    location: { pathname: url.pathname, search: url.search, href: url.href, assign },
  };
  watchSecondFactor(w as never);
  return { w, assign };
}

const REFUSED = { code: 'second_factor_required' };

describe('watchSecondFactor', () => {
  it('leaves, with the way back, and answers no caller', async () => {
    const { w, assign } = win('/app/data/orders?page=2', 403, REFUSED);
    const settled = vi.fn();
    void w.fetch().then(settled, settled);
    await vi.waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(assign).toHaveBeenCalledWith(
      '/auth/second-factor?returnTo=%2Fapp%2Fdata%2Forders%3Fpage%3D2',
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).not.toHaveBeenCalled();
  });

  it('from the sign-in page, goes on to where that one was going', async () => {
    const { w, assign } = win('/auth/login?returnTo=%2Fapp%2Faccount', 403, {
      code: 'second_factor_enrollment_required',
    });
    void w.fetch();
    await vi.waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(assign).toHaveBeenCalledWith('/auth/second-factor?returnTo=%2Fapp%2Faccount');
  });

  it('does not loop on the page itself, and leaves other refusals alone', async () => {
    const own = win('/auth/second-factor', 403, REFUSED);
    expect((await own.w.fetch()).status).toBe(403);
    const other = win('/app', 403, { code: 'permission_required' });
    // The body is still the caller's to read.
    expect(await (await other.w.fetch()).json()).toEqual({ code: 'permission_required' });
    expect(own.assign).not.toHaveBeenCalled();
    expect(other.assign).not.toHaveBeenCalled();
  });
});
