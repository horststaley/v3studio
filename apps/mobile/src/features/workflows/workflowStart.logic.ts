import type { WorkflowRunsSnapshot } from "@t3tools/contracts";

/**
 * The keys one-tap starts go under, one per workflow: a retry after a lost reply, or a second tap,
 * reuses it, so it is the same run; a run that started, or a start the server turned down, retires
 * it, so the next tap starts another.
 */
export function workflowStartKeys(newKey: () => string) {
  const keys = new Map<string, string>();
  return {
    key: (workflow: string) => {
      const held = keys.get(workflow) ?? newKey();
      keys.set(workflow, held);
      return held;
    },
    retire: (workflow: string) => {
      keys.delete(workflow);
    },
  };
}

/** The environments with workflows to start, in the order given. */
export function workflowStartSections<
  Section extends { readonly snapshot: WorkflowRunsSnapshot | null },
>(sections: ReadonlyArray<Section>) {
  return sections.flatMap((section) =>
    section.snapshot !== null && section.snapshot.workflows.length > 0
      ? [{ ...section, workflows: section.snapshot.workflows }]
      : [],
  );
}
