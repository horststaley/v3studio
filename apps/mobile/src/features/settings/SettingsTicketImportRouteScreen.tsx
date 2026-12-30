import { useAtomValue } from "@effect/atom-react";
import type { StaticScreenProps } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  ticketImportLook,
  ticketImportPage,
  ticketImportSourceLabel,
  type TicketImportButton,
} from "@t3tools/client-runtime/state/ticket-import";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { TicketImportAction } from "@t3tools/contracts/ticketImport";
import { T, useGT, useMessages } from "gt-react-native";
import { useState, type ComponentProps } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Menu } from "../../components/ui/Menu";
import { Progress } from "../../components/ui/Progress";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useProjects } from "../../state/entities";
import { issueTrackerEnvironment } from "../../state/issueTrackers";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import {
  DetailPage,
  Unavailable,
  useDetailEnvironment,
} from "./SettingsSourceControlDetailRouteScreens";

/** Brings a Linear project's tickets over to V3 Studio's tracker: look, bring, then move. */
export function SettingsTicketImportRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  /** The project it opens on; without one, that looked at last. */
  readonly projectId?: ProjectId;
}>) {
  const gt = useGT();
  const { environmentId, projectId } = route.params;
  const { environment, canWrite } = useDetailEnvironment(environmentId);
  const canAct = useAtomValue(issueTrackerEnvironment.importAct.permissionAtom(environmentId));
  return (
    <DetailPage title={gt`Bring tickets over`}>
      {environment ? (
        <TicketImportPageContent
          environmentId={environmentId}
          into={projectId ?? null}
          disabled={!canWrite || !canAct}
        />
      ) : (
        <Unavailable />
      )}
    </DetailPage>
  );
}

