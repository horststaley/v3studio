import type { WorkflowRunsSnapshot } from "@t3tools/contracts";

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
