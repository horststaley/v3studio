import { setupNeedsChange } from "@t3tools/client-runtime/project-setup";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectSetupNote, ProjectSetupResult } from "@t3tools/contracts/projectSetup";
import { isWebUrl } from "@t3tools/shared/url";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  CheckIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  ExternalLinkIcon,
  PowerIcon,
} from "lucide-react";
import { useState } from "react";

import { useServerConfigs } from "../../state/entities";
import { useOpenProjectTickets } from "../issue/projectTicketsLink";
import { SettingsGroup } from "../settings/SettingsGroup";
import { TicketImportDialog } from "../settings/TicketImportDialog";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { useProjectsSetUp, useTurnOnProject } from "./useProjectSetup";

/** What is missing, what to do about it, and where. */
export function ProjectSetupNotes({
  notes,
}: {
  readonly notes: ReadonlyArray<Omit<ProjectSetupNote, "choice">>;
}) {
  return (
    <ul className="space-y-3 text-sm">
      {notes.map((note) => (
        <li key={`${note.text}${note.todo ?? ""}`} className="flex gap-2">
          <CircleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
          <div className="min-w-0 space-y-0.5">
            <p>{note.text}</p>
            {note.todo === undefined ? null : <p className="text-muted-foreground">{note.todo}</p>}
            {note.url !== undefined && isWebUrl(note.url) ? (
              <a
                href={note.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 underline underline-offset-2 hover:text-foreground"
              >
                <T context="opens the web page where something missing is put right">
                  Open the page
                </T>
                <ExternalLinkIcon aria-hidden className="size-3.5" />
              </a>
            ) : null}
          </div>
        </li>
      ))}
    </ul>
  );
}

/** The parts of a setup that isn't finished: what is missing, then what is done. */
export function ProjectSetupParts({
  parts,
}: {
  readonly parts: Extract<ProjectSetupResult, { readonly parts: unknown }>["parts"];
}) {
  const done = parts.filter((part) => part.state === "done");
  return (
    <div className="space-y-3">
      <ProjectSetupNotes notes={parts.filter((part) => part.state === "missing")} />
      {done.length === 0 ? null : (
        <ul className="space-y-1 text-sm text-muted-foreground">
          {done.map((part) => (
            <li key={part.title} className="flex gap-2">
              <CheckIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
              {part.title}
            </li>
          ))}
        </ul>
      )}
    </div>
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
  const navigate = useNavigate();
  const openTickets = useOpenProjectTickets();
  const settings = useProjectsSetUp(environmentId)?.get(projectId);
  const canImport =
    useServerConfigs().get(environmentId)?.environment.capabilities.ticketImport === true;
  const [importing, setImporting] = useState(false);
  const { turnOn, saving, problem } = useTurnOnProject(environmentId, projectId);
  const openSettings = () =>
    void navigate({
      to: "/workflows",
      search: {
        env: environmentId,
        settings: true,
        ...(settings === undefined ? {} : { entry: settings.entry }),
      },
    });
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
            open: () => setImporting(true),
          },
        ]
      : []),
    {
      title: gt`Write a first ticket`,
      why: gt`Opens the project's tickets.`,
      open: () => void openTickets({ environmentId, projectId }),
    },
  ];
  return (
    <>
      <SettingsGroup>
        {steps.map((step) => (
          <button
            key={step.title}
            type="button"
            onClick={step.open}
            aria-busy={step.busy}
            className="flex w-full items-center gap-3 px-3 py-3 text-left hover:bg-accent/50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4"
          >
            <span className="min-w-0 flex-1 space-y-0.5">
              <span className="block text-sm font-medium">{step.title}</span>
              <span className="block text-xs text-muted-foreground">{step.why}</span>
              {step.problem ? (
                <span role="alert" className="block text-xs text-destructive-foreground">
                  {step.problem}
                </span>
              ) : null}
            </span>
            {step.busy === undefined ? (
              <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            ) : step.busy ? (
              <Spinner className="size-4 shrink-0" />
            ) : (
              <PowerIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            )}
          </button>
        ))}
      </SettingsGroup>
      <TicketImportDialog
        environmentId={environmentId}
        into={projectId}
        open={importing}
        onOpenChange={setImporting}
      />
    </>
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
  const navigate = useNavigate();
  if (result === undefined) return null;
  if (result?.state === "ready") {
    return <ProjectSetupNext environmentId={environmentId} projectId={projectId} />;
  }
  return (
    <div className="space-y-4">
      {/* Whoever said no reads that in the run's own words above. */}
      {result === null || result.state === "declined" ? null : result.state === "refused" ? (
        <ProjectSetupNotes notes={result.problems} />
      ) : (
        <ProjectSetupParts parts={result.parts} />
      )}
      <Button
        onClick={() =>
          void navigate({
            to: "/workflows",
            search: { env: environmentId, setup: true, project: projectId },
          })
        }
      >
        {setupNeedsChange(result) ? (
          <T>Change the choices</T>
        ) : result?.state === "declined" ? (
          <T>Look at the choices again</T>
        ) : (
          <T context="continue a project's setup that isn't finished">Go on</T>
        )}
      </Button>
    </div>
  );
}
