import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import {
  canSetUpProjects,
  projectSetupDraftAtom,
  type ProjectSetupStarter,
  projectSetupRuns,
  projectsSetUp,
  projectTurnedOn,
  projectSetupView,
  type ProjectSetupValues,
  readProposal,
  settledSetupDraft,
  setupValues,
  startProjectSetup,
  startProposal,
  withSetupEdit,
} from "@t3tools/client-runtime/project-setup";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectSetupChoices } from "@t3tools/contracts/projectSetup";
import { useMessages } from "gt-react-native";
import { useContext, useEffect, useEffectEvent, useRef, useState } from "react";

import { uuidv4 } from "../../../lib/uuid";
import { useProjectClone } from "../../../state/projectClones";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";

/** The projects this server's workflows are set up for; undefined until known, null when unread. */
export function useProjectsSetUp(environmentId: EnvironmentId) {
  const settings = useEnvironmentQuery(
    serverEnvironment.workflowSettings({ environmentId, input: {} }),
  );
  if (settings.data !== null) return projectsSetUp(settings.data.groups);
  return settings.error === null ? undefined : null;
}

/** Whether this server is known to be too old to set projects up. */
export function useIsTooOldToSetUp(environmentId: EnvironmentId) {
  const snapshot = useEnvironmentQuery(
    serverEnvironment.workflowsLive({ environmentId, input: {} }),
  );
  return snapshot.data !== null && !canSetUpProjects(snapshot.data);
}

/** Turns a project on in one press; `turnOn` is null where this connection can't. */
export function useTurnOnProject(environmentId: EnvironmentId, projectId: ProjectId) {
  const m = useMessages();
  const settings = useEnvironmentQuery(
    serverEnvironment.workflowSettings({ environmentId, input: {} }),
  );
  const canSave = useAtomValue(
    serverEnvironment.saveWorkflowSettings.permissionAtom(environmentId),
  );
  const save = useAtomCommand(serverEnvironment.saveWorkflowSettings, {
    label: "project turn on",
    reportFailure: false,
  });
  // The version last saved on. The switches show as they were until the server lists the next one.
  const [savedOn, setSavedOn] = useState<number | null>(null);
  // Taken in the handler itself: a second press can come before the busy state renders.
  const acting = useRef<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const input = canSave ? projectTurnedOn(settings.data?.groups ?? [], projectId) : null;
  const turnOn = async () => {
    if (input === null || acting.current === input.baseVersion) return;
    acting.current = input.baseVersion;
    setSavedOn(input.baseVersion);
    setProblem(null);
    const result = await save({ environmentId, input });
    if (result._tag !== "Failure") return;
    acting.current = null;
    setSavedOn(null);
    if (!isAtomCommandInterrupted(result)) setProblem(atomCommandFailureMessage(result, m));
  };
  return {
    turnOn: input === null ? null : () => void turnOn(),
    saving: input !== null && savedOn === input.baseVersion,
    problem,
  };
}

/** A project's setup: what its page shows, and what it can start. */
export function useProjectSetup(environmentId: EnvironmentId, projectId: ProjectId) {
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const [openedMs] = useState(() => toServerClock(environmentId, Date.now()));
  // The setup the owner wants to look at again, null for none before it: a later one ends that.
  const [again, setAgain] = useState<string | null>();
  const snapshot = useEnvironmentQuery(
    serverEnvironment.workflowsLive({ environmentId, input: {} }),
  );
  const runs = projectSetupRuns(snapshot.data ?? { runs: [] }, projectId);
  const detailOf = (runId: string | undefined) =>
    runId === undefined ? null : serverEnvironment.workflowRun({ environmentId, input: { runId } });
  const proposal = useEnvironmentQuery(detailOf(runs.proposal?.runId));
  const setup = useEnvironmentQuery(detailOf(runs.setup?.runId));
  const settings = useProjectsSetUp(environmentId);
  const clone = useProjectClone({ environmentId, projectId });
  const canStart = useAtomValue(serverEnvironment.startWorkflowRun.permissionAtom(environmentId));
  const start = useAtomCommand(serverEnvironment.startWorkflowRun, {
    label: "project setup start",
    reportFailure: false,
  });
  const cancel = useAtomCommand(serverEnvironment.cancelWorkflowRun, {
    label: "project proposal cancel",
    reportFailure: false,
  });
  const atom = projectSetupDraftAtom(scopedProjectKey({ environmentId, projectId }));
  const draft = settledSetupDraft(useAtomValue(atom), runs);
  const view = projectSetupView({
    project: projectId,
    snapshot: snapshot.data ?? undefined,
    settings,
    draft,
    details: {
      proposal: { data: proposal.data, problem: proposal.error },
      setup: { data: setup.data, problem: setup.error },
    },
    clone,
    canStart,
    openedMs,
    again: again !== undefined && again === (runs.setup?.runId ?? null),
  });
  const starter: ProjectSetupStarter = {
    registry,
    draft: atom,
    project: projectId,
    runs,
    newKey: uuidv4,
    start: (input) => start({ environmentId, input }),
    cancel: (runId) => cancel({ environmentId, input: { runId } }),
    resolve: m,
  };
  const ask = () => void startProposal(starter);
  const looked = proposal.data;
  const asks = view.kind === "looking" && view.ask;
  const askNow = useEffectEvent(ask);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a page opened on a project with no proposal has the server look at it
  useEffect(() => {
    if (asks) askNow();
  }, [asks]);
  return {
    view,
    draft,
    /** The steps of the proposal under way; until it is listed, the one there is the last. */
    steps:
      looked !== null &&
      looked.run.runId === runs.proposal?.runId &&
      draft.proposal === null &&
      !asks
        ? looked.steps
        : [],
    /** The server is reached; without it a list shown may be old. */
    problem: snapshot.data === null ? snapshot.error : null,
    look: ask,
    lookAgain: () => setAgain(runs.setup?.runId ?? null),
    edit: (change: Partial<ProjectSetupValues>) =>
      registry.set(atom, withSetupEdit(settledSetupDraft(registry.get(atom), runs), change)),
    start: (choices: ProjectSetupChoices) => startProjectSetup(starter, choices),
  };
}

/**
 * The choices of the page beneath a picker, which the picker reads and writes in the same draft;
 * null once the page has none to pick from.
 */
export function useSetupChoices(environmentId: EnvironmentId, projectId: ProjectId) {
  const registry = useContext(RegistryContext);
  const snapshot = useEnvironmentQuery(
    serverEnvironment.workflowsLive({ environmentId, input: {} }),
  );
  const runs = projectSetupRuns(snapshot.data ?? { runs: [] }, projectId);
  const answer = useEnvironmentQuery(
    runs.proposal === null
      ? null
      : serverEnvironment.workflowRun({ environmentId, input: { runId: runs.proposal.runId } }),
  );
  const atom = projectSetupDraftAtom(scopedProjectKey({ environmentId, projectId }));
  const draft = settledSetupDraft(useAtomValue(atom), runs);
  const proposal = answer.data === null ? null : readProposal(answer.data.run);
  return proposal === null
    ? null
    : {
        proposal,
        values: draft.setup?.choices ?? setupValues(proposal, draft),
        locked: draft.setup !== null,
        edit: (change: Partial<ProjectSetupValues>) =>
          registry.set(atom, withSetupEdit(settledSetupDraft(registry.get(atom), runs), change)),
      };
}
