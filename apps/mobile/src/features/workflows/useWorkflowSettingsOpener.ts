import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { useEnvironments } from "../../state/environments";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsSelectedEnvironmentIds } from "../settings/settings-environment-filter";
import {
  pickWorkflowSettingsServer,
  workflowSettingsServers,
} from "./settings/workflowSettingsServer.logic";

/** Keeps the server whose workflow settings were opened last, for the next time they open. */
export function useRememberWorkflowSettingsServer() {
  const save = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  return (environmentId: EnvironmentId) =>
    void save({ workflowSettingsEnvironmentId: environmentId });
}

/** Opens the workflow settings of one server; the page switches between them. Null when none has workflows on. */
export function useWorkflowSettingsOpener(
  open: (environmentId: EnvironmentId) => void,
): (() => void) | null {
  const { environments } = useEnvironments();
  const chosen = useSettingsSelectedEnvironmentIds();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const remember = useRememberWorkflowSettingsServer();
  const environmentId = pickWorkflowSettingsServer(
    workflowSettingsServers(environments),
    chosen,
    AsyncResult.isSuccess(preferences)
      ? preferences.value.workflowSettingsEnvironmentId
      : undefined,
  );
  if (environmentId === undefined) return null;
  return () => {
    remember(environmentId);
    open(environmentId);
  };
}
