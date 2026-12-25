import { createNeedsYouAtoms } from "@t3tools/client-runtime/state/needs-you";

import { workflowEnvironmentIdsAtom } from "../components/workflows/useWorkflowEnvironmentIds";
import { serverEnvironment } from "./server";
import { environmentThreadShells } from "./threads";

export const needsYou = createNeedsYouAtoms({
  workflowEnvironmentIdsAtom,
  workflowsLiveAcross: serverEnvironment.workflowsLiveAcross,
  threadShellsAtom: environmentThreadShells.quietThreadShellsAtom,
});
