import { createNeedsYouAtoms, type NeedsYouItem } from "@t3tools/client-runtime/state/needs-you";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { createNeedsYouDrafts } from "./needs-you-drafts";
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
