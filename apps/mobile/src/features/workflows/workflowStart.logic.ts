import type { WorkflowRunsSnapshot } from "@t3tools/contracts/workflow";

/** The environments with workflows to start, in the order given; one with workflows off has none. */
export function workflowStartSections<
  Section extends { readonly snapshot: WorkflowRunsSnapshot | null; readonly off: boolean },
>(sections: ReadonlyArray<Section>) {
  return sections.flatMap((section) =>
    !section.off && section.snapshot !== null && section.snapshot.workflows.length > 0
      ? [{ ...section, workflows: section.snapshot.workflows }]
      : [],
  );
}
