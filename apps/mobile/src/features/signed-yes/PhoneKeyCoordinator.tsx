import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useEffect } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { phoneKeyAtom } from "./phoneKey";

/**
 * Gives this phone's public key, once it has one, to each server it connects to, where
 * `loop-warden phone add` finds it. The key counts for nothing there until its owner adds it.
 */
export function PhoneKeyCoordinator() {
  const key = useAtomValue(phoneKeyAtom);
  const publicKey = AsyncResult.isSuccess(key) ? (key.value?.publicKey ?? null) : null;
  const { environments } = useEnvironments();
  const connectedKey = environments
    .filter((environment) => environment.connection.phase === "connected")
    .map((environment) => environment.environmentId)
    .sort()
    .join(" ");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a server can only keep the key once it is connected
  useEffect(() => {
    if (publicKey === null || connectedKey === "") return;
    for (const environmentId of connectedKey.split(" ") as EnvironmentId[]) {
      // An older server, or a connection that may only read, takes no key.
      void runAtomCommand(
        appAtomRegistry,
        serverEnvironment.registerPhoneKey,
        { environmentId, input: { publicKey } },
        { label: serverEnvironment.registerPhoneKey.label, reportFailure: false },
      );
    }
  }, [publicKey, connectedKey]);
  return null;
}
