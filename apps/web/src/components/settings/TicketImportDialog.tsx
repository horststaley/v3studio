import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  ticketImportLook,
  ticketImportPage,
  ticketImportSourceLabel,
  type TicketImportButton,
  type TicketImportSection,
} from "@t3tools/client-runtime/state/ticket-import";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  TicketImport,
  TicketImportAction,
  TicketImportSources,
} from "@t3tools/contracts/ticketImport";
import { T, useGT, useMessages } from "gt-react";
import { useId, useState, type ReactNode } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { ensureLocalApi } from "../../localApi";
import { useProjects } from "../../state/entities";
import { issueTrackerEnvironment } from "../../state/issueTrackers";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatShortTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { SettingsRow } from "./settingsLayout";

export function TicketImportDialog({
  environmentId,
  into,
  open,
  onOpenChange,
}: {
  readonly environmentId: EnvironmentId;
  /** The project it opens on; null for the one looked at last. */
  readonly into: ProjectId | null;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-xl">
        {open ? <TicketImportSession environmentId={environmentId} into={into} /> : null}
      </DialogPopup>
    </Dialog>
  );
}

/** Opens the page that brings a Linear project's tickets over to V3 Studio's tracker. */
export function TicketImportRow({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <SettingsRow
        title={gt`Bring tickets over from Linear`}
        description={gt`Copies a Linear project's tickets here with their numbers, comments and files. Nothing in Linear changes.`}
        control={
          <Button type="button" size="xs" variant="outline" onClick={() => setOpen(true)}>
            <T context="button, opens a page">Open</T>
          </Button>
        }
      />
      <TicketImportDialog
        environmentId={environmentId}
        into={null}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
}

function TicketImportSession({
  environmentId,
  into,
}: {
  readonly environmentId: EnvironmentId;
  readonly into: ProjectId | null;
}) {
  const messages = useMessages();
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const [picked, setPicked] = useState(into);
  // Without a pick, the page opens on what was looked at last.
  const status = useEnvironmentQuery(
    issueTrackerEnvironment.importStatus({
      environmentId,
      input: picked === null ? {} : { projectId: picked },
    }),
  );
  const sources = useEnvironmentQuery(
    issueTrackerEnvironment.importSources({ environmentId, input: {} }),
  );
  const act = useAtomCommand(issueTrackerEnvironment.importAct, { reportFailure: false });
  const last = projects.find((project) => project.id === status.data?.projectId)?.id;
  const projectId = picked ?? last ?? (projects.length === 1 ? projects[0]!.id : null);
  return (
    <TicketImportView
      projects={projects}
      projectId={projectId}
      onProjectChange={setPicked}
      sources={sources.data}
      job={status.data?.projectId === projectId ? status.data : null}
      loading={
        (status.data === null && status.isPending) || (sources.data === null && sources.isPending)
      }
      failure={status.error ?? sources.error}
      onAct={async (action) => {
        if (projectId === null) return null;
        const result = await act({ environmentId, input: { projectId, action } });
        return result._tag === "Success"
          ? null
          : errorDisplayMessage(squashAtomCommandFailure(result), messages);
      }}
    />
  );
}

function TicketImportView({
  projects,
  projectId,
  onProjectChange,
  sources,
  job,
  loading,
  failure,
  onAct,
}: {
  readonly projects: ReadonlyArray<{ readonly id: ProjectId; readonly title: string }>;
  readonly projectId: ProjectId | null;
  readonly onProjectChange: (projectId: ProjectId) => void;
  readonly sources: TicketImportSources | null;
  readonly job: TicketImport | null;
  readonly loading: boolean;
  readonly failure: string | null;
  /** Answers why the server refused, or null. */
  readonly onAct: (action: TicketImportAction) => Promise<string | null>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [pickedSource, setPickedSource] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const offered = sources?.sources ?? [];
  const source = offered.find((one) => one.id === (pickedSource ?? job?.sourceId));
  const project = projects.find((one) => one.id === projectId);
  // Another Linear project picked for the same one here starts over with a look of its own.
  const shown = job !== null && (job.running || source === undefined || source.id === job.sourceId);
  const page =
    shown && project !== undefined
      ? ticketImportPage({
          job,
          project: project.title,
          source,
          resolve: messages,
          time: (iso) => formatShortTimestamp(iso, timestampFormat),
        })
      : null;
  const locked = busy || job?.running === true;

  const run = async (action: TicketImportAction, button?: TicketImportButton) => {
    if (busy) return;
    if (
      button?.ask !== undefined &&
      !(await ensureLocalApi().dialogs.confirm(`${button.ask.title}\n\n${button.ask.message}`, {
        confirmLabel: button.label,
      }))
    ) {
      return;
    }
    setBusy(true);
    setRefused(await onAct(action));
    setBusy(false);
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Bring tickets over from Linear</T>
        </DialogTitle>
        <DialogDescription>
          <T>First a look at everything that would come over. Nothing in Linear ever changes.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="grid gap-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <Picker
              label={gt`Linear project`}
              placeholder={
                loading ? gt`Asking Linear…` : offered.length === 0 ? gt`None` : gt`Choose one`
              }
              value={source?.id ?? null}
              disabled={locked || offered.length === 0}
              options={offered.map((one) => ({
                id: one.id,
                label: ticketImportSourceLabel(one, offered, messages),
              }))}
              onChange={(id) => {
                setPickedSource(id);
                setRefused(null);
              }}
            />
            <Picker
              label={gt`Goes to`}
              placeholder={gt`Choose a project`}
              value={projectId}
              disabled={busy}
              options={projects.map(({ id, title }) => ({ id, label: title }))}
              onChange={(id) => {
                const next = projects.find((one) => one.id === id);
                if (next === undefined) return;
                onProjectChange(next.id);
                setRefused(null);
              }}
            />
          </div>
          {sources !== null && offered.length === 0 && sources.problems.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>Connect Linear under Issue trackers first, with its key.</T>
            </p>
          ) : null}
          {[...(sources?.problems ?? []), failure, refused, page?.problem]
            .filter((text) => typeof text === "string")
            .map((text) => (
              <p key={text} role="alert" className="text-sm text-destructive-foreground">
                {text}
              </p>
            ))}
          {page === null ? null : (
            <>
              <div className="grid gap-1" role="status">
                <h3 className="flex items-center gap-2 text-base font-medium">
                  {job?.running ? <Spinner className="size-4" /> : null}
                  {page.title}
                </h3>
                {page.notes.map((note) => (
                  <p key={note} className="text-sm text-muted-foreground">
                    {note}
                  </p>
                ))}
              </div>
              {page.progress === null ? null : (
                <div
                  role="progressbar"
                  aria-label={page.title}
                  aria-valuemin={0}
                  aria-valuemax={page.progress.total}
                  aria-valuenow={page.progress.done}
                  className="h-1.5 overflow-hidden rounded-full bg-muted"
                >
                  <div
                    className="h-full rounded-full bg-primary"
                    style={{
                      width: `${(100 * page.progress.done) / Math.max(1, page.progress.total)}%`,
                    }}
                  />
                </div>
              )}
              {page.sections.map((section) => (
                <Section key={section.key} section={section} />
              ))}
            </>
          )}
        </div>
      </DialogPanel>
      <DialogFooter>
        {page === null ? (
          <Button
            disabled={busy || source === undefined || project === undefined}
            onClick={() => source && void run(ticketImportLook(source))}
          >
            <T context="button, reads a Linear project before anything is copied">Look</T>
          </Button>
        ) : (
          page.buttons.toReversed().map((button) => (
            <Button
              key={button.action._tag}
              variant={button.primary ? "default" : "outline"}
              disabled={busy}
              onClick={() => void run(button.action, button)}
            >
              {button.label}
            </Button>
          ))
        )}
      </DialogFooter>
    </>
  );
}

function Picker(props: {
  readonly label: string;
  readonly placeholder: string;
  readonly value: string | null;
  readonly disabled: boolean;
  readonly options: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  readonly onChange: (id: string) => void;
}) {
  const labelId = useId();
  const current = props.options.find((option) => option.id === props.value);
  return (
    <div className="grid min-w-0 gap-1.5 text-sm">
      <span id={labelId} className="font-medium">
        {props.label}
      </span>
      <Select
        value={props.value}
        disabled={props.disabled}
        onValueChange={(next) => {
          if (next !== null) props.onChange(next);
        }}
      >
        <SelectTrigger aria-labelledby={labelId} className="w-full">
          <SelectValue>{current?.label ?? props.placeholder}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {props.options.map((option) => (
            <SelectItem key={option.id} value={option.id}>
              {option.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

function Section({ section }: { readonly section: TicketImportSection }): ReactNode {
  return (
    <section className="grid gap-1.5 text-sm">
      <h4 className="font-medium">{section.title}</h4>
      {section.lines.length === 0 ? null : (
        <ul className="divide-y divide-border/60 rounded-lg border border-border/60">
          {section.lines.map((line) => (
            <li key={line.key} className="flex items-baseline justify-between gap-3 px-3 py-1.5">
              <span className="min-w-0 break-words">
                {line.label}
                {line.detail === undefined ? null : (
                  <span className="block text-xs text-muted-foreground">{line.detail}</span>
                )}
              </span>
              {line.value === undefined ? null : (
                <span className="shrink-0 tabular-nums text-muted-foreground">{line.value}</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {section.note === undefined ? null : (
        <p className="text-xs text-muted-foreground">{section.note}</p>
      )}
    </section>
  );
}