function TicketImportPageContent({
  environmentId,
  into,
  disabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly into: ProjectId | null;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const [pickedProject, setPickedProject] = useState(into);
  const [pickedSource, setPickedSource] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  // Without a pick, the page opens on what was looked at last.
  const status = useEnvironmentQuery(
    issueTrackerEnvironment.importStatus({
      environmentId,
      input: pickedProject === null ? {} : { projectId: pickedProject },
    }),
  );
  const sources = useEnvironmentQuery(
    issueTrackerEnvironment.importSources({ environmentId, input: {} }),
  );
  const act = useAtomCommand(issueTrackerEnvironment.importAct, { reportFailure: false });

  const project =
    projects.find((one) => one.id === (pickedProject ?? status.data?.projectId)) ??
    (projects.length === 1 ? projects[0] : undefined);
  const projectId = project?.id;
  const latest = status.data;
  const job = latest !== null && latest.projectId === projectId ? latest : null;
  const offered = sources.data?.sources ?? [];
  const source = offered.find((one) => one.id === (pickedSource ?? job?.sourceId));
  // Another Linear project picked for the same one here starts over with a look of its own.
  const shown = job !== null && (job.running || source === undefined || source.id === job.sourceId);
  const page =
    shown && project !== undefined
      ? ticketImportPage({
          job,
          project: project.title,
          source,
          resolve: messages,
          time: (iso) =>
            new Date(iso).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" }),
        })
      : null;

  const run = async (action: TicketImportAction) => {
    if (project === undefined) return;
    setBusy(true);
    const result = await act({ environmentId, input: { projectId: project.id, action } });
    setRefused(
      result._tag === "Success"
        ? null
        : errorDisplayMessage(squashAtomCommandFailure(result), messages),
    );
    setBusy(false);
  };
  const press = ({ label, action, ask }: TicketImportButton) => {
    if (ask === undefined) void run(action);
    else Dialog.confirm({ ...ask, confirmText: label, onConfirm: () => void run(action) });
  };

  const problems = [
    ...(sources.data?.problems ?? []),
    status.error ?? sources.error,
    refused,
    page?.problem,
  ].filter((text) => typeof text === "string");
  const sourceLocked = disabled || busy || job?.running === true || offered.length === 0;
  return (
    <>
      <Text selectable className="px-2 text-sm text-foreground-muted">
        <T>First a look at everything that would come over. Nothing in Linear ever changes.</T>
      </Text>
      <SettingsSection
        {...(sources.data !== null && offered.length === 0 && problems.length === 0
          ? { footer: gt`Connect Linear under Issue trackers first, with its key.` }
          : {})}
      >
        <PickRow
          icon="tray.and.arrow.down"
          label={gt`Linear project`}
          value={
            source !== undefined
              ? ticketImportSourceLabel(source, offered, messages)
              : sources.data === null && sources.isPending
                ? gt`Asking Linear…`
                : offered.length === 0
                  ? gt`None`
                  : gt`Choose one`
          }
          disabled={sourceLocked}
          options={offered.map((one) => ({
            id: one.id,
            title: ticketImportSourceLabel(one, offered, messages),
          }))}
          picked={source?.id}
          onPick={(id) => {
            setPickedSource(id);
            setRefused(null);
          }}
        />
        <PickRow
          icon="folder"
          label={gt`Goes to`}
          value={project?.title ?? gt`Choose a project`}
          disabled={busy}
          options={projects}
          picked={project?.id}
          onPick={(id) => {
            setPickedProject(id);
            setRefused(null);
          }}
        />
      </SettingsSection>
      {problems.map((text) => (
        <Text key={text} selectable className="px-2 text-sm text-danger-foreground">
          {text}
        </Text>
      ))}
      {page === null ? (
        <Button
          label={gt({
            context: "button, reads a Linear project before anything is copied",
          })`Look`}
          tone="primary"
          loading={busy}
          disabled={disabled || source === undefined || project === undefined}
          onPress={() => source && void run(ticketImportLook(source))}
        />
      ) : (
        <>
          <View className="gap-1 px-2" accessibilityLiveRegion="polite">
            <Text className="text-lg font-t3-medium text-foreground">{page.title}</Text>
            {page.notes.map((note) => (
              <Text key={note} className="text-sm text-foreground-muted">
                {note}
              </Text>
            ))}
          </View>
          {page.progress !== null ? (
            <Progress
              label={page.title}
              value={page.progress.done / Math.max(1, page.progress.total)}
            />
          ) : job?.running ? (
            <Progress label={page.title} />
          ) : null}
          {page.sections.map((section) => (
            <SettingsSection
              key={section.key}
              title={section.title}
              {...(section.note === undefined ? {} : { footer: section.note })}
            >
              {section.lines.map((line) => (
                <ListRowLayout
                  key={line.key}
                  label={line.label}
                  {...(line.value === undefined ? {} : { detail: line.value })}
                  {...(line.detail === undefined ? {} : { description: line.detail })}
                />
              ))}
            </SettingsSection>
          ))}
          <View className="gap-3">
            {page.buttons.map((button) => (
              <Button
                key={button.action._tag}
                label={button.label}
                tone={button.primary ? "primary" : "secondary"}
                disabled={disabled || busy}
                onPress={() => press(button)}
              />
            ))}
          </View>
        </>
      )}
    </>
  );
}

/** A row that opens a menu. The menu has the role: iOS drops it from a row inside one. */
function PickRow<Id extends string>(props: {
  readonly icon: ComponentProps<typeof SettingsRow>["icon"];
  readonly label: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly options: ReadonlyArray<{ readonly id: Id; readonly title: string }>;
  readonly picked: Id | undefined;
  readonly onPick: (id: Id) => void;
}) {
  const { icon, label, value, disabled } = props;
  return (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={`${label}, ${value}`}
      accessibilityState={{ disabled }}
      title={label}
      actions={props.options.map(({ id, title }) => ({
        id,
        title,
        state: id === props.picked ? "on" : "off",
        attributes: { disabled },
      }))}
      onPressAction={({ nativeEvent }) => {
        const option = props.options.find(({ id }) => id === nativeEvent.event);
        if (option !== undefined) props.onPick(option.id);
      }}
    >
      <SettingsRow
        icon={icon}
        label={label}
        valuePosition="below"
        value={value}
        disabled={disabled}
      />
    </Menu>
  );
}
