import { workflowsToStart } from "@t3tools/client-runtime/workflows";
import type { WorkflowRunsSnapshot } from "@t3tools/contracts/workflow";

/** The environments with something a person can start, in the order given; one with workflows off has none. */
export function workflowStartSections<
  Section extends { readonly snapshot: WorkflowRunsSnapshot | null; readonly off: boolean },
>(sections: ReadonlyArray<Section>) {
  return sections.flatMap((section) => {
    const workflows =
      section.off || section.snapshot === null ? [] : workflowsToStart(section.snapshot.workflows);
    return workflows.length === 0 ? [] : [{ ...section, workflows }];
  });
}
