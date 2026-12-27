import { createNeedsYouAtoms } from "@t3tools/client-runtime/state/needs-you";

import { createNeedsYouDrafts } from "./needs-you-drafts";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentThreadShells } from "./threads";

export const needsYou = createNeedsYouAtoms({
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  workflowsLiveAcross: serverEnvironment.workflowsLiveAcross,
  threadShellsAtom: environmentThreadShells.threadShellsAtom,
});

export const needsYouDraftAtom = createNeedsYouDrafts(needsYou.itemsAtom);
