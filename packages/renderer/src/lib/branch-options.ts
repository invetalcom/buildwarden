const RUN_BRANCH = /-(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{8})$/i;

/** A branch BuildWarden created for a run: it ends in the run's id, or in the start of it. */
export const isRunBranchName = (branch: string): boolean => RUN_BRANCH.test(branch);

/**
 * Branches in the order a picker lists them: the selected one first, so it is always in view, then
 * the branches people named, then the many BuildWarden created for runs.
 */
export const orderBranchNames = (branches: readonly string[], selected?: string | null): string[] => {
  const unique = [...new Set(branches.filter(Boolean))];
  return [
    ...unique.filter((branch) => branch === selected),
    ...unique.filter((branch) => branch !== selected && !isRunBranchName(branch)),
    ...unique.filter((branch) => branch !== selected && isRunBranchName(branch)),
  ];
};

/** Options of a `Select` that lists branches. */
export const branchSelectOptions = (branches: readonly string[], selected?: string | null): Array<{ value: string; label: string }> =>
  orderBranchNames(branches, selected).map((branch) => ({ value: branch, label: branch }));
