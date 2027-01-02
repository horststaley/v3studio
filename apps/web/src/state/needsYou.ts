import { createNeedsYouAtoms } from "@t3tools/client-runtime/state/needs-you";
import {
  createNeedsYouDrafts,
  dropResolvedDrafts,
} from "@t3tools/client-runtime/state/needs-you-drafts";
import { createNeedsYouWalk } from "@t3tools/client-runtime/state/needs-you-walk";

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

export const needsYouDraftAtom = createNeedsYouDrafts({
  itemsAtom: needsYou.itemsAtom,
  listIsWhole: needsYou.listIsWholeAtom,
});
dropResolvedDrafts(appAtomRegistry, needsYouDraftAtom);

export const { walkAtom: needsYouWalkAtom, wordsAtom: needsYouWordsAtom } = createNeedsYouWalk({
  itemsAtom: needsYou.itemsAtom,
  listIsWhole: needsYou.listIsWholeAtom,
  draftAtom: needsYouDraftAtom,
});
