import {
  createNeedsYouAtoms,
  needsYouThreadKey,
  type NeedsYouItem,
} from "@t3tools/client-runtime/state/needs-you";
import { onThreadRequestsResolved } from "@t3tools/client-runtime/state/thread-requests";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "./atom-registry";
import { createNeedsYouDrafts, draftIsResolved } from "./needs-you-drafts";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentShell } from "./shell";
import { environmentThreadShells } from "./threads";

export const needsYou = createNeedsYouAtoms({
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  workflowsLiveAcross: serverEnvironment.workflowsLiveAcross,
  threadShellsAtom: environmentThreadShells.threadShellsAtom,
});

export const needsYouDraftAtom = createNeedsYouDrafts({
  itemsAtom: needsYou.itemsAtom,
  listIsWhole: Atom.family((itemKey: string) => {
    const [kind, environmentId] = JSON.parse(itemKey) as [NeedsYouItem["kind"], EnvironmentId];
    return Atom.make((get) => {
      if (kind === "thread") return get(environmentShell.statusAtom(environmentId)) === "live";
      if (get(environmentPresentations.connectionPhaseAtom(environmentId)) !== "connected") {
        return false;
      }
      const config = get(environmentPresentations.serverConfigsAtom).get(environmentId);
      if (config?.settings.workflowsEnabled !== true) return false;
      const list = AsyncResult.value(
        get(serverEnvironment.workflowsLive({ environmentId, input: {} })),
      );
      return Option.isSome(list) && (list.value.unlisted?.questions ?? 0) === 0;
    });
  }),
});

// A thread can ask something new and never leave the list, so its item can't say that it was answered.
onThreadRequestsResolved(({ environmentId, threadId, pendingRequestIds }) => {
  const draft = needsYouDraftAtom(needsYouThreadKey(environmentId, threadId));
  if (draftIsResolved(appAtomRegistry.get(draft), pendingRequestIds)) {
    appAtomRegistry.set(draft, null);
  }
});
