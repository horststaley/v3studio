import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { useEnvironments } from "../../state/environments";
import { mobilePreferencesAtom } from "../../state/preferences";
import { useSettingsSelectedEnvironmentIds } from "../settings/settings-environment-filter";
import {
  pickWorkflowSettingsServer,
  workflowSettingsServers,
} from "./settings/workflowSettingsServer.logic";

/**
 * Opens the workflow settings of one server; the page switches between them. Null when none has
 * workflows on, and until the phone's preferences say which one was used last.
 */
export function useWorkflowSettingsOpener(
  open: (environmentId: EnvironmentId) => void,
): (() => void) | null {
  const { environments } = useEnvironments();
  const chosen = useSettingsSelectedEnvironmentIds();
  const preferences = useAtomValue(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(preferences)) return null;
  const environmentId = pickWorkflowSettingsServer(
    workflowSettingsServers(environments),
    chosen,
    preferences.value.workflowSettingsEnvironmentId,
  );
  if (environmentId === undefined) return null;
  return () => open(environmentId);
}
