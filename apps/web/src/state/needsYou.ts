import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { createNeedsYouAtoms } from "@t3tools/client-runtime/state/needs-you";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentThreadShells } from "./threads";

// Every server the app follows whose last known settings turn workflows on, connected or not: a
// reconnecting server's open questions still wait, so its last list stays until it is back.
const workflowEnvironmentIdsAtom = Atom.make((get) => {
  const configs = get(environmentPresentations.serverConfigsAtom);
  return Array.from(enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))).filter(
    (id) => configs.get(id)?.settings.workflowsEnabled === true,
  );
});

export const needsYou = createNeedsYouAtoms({
  workflowEnvironmentIdsAtom,
  workflowsLiveAcross: serverEnvironment.workflowsLiveAcross,
  // Unfiltered: a thread the tag filter hides from lists still waits on its owner.
  threadShellsAtom: environmentThreadShells.threadShellsAtom,
});
