import { describe, expect, it } from 'vitest';
import { branchOf, gatesOf, withBranch, withLaterBranches } from './flow-branches.js';

const step = (id: string, type = 'webhook', config: Record<string, unknown> = {}) => ({
  id,
  name: id.toUpperCase(),
  type,
  config,
});

describe('the branches of a condition', () => {
  it('puts a step in one branch at a time and keeps the rest of the config', () => {
    let c = step('c', 'condition', { expression: 'true' });
    expect(branchOf(c, 'a')).toBe('always');
    c = { ...c, config: withBranch(c, 'a', 'true') };
    c = { ...c, config: withBranch(c, 'a', 'false') };
    expect(c.config).toEqual({ expression: 'true', true_branch: [], false_branch: ['a'] });
    expect(branchOf(c, 'a')).toBe('false');
    expect(withBranch(c, 'a', 'always').false_branch).toEqual([]);
  });

  it('saves only branches that name a later step: the engine fails a run on any other', () => {
    const c = step('c', 'condition', { true_branch: ['a', 'gone'], false_branch: ['b'] });
    const saved = withLaterBranches([step('a'), c, step('b')]);
    expect(saved[1]!.config).toEqual({ true_branch: [], false_branch: ['b'] });
  });

  it('says which conditions above a step decide whether it runs', () => {
    const c = step('c', 'condition', { true_branch: ['a'], false_branch: ['b'] });
    const steps = [c, step('a'), step('b'), step('d')];
    expect(gatesOf(steps, 1)).toEqual([{ name: 'C', branch: 'true' }]);
    expect(gatesOf(steps, 2)).toEqual([{ name: 'C', branch: 'false' }]);
    expect(gatesOf(steps, 3)).toEqual([]);
  });
});
