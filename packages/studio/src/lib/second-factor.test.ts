import { afterEach, describe, expect, it, vi } from 'vitest';
import { leaveForSecondFactor } from './second-factor';

vi.mock('$app/paths', () => ({ resolve: (p: string) => `/admin/${p}` }));

const assign = vi.fn();
function at(path: string): void {
  const { pathname, search } = new URL(path, 'http://x');
  vi.stubGlobal('location', { pathname, search, assign });
}

describe('leaveForSecondFactor', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    assign.mockClear();
  });

  it('keeps where the person was, query and all', () => {
    at('/admin/cli-sign-in?code=BCDF-GHJK');
    expect(leaveForSecondFactor()).toBe(true);
    expect(assign).toHaveBeenCalledWith(
      '/admin/second-factor?redirect=%2Fadmin%2Fcli-sign-in%3Fcode%3DBCDF-GHJK',
    );
  });

  it('from the sign-in page, goes on to where that one was going', () => {
    at('/admin/login?redirect=%2Fadmin%2Fusers&reason=session_required');
    leaveForSecondFactor();
    expect(assign).toHaveBeenLastCalledWith('/admin/second-factor?redirect=%2Fadmin%2Fusers');
    at('/admin/login');
    leaveForSecondFactor();
    expect(assign).toHaveBeenLastCalledWith('/admin/second-factor');
  });

  it('does not loop on the page itself', () => {
    at('/admin/second-factor?redirect=%2Fadmin%2F');
    expect(leaveForSecondFactor()).toBe(false);
    expect(assign).not.toHaveBeenCalled();
  });
});
