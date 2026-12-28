import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { hasCloudBuildConfig } from "../features/cloud/publicConfig";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { environmentSession } from "./session";
import { createThreadRowPermissionsAtom } from "./thread-row-permissions";
import { threadHandoffEnvironment } from "./threadHandoff";

const enabledEnvironmentIdsAtom = Atom.make((get) =>
  Array.from(enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))),
).pipe(Atom.withLabel("thread-row-permissions:environment-ids"));

// Builds without T3 Connect offer no guest links, even if the beta was turned on earlier.
const noGuestShareAtom = Atom.make(false).pipe(
  Atom.withLabel("thread-row-permissions:no-guest-share"),
);

export const threadRowPermissionsAtom = createThreadRowPermissionsAtom({
  environmentIdsAtom: enabledEnvironmentIdsAtom,
  configsAtom: environmentServerConfigsAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  guestSharePermissionAtom: hasCloudBuildConfig()
    ? serverEnvironment.createGuestShare.permissionAtom
    : () => noGuestShareAtom,
  moveThreadPermissionAtom: threadHandoffEnvironment.start.permissionAtom,
});
