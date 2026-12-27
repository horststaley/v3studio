import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveLinkedThreadOpen } from "@t3tools/client-runtime/linked-thread";
import type { WorkflowBeat } from "@t3tools/client-runtime/workflows";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useEnvironments } from "../../state/environments";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useOpenLinkedThreadRead } from "../threads/useOpenLinkedThread";

// Its own module: the step card and the run's subjects both open threads, and the card shows the
// subjects, so neither can import it from the other.
/**
 * How this device opens a step's thread from a run on `environmentId`: directly where it is paired,
 * else read-only through the run's environment when that links to it. Null where it can do neither.
 */
export function useWorkflowThreadOpener(
  environmentId: EnvironmentId,
  openDirect: (thread: ScopedThreadRef) => void,
  options?: { readonly replace?: boolean },
) {
  const { presentationById } = useEnvironments();
  const linkedEnvironments = useLinkedEnvironments(environmentId);
  const openLinkedRead = useOpenLinkedThreadRead();
  return (thread: NonNullable<WorkflowBeat["thread"]>): (() => void) | null => {
    const ref = scopeThreadRef(
      thread.environmentId === null ? environmentId : EnvironmentId.make(thread.environmentId),
      ThreadId.make(thread.threadId),
    );
    const own = presentationById.get(ref.environmentId);
    const label = linkedEnvironments.get(ref.environmentId);
    const open = resolveLinkedThreadOpen({
      environmentId: ref.environmentId,
      viaEnvironmentId: environmentId,
      own: own && { connected: own.connection.phase === "connected" },
      linked: label !== undefined,
    });
    if (open === "unavailable") return null;
    if (open === "linked" && label !== undefined) {
      return () => openLinkedRead(ref, { viaEnvironmentId: environmentId, label }, null, options);
    }
    return () => openDirect(ref);
  };
}
