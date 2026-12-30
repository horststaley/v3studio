import { useNavigation } from "@react-navigation/native";
import { setupNeedsChange } from "@t3tools/client-runtime/project-setup";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectSetupNote, ProjectSetupResult } from "@t3tools/contracts/projectSetup";
import { isWebUrl } from "@t3tools/shared/url";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { tryOpenExternalUrl } from "../../../lib/openExternalUrl";
import { useEnvironmentServerConfig } from "../../../state/entities";
import { useOpenProjectTickets } from "../../issues/projectTicketsNavigation";
import { SettingsSection } from "../../settings/components/SettingsSection";
import { forgetPickedEntry } from "../settings/settingsDraft";
import { useProjectsSetUp, useTurnOnProject } from "./useProjectSetup";

/** What is missing, what to do about it, and where. */
export function ProjectSetupNotes({
  notes,
}: {
  readonly notes: ReadonlyArray<Omit<ProjectSetupNote, "choice">>;
}) {
  const gt = useGT();
  return notes.map((note) => {
    const { url } = note;
    return (
      <View key={`${note.text}${note.todo ?? ""}`} className="gap-1 px-4 py-3">
        <Text textRole="body" className="text-foreground">
          {note.text}
        </Text>
        {note.todo === undefined ? null : (
          <Text className="text-sm text-foreground-muted">{note.todo}</Text>
        )}
        {url !== undefined && isWebUrl(url) ? (
          <Pressable
            accessibilityRole="link"
            className="min-h-11 justify-center self-start active:opacity-60"
            onPress={() => void tryOpenExternalUrl(url, "external-link")}
          >
            <Text className="text-sm text-primary-text">
              {gt({
                context: "opens the web page where something missing is put right",
              })`Open the page`}
            </Text>
          </Pressable>
        ) : null}
      </View>
    );
  });
}

/** The parts of a setup that isn't finished: what is missing, then what is done. */
export function ProjectSetupParts({
  parts,
}: {
  readonly parts: Extract<ProjectSetupResult, { readonly parts: unknown }>["parts"];
}) {
  const gt = useGT();
  return (
    <>
      <ProjectSetupNotes notes={parts.filter((part) => part.state === "missing")} />
      {parts.flatMap((part) =>
        part.state === "done"
          ? [
              <View
                key={part.title}
                accessible
                accessibilityLabel={gt`${{ part: part.title }}, done`}
                className="flex-row items-center gap-3 px-4 py-2"
              >
                <SymbolView
                  name="checkmark"
                  size={14}
                  tintColorClassName="accent-icon-muted"
                  type="monochrome"
                />
                <Text className="min-w-0 flex-1 text-sm text-foreground-muted">{part.title}</Text>
              </View>,
            ]
          : [],
      )}
    </>
  );
}

interface NextStep {
  readonly title: string;
  readonly why: string;
  readonly open: () => void;
  /** Set for a step done here, not on a page of its own. */
  readonly busy?: boolean;
  readonly problem?: string | null;
}

/** What comes after a setup: turning it on, and the pages that exist for its tickets. */
export function ProjectSetupNext({
  environmentId,
  projectId,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const openTickets = useOpenProjectTickets();
  const settings = useProjectsSetUp(environmentId)?.get(projectId);
  const canImport =
    useEnvironmentServerConfig(environmentId)?.environment.capabilities.ticketImport === true;
  const { turnOn, saving, problem } = useTurnOnProject(environmentId, projectId);
  const openSettings = () => {
    // The settings may be open below this page, on another project.
    forgetPickedEntry(environmentId);
    navigation.navigate("WorkflowSettings", {
      environmentId,
      ...(settings === undefined ? {} : { entry: settings.entry }),
    });
  };
  const steps: ReadonlyArray<NextStep> = [
    ...(settings?.on === true || turnOn === null
      ? []
      : [
          {
            title: gt`Turn it on`,
            why: gt`It starts work on its tickets and keeps a dispatcher going.`,
            busy: saving,
            problem,
            open: turnOn,
          },
        ]),
    ...(settings?.on === true
      ? [{ title: gt`See its settings`, why: gt`It is on.`, open: openSettings }]
      : turnOn === null || problem !== null
        ? [
            {
              title: gt`Open its settings`,
              why: gt`It is off until “Starts runs” and “Project dispatcher” are on there.`,
              open: openSettings,
            },
          ]
        : []),
    ...(canImport
      ? [
          {
            title: gt`Bring its tickets over from Linear`,
            why: gt`Copies them here with their numbers and comments. Nothing in Linear changes.`,
            open: () => navigation.navigate("SettingsTicketImport", { environmentId, projectId }),
          },
        ]
      : []),
    {
      title: gt`Write a first ticket`,
      why: gt`Opens the project's tickets.`,
      open: () => openTickets({ environmentId, id: projectId }),
    },
  ];
  return (
    <SettingsSection separated>
      {steps.map((step) => (
        <Pressable
          key={step.title}
          accessibilityRole="button"
          accessibilityState={{ busy: step.busy === true, disabled: step.busy === true }}
          disabled={step.busy === true}
          onPress={step.open}
          className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-70"
        >
          <View className="min-w-0 flex-1 gap-0.5">
            <Text
              textRole="body"
              className={step.busy === undefined ? "text-foreground" : "text-primary-text"}
            >
              {step.title}
            </Text>
            <Text className="text-sm text-foreground-muted">{step.why}</Text>
            {step.problem ? (
              <Text
                accessibilityRole="alert"
                accessibilityLiveRegion="polite"
                className="text-sm text-danger-foreground"
              >
                {step.problem}
              </Text>
            ) : null}
          </View>
          {step.busy === true ? (
            <AppActivityIndicator size="small" />
          ) : step.busy === undefined ? (
            <SymbolView
              name="chevron.right"
              size={14}
              tintColorClassName="accent-chevron"
              type="monochrome"
            />
          ) : null}
        </Pressable>
      ))}
    </SettingsSection>
  );
}

/** What a finished setup's run came to, on its own page: what comes next, or what is left. */
export function ProjectSetupOutcome({
  environmentId,
  projectId,
  result,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  /** Null for a run that stopped before it came to one, undefined until it is read. */
  readonly result: ProjectSetupResult | null | undefined;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  if (result === undefined) return null;
  if (result?.state === "ready") {
    return <ProjectSetupNext environmentId={environmentId} projectId={projectId} />;
  }
  return (
    <View className="gap-4">
      {/* Whoever said no reads that in the run's own words above. */}
      {result === null || result.state === "declined" ? null : (
        <SettingsSection>
          {result.state === "refused" ? (
            <ProjectSetupNotes notes={result.problems} />
          ) : (
            <ProjectSetupParts parts={result.parts} />
          )}
        </SettingsSection>
      )}
      <Button
        tone="primary"
        fullWidth
        label={
          setupNeedsChange(result)
            ? gt`Change the choices`
            : result?.state === "declined"
              ? gt`Look at the choices again`
              : gt({ context: "continue a project's setup that isn't finished" })`Go on`
        }
        onPress={() =>
          navigation.navigate("WorkflowSettingsSetup", { environmentId, projectId }, { pop: true })
        }
      />
    </View>
  );
}
