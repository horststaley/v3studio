import { createNeedsYouAtoms } from "@t3tools/client-runtime/state/needs-you";
import {
  createNeedsYouDrafts,
  dropResolvedDrafts,
} from "@t3tools/client-runtime/state/needs-you-drafts";
import { createNeedsYouWalk } from "@t3tools/client-runtime/state/needs-you-walk";
import { createUnreadAnswerAtoms } from "@t3tools/client-runtime/state/unread-answers";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentShell } from "./shell";
import { environmentThreadShells } from "./threads";

export const needsYou = createNeedsYouAtoms({
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  workflowsLiveAcross: serverEnvironment.workflowsLiveAcross,
  threadShellsAtom: environmentThreadShells.threadShellsAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  shellStatusAtom: environmentShell.statusAtom,
});

const drafts = createNeedsYouDrafts({
  itemsAtom: needsYou.itemsAtom,
  listIsWhole: needsYou.listIsWholeAtom,
});
export const { draftAtom: needsYouDraftAtom, begunAtom: needsYouBegunAtom } = drafts;
dropResolvedDrafts(appAtomRegistry, drafts);

export const needsYouWalkAtom = createNeedsYouWalk({
  itemsAtom: needsYou.itemsAtom,
  listIsWhole: needsYou.listIsWholeAtom,
  draftAtom: needsYouDraftAtom,
});

export const { answersAtom: unreadAnswersAtom, draftAtom: unreadAnswerDraftAtom } =
  createUnreadAnswerAtoms({ threadShellsAtom: environmentThreadShells.threadShellsAtom });
