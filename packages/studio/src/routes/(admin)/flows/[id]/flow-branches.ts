/**
 * The branches of a flow's `condition` step (`true_branch`, `false_branch`:
 * lists of step ids; flow-executor.ts). The steps of the branch that lost are
 * skipped and every other step runs; with no branch named, false ends the run.
 */
export type Branch = 'always' | 'true' | 'false';

interface BranchStep {
  id: string;
  name: string;
  type: string;
  config: Record<string, unknown>;
}

const idsOf = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

/** When `id` runs, as far as this condition decides. */
export function branchOf(condition: BranchStep, id: string): Branch {
  if (idsOf(condition.config.true_branch).includes(id)) return 'true';
  if (idsOf(condition.config.false_branch).includes(id)) return 'false';
  return 'always';
}

/** The condition's config with `id` in that branch and in no other. */
export function withBranch(
  condition: BranchStep,
  id: string,
  branch: Branch,
): Record<string, unknown> {
  const without = (v: unknown) => idsOf(v).filter((x) => x !== id);
  const { true_branch, false_branch, ...rest } = condition.config;
  return {
    ...rest,
    true_branch: [...without(true_branch), ...(branch === 'true' ? [id] : [])],
    false_branch: [...without(false_branch), ...(branch === 'false' ? [id] : [])],
  };
}

/**
 * The steps as they are saved: a branch keeps only steps that come after its
 * condition. The engine fails a run whose condition names a deleted step, or
 * one moved above it.
 */
export function withLaterBranches<S extends BranchStep>(steps: S[]): S[] {
  return steps.map((s, i) => {
    if (s.type !== 'condition') return s;
    const later = new Set(steps.slice(i + 1).map((x) => x.id));
    const config = { ...s.config };
    for (const key of ['true_branch', 'false_branch']) {
      if (key in config) config[key] = idsOf(config[key]).filter((id) => later.has(id));
    }
    return { ...s, config };
  });
}

/** The conditions above step `at` that decide whether it runs. */
export function gatesOf(
  steps: BranchStep[],
  at: number,
): { name: string; branch: 'true' | 'false' }[] {
  const id = steps[at]!.id;
  return steps.slice(0, at).flatMap((s) => {
    const branch = s.type === 'condition' ? branchOf(s, id) : 'always';
    return branch === 'always' ? [] : [{ name: s.name, branch }];
  });
}
