import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { useServerConfigs } from "../../state/entities";
import { useEnvironments } from "../../state/environments";

/**
 * Opens the workflow settings of the one server that has workflows on, or asks which when several
 * do. Null when none does.
 */
export function useWorkflowSettingsOpener(
  open: (environmentId: EnvironmentId) => void,
): (() => void) | null {
  const gt = useGT();
  const { environments } = useEnvironments();
  const configs = useServerConfigs();
  const servers = environments.filter(
    ({ environmentId }) => configs.get(environmentId)?.settings.workflowsEnabled === true,
  );
  const [first, ...others] = servers;
  if (first === undefined) return null;
  if (others.length === 0) return () => open(first.environmentId);
  return () =>
    Dialog.choose(
      gt`Workflow settings on which server?`,
      servers.map(({ environmentId, label }) => ({
        text: label,
        onPress: () => open(environmentId),
      })),
    );
}
