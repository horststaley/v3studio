import { useAtomValue } from "@effect/atom-react";
import { useFocusEffect, useNavigation } from "@react-navigation/native";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useCallback } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";

/** Route params that name the project whose tickets show. Plain strings, as a stack keeps them. */
export type ProjectTicketsParams = {
  readonly environmentId: string;
  readonly projectId: string;
  /** Which of the project's trackers; absent means the one chosen for it. */
  readonly host?: string;
};

interface ProjectMember {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
}

/** Tells which of a project's checkouts has a Tickets page: the first whose server is new enough. */
export function useProjectWithTickets() {
  const configs = useAtomValue(environmentPresentations.serverConfigsAtom);
  return <Member extends ProjectMember>(members: ReadonlyArray<Member>) =>
    members.find(
      ({ environmentId }) =>
        configs.get(environmentId)?.environment.capabilities.projectTickets === true,
    );
}

/** Opens a project's tickets, going back to the Tickets page when one is already open. */
export function useOpenProjectTickets() {
  const navigation = useNavigation();
  return ({ environmentId, id }: ProjectMember) =>
    navigation.navigate("ProjectTickets", { environmentId, projectId: id }, { pop: true });
}

/** The project whose tickets were looked at last on this device. */
export function readLastTicketsProject() {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences) ? preferences.value.lastTicketsProject : undefined;
}

export function useRememberTicketsProject({ environmentId, projectId }: ProjectTicketsParams) {
  useFocusEffect(
    useCallback(() => {
      const last = readLastTicketsProject();
      if (last?.environmentId === environmentId && last.projectId === projectId) return;
      void runAtomCommand(appAtomRegistry, saveMobilePreferences, {
        lastTicketsProject: { environmentId, projectId },
      });
    }, [environmentId, projectId]),
  );
}
