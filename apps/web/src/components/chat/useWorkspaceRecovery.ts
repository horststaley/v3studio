import type { ThreadRuntimeSummary } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { missingWorkspacePath } from "@t3tools/contracts/orchestrationV2";

import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";

/** Whether the folder a chat works in is gone, asked of its server once a run failed over it. */
export function useWorkspaceRecovery(input: {
  readonly environmentId: EnvironmentId;
  /** Undefined while the chat has no folder of its own yet. */
  readonly path: string | undefined;
  readonly runtime: Pick<ThreadRuntimeSummary, "lastError" | "lastErrorSource"> | null | undefined;
  readonly failureKey: string;
}) {
  const { environmentId, path, runtime, failureKey } = input;
  const failed = path !== undefined && missingWorkspacePath(runtime?.lastError) === path;
  const recovery = useEnvironmentQuery(
    failed
      ? filesystemEnvironment.workspaceRecovery({
          environmentId,
          input: { path, failureKey: runtime?.lastErrorSource ?? failureKey },
        })
      : null,
  );
  return {
    missing:
      failed &&
      // A failed check, such as on a connection without filesystem read, must not block sending.
      recovery.error === null &&
      recovery.data?.entries[0]?.kind !== "directory",
    isPending: recovery.isPending,
    refresh: recovery.refresh,
  };
}
