import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { useState } from "react";

import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOpenThread } from "../threads/thread-inspector-navigation";
import { waitForThreadShell, watchShownPage } from "../threads/threadForkNavigation";
import { reportFailure } from "../workflows/WorkflowStepCard";

/** The servers with a Studio chat to open, each with its name, and the way into it. */
export function useStudioChat() {
  const gt = useGT();
  const openThread = useOpenThread();
  const { environments } = useEnvironments();
  const offered = useAtomValue(
    serverEnvironment.studioEnvironmentsAcross(
      JSON.stringify(environments.map(({ environmentId }) => environmentId)),
    ),
  );
  const openStudio = useAtomCommand(serverEnvironment.openStudio, {
    label: "studio open",
    reportFailure: false,
  });
  // The first time, the server starts the chat's agent, which takes a few seconds.
  const [opening, setOpening] = useState<EnvironmentId | null>(null);
  const open = async (environmentId: EnvironmentId) => {
    const stillHere = watchShownPage();
    setOpening(environmentId);
    const result = await openStudio({ environmentId, input: {} });
    if (result._tag === "Success") {
      const thread = scopeThreadRef(environmentId, result.value.threadId);
      // A thread made just now would open as one that isn't there.
      await waitForThreadShell(thread);
      setOpening(null);
      if (stillHere()) openThread(thread);
      return;
    }
    setOpening(null);
    reportFailure(gt`Could not open the Studio chat`, result);
  };
  return {
    servers: environments.filter(({ environmentId }) => offered.includes(environmentId)),
    opening,
    open,
  };
}
