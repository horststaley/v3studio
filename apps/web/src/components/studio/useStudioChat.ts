import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { waitForThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useWorkflowEnvironmentIds } from "../workflows/useWorkflowEnvironmentIds";

/** The servers with a Studio chat to open, and the way into it. */
export function useStudioChat() {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const router = useRouter();
  const environmentIds = useAtomValue(
    serverEnvironment.studioEnvironmentsAcross(JSON.stringify(useWorkflowEnvironmentIds())),
  );
  const openStudio = useAtomCommand(serverEnvironment.openStudio, {
    label: "studio open",
    reportFailure: false,
  });
  // The first time, the server starts the chat's agent, which takes a few seconds.
  const [opening, setOpening] = useState<EnvironmentId | null>(null);
  const open = async (environmentId: EnvironmentId) => {
    const from = router.state.location.pathname;
    setOpening(environmentId);
    const result = await openStudio({ environmentId, input: {} });
    if (result._tag === "Success") {
      const thread = scopeThreadRef(environmentId, result.value.threadId);
      // A thread made just now would open as one that isn't there.
      await waitForThreadShell(thread);
      setOpening(null);
      // Someone who went elsewhere meanwhile stays there.
      if (router.state.location.pathname !== from) return;
      void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(thread) });
      return;
    }
    setOpening(null);
    if (isAtomCommandInterrupted(result)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not open the Studio chat`,
        description: atomCommandFailureMessage(result, m),
      }),
    );
  };
  return { environmentIds, opening, open };
}
