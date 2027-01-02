import { useAtomValue } from "@effect/atom-react";
import {
  getDescriptorStringValue,
  isReasoningSelect,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import {
  type WorkflowSettingsEntry,
  type WorkflowSettingsField,
  type WorkflowSettingsFound,
  type WorkflowSettingsGroup,
  type WorkflowSettingsOutside,
  type WorkflowSettingsProblem,
  type WorkflowSettingsValues,
  WorkflowSettingsError,
} from "@t3tools/contracts/workflowSettings";
import {
  createModelSelection,
  getProviderOptionDescriptors,
  isModelAmong,
} from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useBlocker } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { plural, part, T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleHelpIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  HistoryIcon,
  LockIcon,
  PlusIcon,
  Trash2Icon,
  Undo2Icon,
} from "lucide-react";
import { type ReactNode, type RefObject, type SetStateAction, useRef, useState } from "react";

import { PROJECT_SETTINGS } from "@t3tools/client-runtime/project-setup";

import { requestConfirmDialog } from "../../confirmDialog";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance, selectsPlanAgent } from "../../modelSelection";
import {
  isProviderInstancePickerReady,
  offeredAsSetting,
  type ProviderInstanceEntry,
  providerInstanceEntriesFor,
} from "../../providerInstances";
import { getProviderModelCapabilities } from "../../providerModels";
import { useProjects } from "../../state/entities";
import { useEnvironmentShellHasSnapshot } from "../../state/shell";
import { cn } from "~/lib/utils";
import { usePaginatedBranches } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { vcsEnvironment } from "../../state/vcs";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { TraitsPicker } from "../chat/TraitsPicker";
import { BranchPicker } from "../BranchPicker";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME, SettingsSection } from "../settings/settingsLayout";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import {
  branchNames,
  type CarriedEdits,
  changedCount,
  changeLines,
  fieldGroups,
  foldedNotes,
  formKey,
  foundFor,
  isEmptyText,
  modelSlots,
  newEntry,
  newEntryProblem,
  pickedEntry,
  type PlacedField,
  neededOnServer,
  placedFields,
  placedValue,
  problemsAt,
  sameValue,
  savedAlone,
  type SettingsNames,
  settingsNames,
  shownFields,
  startsOpen,
  SPAN_UNITS,
  savedFirst,
  type SpanUnit,
  spanParts,
  spanText,
  startingValues,
  valueText,
  versionText,
  waitingEntries,
  withEntry,
  withField,
  withMovedSlot,
  withNewSlot,
  withSlot,
  type WorkflowSettingsJson as Json,
  zoneText,
} from "@t3tools/client-runtime/workflow-settings";
import { type BriefEdit, WorkflowSettingsBriefPage } from "./WorkflowSettingsBriefPage";
import { type FolderAsks, FoldersControl } from "./WorkflowSettingsFolders";
import { WorkflowSettingsMore } from "./WorkflowSettingsMore";
import { WorkflowsEmpty } from "./WorkflowsEmpty";

const NONE = "\u0000none";
const CUSTOM = "\u0000custom";
const isSettingsError = Schema.is(WorkflowSettingsError);

/**
 * A save or undo not answered yet, then the version it made. Until the server lists that version
 * (the file loads again first), the form waits: a save over the old one would be refused, and
 * edits made meanwhile lost when the new version starts the form again.
 */
type PendingSave = "saving" | number;

type FailedToast = ReturnType<typeof toastManager.add>;

/** A long text's address: its settings' name and its key. */
const briefId = (name: string, field: WorkflowSettingsField) => `${name}/${field.key}`;
const isBrief = (field: WorkflowSettingsField) => field.kind === "long-text";

/** The settings the workflow files on a server declare, each drawn as a form from its fields. */
export function WorkflowSettingsPage({
  environmentId,
  entry,
  brief,
  away,
  onPickEntry,
  onOpenBrief,
  onSetUpProject,
}: {
  readonly environmentId: EnvironmentId;
  readonly entry: string | null;
  /** The long text open on its own page, as `briefId` names it. */
  readonly brief: string | null;
  /** The server's name while it is not connected. */
  readonly away: string | null;
  readonly onPickEntry: (entry: string | null) => void;
  readonly onOpenBrief: (entry: string, brief: string | null) => void;
  readonly onSetUpProject: () => void;
}) {
  const gt = useGT();
  // Held above the forms, which start again whenever the server has new values.
  const [edit, setEdit] = useState<BriefEdit | null>(null);
  const [carried, setCarried] = useState<Readonly<Record<string, CarriedEdits | null>>>({});
  const [pending, setPending] = useState<Readonly<Record<string, PendingSave | null>>>({});
  // Whether "More" is open, once a person has said: a save starts the form again, and it stays.
  const [more, setMore] = useState<Readonly<Record<string, boolean>>>({});
  const failedRef = useRef<FailedToast | null>(null);
  const returnToRef = useRef<string | null>(null);
  const unsaved = edit !== null && edit.made === null && (edit.saving || edit.text !== edit.base);
  useBlocker({
    shouldBlockFn: async () => {
      if (!unsaved) return false;
      if (edit.saving) {
        toastManager.add({
          type: "info",
          title: gt`Saving settings`,
          description: gt`Wait for the settings to finish saving before leaving.`,
        });
        return true;
      }
      const leave = await (requestConfirmDialog(
        gt`Leave without saving? Your changes to this text are lost.`,
        { variant: "destructive" },
      ) ?? Promise.resolve(false));
      if (leave) setEdit(null);
      return !leave;
    },
    enableBeforeUnload: () => unsaved,
  });
  const query = useEnvironmentQuery(
    serverEnvironment.workflowSettings({ environmentId, input: {} }),
    useMessages(),
  );
  if (query.data === null) {
    return away !== null ? (
      <WorkflowsEmpty
        title={gt`${{ name: away }} is not connected`}
        description={gt`Its workflows show again when it reconnects. Pick another environment to see its runs.`}
      />
    ) : query.error === null ? (
      <p className="p-6 text-sm text-muted-foreground" role="status">
        <T>Loading workflow settings…</T>
      </p>
    ) : (
      <WorkflowsEmpty title={gt`Workflow settings could not be read`} description={query.error} />
    );
  }
  if (query.data.groups.length === 0) {
    return (
      <WorkflowsEmpty
        title={gt`No workflow has settings`}
        description={gt`A workflow file that declares settings with T3.settings gets its form here.`}
      />
    );
  }
  const briefIds = query.data.groups.flatMap(({ declaration }) =>
    [...declaration.shared, ...declaration.fields]
      .filter(isBrief)
      .map((field) => briefId(declaration.name, field)),
  );
  // An address naming a text no form has any more shows the forms.
  const shownBrief = brief !== null && briefIds.includes(brief) ? brief : null;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      {query.data.groups.map((group) => (
        // New values on the server, a version or what the files give, start the form again.
        <GroupEditor
          key={`${group.declaration.name}@${group.version}:${formKey(group)}`}
          environmentId={environmentId}
          group={group}
          entry={entry}
          brief={shownBrief}
          away={away}
          edit={edit?.name === group.declaration.name ? edit : null}
          onEdit={setEdit}
          carried={carried[group.declaration.name] ?? null}
          onCarry={(edits) =>
            setCarried((current) => ({ ...current, [group.declaration.name]: edits }))
          }
          pending={pending[group.declaration.name] ?? null}
          onPending={(next) =>
            setPending((current) => ({ ...current, [group.declaration.name]: next }))
          }
          more={more[group.declaration.name] ?? null}
          onMore={(open) => setMore((current) => ({ ...current, [group.declaration.name]: open }))}
          failedRef={failedRef}
          returnToRef={returnToRef}
          onPickEntry={onPickEntry}
          onSetUpProject={onSetUpProject}
          onOpenBrief={(at, opened) => {
            // An edit nothing was typed in doesn't wait for the next visit.
            if (edit?.made === null && !unsaved) setEdit(null);
            onOpenBrief(at, opened);
          }}
        />
      ))}
    </div>
  );
}

function GroupEditor({
  environmentId,
  group,
  entry,
  brief,
  away,
  edit,
  onEdit,
  carried,
  onCarry,
  pending,
  onPending,
  more,
  onMore,
  failedRef,
  returnToRef,
  onPickEntry,
  onOpenBrief,
  onSetUpProject,
}: {
  readonly environmentId: EnvironmentId;
  readonly group: WorkflowSettingsGroup;
  readonly entry: string | null;
  readonly brief: string | null;
  readonly away: string | null;
  readonly edit: BriefEdit | null;
  readonly onEdit: (
    next: BriefEdit | null | ((edit: BriefEdit | null) => BriefEdit | null),
  ) => void;
  readonly carried: CarriedEdits | null;
  readonly onCarry: (edits: CarriedEdits | null) => void;
  readonly pending: PendingSave | null;
  readonly onPending: (next: PendingSave | null) => void;
  /** Whether "More" is open; null until a person opened or closed it. */
  readonly more: boolean | null;
  readonly onMore: (open: boolean) => void;
  /** The last "Nothing was saved" message, taken down by the next good save or undo. */
  readonly failedRef: RefObject<FailedToast | null>;
  /** The text a page was opened for, whose row is shown again on the way back. */
  readonly returnToRef: RefObject<string | null>;
  readonly onPickEntry: (entry: string | null) => void;
  readonly onOpenBrief: (entry: string, brief: string | null) => void;
  readonly onSetUpProject: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const projects = useProjects();
  const { declaration } = group;
  const [draft, setForm] = useState<WorkflowSettingsValues>(() => startingValues(group, carried));
  // A new edit in the form outdates the carried ones.
  const setDraft = (next: SetStateAction<WorkflowSettingsValues>) => {
    if (carried !== null) onCarry(null);
    setForm(next);
  };
  const [problems, setProblems] = useState<ReadonlyArray<WorkflowSettingsProblem>>([]);
  const busy = pending === "saving" || (pending !== null && group.version < pending);
  // Counted up by Discard, so each control starts again from the saved value.
  const [discards, setDiscards] = useState(0);
  const canSave = useAtomValue(
    serverEnvironment.saveWorkflowSettings.permissionAtom(environmentId),
  );
  const save = useAtomCommand(serverEnvironment.saveWorkflowSettings, {
    label: "workflow settings save",
    reportFailure: false,
  });
  const undo = useAtomCommand(serverEnvironment.undoWorkflowSettings, {
    label: "workflow settings undo",
    reportFailure: false,
  });
  const titleOf = (id: string) =>
    projects.find((project) => project.environmentId === environmentId && project.id === id)?.title;
  const called = settingsNames(group, draft.entries, titleOf);
  const names = Object.keys(draft.entries).toSorted((a, b) =>
    called.entry(a).localeCompare(called.entry(b)),
  );
  const picked = pickedEntry(names, entry);
  const placed = shownFields(
    placedFields(declaration, picked),
    group.values,
    draft,
    problems,
    group.outside,
  );
  const changed = changedCount(declaration, group.values, draft);
  const waiting = waitingEntries(group, draft);
  const [adding, setAdding] = useState(false);

  // A shared text is the same whichever entry the address names, or none, as older links do.
  const openText =
    brief === null
      ? undefined
      : [...placed.first, ...placed.more].find(
          ({ entry: at, field }) =>
            isBrief(field) &&
            briefId(declaration.name, field) === brief &&
            (at === null || at === entry),
        );

  const clearFailed = () => {
    if (failedRef.current !== null) toastManager.close(failedRef.current);
    failedRef.current = null;
  };
  const fail = (error: unknown) => {
    clearFailed();
    if (isSettingsError(error)) setProblems(error.problems);
    failedRef.current = toastManager.add({
      type: "error",
      title: gt`Nothing was saved`,
      description: error instanceof Error ? error.message : String(error),
    });
  };
  const saveNow = async () => {
    if (busy || changed === 0) return;
    onPending("saving");
    onCarry(null);
    const result = await save({
      environmentId,
      input: { name: declaration.name, baseVersion: group.version, values: draft },
    });
    onPending(result._tag === "Success" ? result.value.version : null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) fail(squashAtomCommandFailure(result));
      return;
    }
    clearFailed();
    setProblems([]);
  };
  // One text saved on its own page: the server's values with it, and none of the form's other
  // edits, which are made again on the version this save makes.
  const saveBrief = async (field: WorkflowSettingsField, text: string) => {
    if (busy || edit === null) return;
    const at = openText?.entry ?? null;
    if (at !== null && group.values.entries[at] === undefined) {
      setDraft((current) => withField(current, at, field.key, text));
      onEdit(null);
      return;
    }
    const { values, carried: edits } = savedAlone(group, draft, at, field.key, text);
    onPending("saving");
    // By the time the save answers, another text may be open: only this edit hears of it.
    const sent: BriefEdit = { ...edit, saving: true };
    const answered = (change: Partial<BriefEdit>) =>
      onEdit((current) => (current === sent ? { ...sent, saving: false, ...change } : current));
    onEdit(sent);
    // Before the save: the new version can be listed before the save answers.
    onCarry(edits);
    const result = await save({
      environmentId,
      input: { name: declaration.name, baseVersion: group.version, values },
    });
    onPending(result._tag === "Success" ? result.value.version : null);
    if (result._tag === "Failure") {
      answered({});
      if (!isAtomCommandInterrupted(result)) fail(squashAtomCommandFailure(result));
      return;
    }
    clearFailed();
    setProblems([]);
    answered({ made: result.value.version });
  };
  const undoNow = async (version: number) => {
    if (busy) return;
    onPending("saving");
    onCarry(null);
    const result = await undo({
      environmentId,
      input: { name: declaration.name, baseVersion: group.version, version },
    });
    onPending(result._tag === "Success" ? result.value.version : null);
    if (result._tag === "Success") {
      clearFailed();
    } else if (!isAtomCommandInterrupted(result)) fail(squashAtomCommandFailure(result));
  };

  const setEntry = (
    name: string,
    change: (entry: WorkflowSettingsEntry) => WorkflowSettingsEntry,
  ) => setDraft((current) => withEntry(current, name, change));

  const shownEntry = picked === null ? undefined : draft.entries[picked];
  const savedEntry = picked === null ? undefined : group.values.entries[picked];
  const shownWaiting = picked !== null && waiting.has(picked);
  // Only an entry added in the app can be taken out here: the files bring back one they list.
  const removable = picked !== null && (shownWaiting || savedEntry === undefined);
  const addEntry = (name: string, from: string | null) => {
    setDraft((current) => ({
      ...current,
      entries: {
        ...current.entries,
        [name]: newEntry(declaration, from === null ? undefined : current.entries[from]),
      },
    }));
    onPickEntry(name);
  };
  // A project of the loop needs more than its settings, so its setup makes the entry.
  const setsUp = declaration.name === PROJECT_SETTINGS;
  const addButton =
    declaration.entryNoun === undefined ? null : (
      <Button
        size="sm"
        variant="ghost"
        className="w-full justify-start"
        disabled={!setsUp && (!canSave || busy)}
        onClick={() => (setsUp ? onSetUpProject() : setAdding(true))}
      >
        <PlusIcon />
        {setsUp ? (
          <T>Set up a project</T>
        ) : (
          <T>
            Add <Var>{declaration.entryNoun}</Var>
          </T>
        )}
      </Button>
    );
  const removeEntry = (name: string) => {
    setDraft((current) => ({
      ...current,
      entries: Object.fromEntries(
        Object.entries(current.entries).filter(([other]) => other !== name),
      ),
    }));
    onPickEntry(null);
  };
  /** The values beside a field: those of its entry, or the shared ones. */
  const valuesAt = (at: string | null) =>
    at === null ? draft.shared : (draft.entries[at]?.values ?? {});
  const projectOf = ({ entry: at, field }: PlacedField) => {
    const project = field.project === undefined ? undefined : valuesAt(at)[field.project];
    return typeof project === "string" ? (project as ProjectId) : null;
  };
  const zoneOf = ({ entry: at, field }: PlacedField) =>
    zoneText(field, at === null ? declaration.shared : declaration.fields, valuesAt(at), m);

  // A new entry's text kept in the form is unsaved too: leaving the settings asks first.
  const keptText = names.some(
    (name) =>
      group.values.entries[name] === undefined &&
      declaration.fields.some(
        (field) =>
          isBrief(field) &&
          !field.confirm &&
          !sameValue(draft.entries[name]?.values[field.key], field.default),
      ),
  );
  useBlocker({
    shouldBlockFn: async ({ next }) =>
      keptText &&
      !(next.pathname === "/workflows" && "settings" in next.search) &&
      !(await (requestConfirmDialog(gt`Leave without saving? Your changes to this text are lost.`, {
        variant: "destructive",
      }) ?? Promise.resolve(false))),
    enableBeforeUnload: () => keptText,
  });

  if (openText !== undefined) {
    const { entry: at, field: openField } = openText;
    const saved = placedValue(draft, openText);
    // Over once the server lists the version its save made.
    const shownEdit =
      edit !== null &&
      edit.entry === at &&
      edit.field === openField.key &&
      (edit.made === null || group.version < edit.made)
        ? edit
        : null;
    return (
      <WorkflowSettingsBriefPage
        entry={at}
        called={at === null ? null : called.entry(at)}
        field={openField}
        saved={typeof saved === "string" ? saved : ""}
        edit={shownEdit}
        unsavedEntry={at !== null && savedEntry === undefined}
        locked={!canSave || busy}
        away={away}
        problems={problemsAt(problems, at, openField.key).map((problem) => problem.message)}
        readOnly={openField.confirm ? <ReadOnlyNote /> : null}
        onBack={() => onOpenBrief(picked ?? "", null)}
        onEdit={(next) => onEdit(next === null ? null : { ...next, name: declaration.name })}
        onSave={(text) => void saveBrief(openField, text)}
      />
    );
  }
  // Another settings' text has the page to itself; this form keeps its edits meanwhile.
  if (brief !== null && !brief.startsWith(`${declaration.name}/`)) return null;

  const folded = foldedNotes(placed.more, group.values, draft, problems);
  const moreOpen = more ?? startsOpen(folded.notes);
  // Open for what was missing or wrong, it stays so once that is put right: the person is in it.
  const keepMore = () => {
    if (more === null && moreOpen) onMore(true);
  };
  const sectionsOf = (listed: ReadonlyArray<PlacedField>) =>
    [null, ...(picked === null ? [] : [picked])].toReversed().flatMap((at) => {
      const own = listed.filter((one) => one.entry === at);
      return fieldGroups(own.map(({ field }) => field)).map(({ group: title, fields }) => ({
        at,
        title: title ?? (at === null && picked !== null ? gt`Shared by all` : declaration.title),
        fields,
      }));
    });
  const sections = (listed: ReadonlyArray<PlacedField>) =>
    sectionsOf(listed).map(({ at, title, fields }) => (
      <SettingsSection key={`${at ?? ""}/${title}`} title={title}>
        {fields.map((field) => {
          const one = { entry: at, field };
          const value = placedValue(draft, one);
          const saved = placedValue(group.values, one);
          const found = problemsAt(problems, at, field.key);
          return isBrief(field) ? (
            <BriefRow
              key={field.key}
              id={briefId(declaration.name, field)}
              field={field}
              value={value}
              changed={!sameValue(value, saved)}
              problems={found}
              returnToRef={returnToRef}
              onOpen={(id) => {
                keepMore();
                onOpenBrief(picked ?? "", id);
              }}
            />
          ) : (
            <FieldRow
              // Per entry, so a control's own state never carries over to another entry.
              key={`${discards}/${at ?? ""}/${field.key}`}
              field={field}
              value={value}
              saved={saved}
              zone={zoneOf(one)}
              problems={found}
            >
              <FieldControl
                environmentId={environmentId}
                field={field}
                value={value}
                project={projectOf(one)}
                found={foundFor(group, at, field, draft)}
                asks={
                  at === null
                    ? undefined
                    : {
                        settings: declaration.name,
                        entry: at,
                        first: savedFirst(group, at, field, draft),
                      }
                }
                disabled={!canSave || busy || field.confirm}
                onChange={(next) => {
                  keepMore();
                  setDraft((current) => withField(current, at, field.key, next));
                }}
              />
            </FieldRow>
          );
        })}
      </SettingsSection>
    ));
  const moreSections = sectionsOf(placed.more);

  return (
    <div className="mx-auto w-full max-w-5xl px-3 py-4 sm:px-6 sm:py-6">
      <div className="mb-4 space-y-1 px-1">
        <h2 className="text-lg font-semibold">{declaration.title}</h2>
        {declaration.description ? (
          <p className="text-sm text-muted-foreground">{declaration.description}</p>
        ) : null}
      </div>
      <div className="flex flex-col gap-4 md:grid md:grid-cols-[13rem_minmax(0,1fr)] md:items-start md:gap-6">
        <nav aria-label={gt`Settings to show`} className="md:sticky md:top-4">
          {/* Narrow, the entries are a picker above the form; wide, a list beside it. */}
          <div className="md:hidden">
            {picked === null ? null : (
              <Select value={picked} onValueChange={(value) => onPickEntry(value)}>
                <SelectTrigger size="sm" aria-label={gt`Settings to show`}>
                  <SelectValue>{called.entry(picked)}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {names.map((name) => (
                    <SelectItem key={name} value={name}>
                      {called.entry(name)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            )}
          </div>
          {addButton === null ? null : <div className="mt-1 md:hidden">{addButton}</div>}
          <ul className="hidden space-y-0.5 md:block">
            {names.map((name) => (
              <li key={name}>
                <button
                  type="button"
                  aria-current={picked === name ? "page" : undefined}
                  onClick={() => onPickEntry(name)}
                  className="flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-sm hover:bg-accent aria-[current=page]:bg-accent aria-[current=page]:font-medium"
                >
                  <span className="truncate">{called.entry(name)}</span>
                  {waiting.has(name) ? (
                    <Badge variant="outline">
                      <T context="a workflow project that waits for the server's files">Waiting</T>
                    </Badge>
                  ) : draft.entries[name]?.on === false ? (
                    <Badge variant="outline">
                      <T context="a workflow project turned off">Off</T>
                    </Badge>
                  ) : null}
                </button>
              </li>
            ))}
            {addButton === null ? null : <li>{addButton}</li>}
          </ul>
          {adding && declaration.entryNoun !== undefined ? (
            <AddEntryDialog
              noun={declaration.entryNoun}
              names={names}
              called={called}
              onAdd={addEntry}
              onClose={() => setAdding(false)}
            />
          ) : null}
        </nav>

        <div className="min-w-0 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3 px-1">
            <div className="flex min-w-0 items-center gap-3">
              <h3 className="truncate text-base font-semibold">
                {picked === null ? declaration.title : called.entry(picked)}
              </h3>
              {picked === null || shownEntry === undefined ? null : (
                <label className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Switch
                    checked={shownEntry.on}
                    disabled={!canSave || busy || (shownWaiting && !shownEntry.on)}
                    onCheckedChange={(on) => setEntry(picked, (current) => ({ ...current, on }))}
                    aria-label={gt`Starts runs`}
                  />
                  {shownEntry.on ? (
                    <T context="a workflow project that starts runs">On</T>
                  ) : (
                    <T context="a workflow project turned off">Off</T>
                  )}
                </label>
              )}
            </div>
            <div className="flex items-center gap-2">
              {removable ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!canSave || busy}
                  onClick={() => removeEntry(picked)}
                >
                  <Trash2Icon />
                  <T context="take a workflow project out of the settings">Remove</T>
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="outline"
                disabled={changed === 0 || busy}
                onClick={() => {
                  setDraft(group.values);
                  setProblems([]);
                  setDiscards((count) => count + 1);
                }}
              >
                <T>Discard</T>
              </Button>
              <Button
                size="sm"
                disabled={changed === 0 || busy || !canSave}
                onClick={() => void saveNow()}
              >
                {gt`${plural(
                  { changed },
                  {
                    "=0": "Save",
                    one: part`Save ${{ changed }} change`,
                    other: part`Save ${{ changed }} changes`,
                  },
                )}`}
              </Button>
            </div>
          </div>
          {group.runsUnderWay === 0 && changed === 0 ? null : (
            <p className="rounded-md bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
              {group.runsUnderWay > 0 ? (
                <T>
                  Runs under way (<Var>{group.runsUnderWay}</Var>) keep the settings they started
                  with. A change applies to runs that start after you save.
                </T>
              ) : (
                <T>
                  A change applies to runs that start after you save. Runs keep what they started
                  with.
                </T>
              )}
            </p>
          )}
          {shownWaiting && group.waiting !== undefined ? (
            <p className="px-1 text-sm text-muted-foreground">
              <T>
                It stays off until the server has it on its list. Its read-only settings come from
                there too.
              </T>
            </p>
          ) : shownEntry !== undefined && !shownEntry.on ? (
            <p className="px-1 text-sm text-muted-foreground">
              <T>Turned off: no new runs start for it. Its settings are kept.</T>
            </p>
          ) : null}
          {problemsAt(problems, picked, null).map((problem) => (
            <p
              key={problem.message}
              className="px-1 text-sm text-destructive-foreground"
              role="alert"
            >
              {problem.message}
            </p>
          ))}
          {problemsAt(problems, null, null)
            .filter(() => picked !== null)
            .map((problem) => (
              <p
                key={problem.message}
                className="px-1 text-sm text-destructive-foreground"
                role="alert"
              >
                {problem.message}
              </p>
            ))}

          {picked === null || group.outside === undefined ? null : (
            <BeforeItRuns outside={group.outside} entry={picked} saved={savedEntry !== undefined} />
          )}
          {sections(placed.first)}
          {placed.more.length === 0 ? null : (
            <WorkflowSettingsMore
              open={moreOpen}
              onOpenChange={onMore}
              groups={moreSections.map(({ title }) => title)}
              notes={folded.notes}
              others={folded.others}
              sharedTitle={gt`Shared by all`}
              zoneOf={zoneOf}
              names={called}
            >
              {sections(placed.more)}
            </WorkflowSettingsMore>
          )}
          {group.outside === undefined ? null : <Outside outside={group.outside} entry={picked} />}

          <History
            environmentId={environmentId}
            group={group}
            // The saved ones: an edit not saved yet renames nothing that was.
            called={settingsNames(group, group.values.entries, titleOf)}
            onUndo={(version) => void undoNow(version)}
            busy={busy || !canSave}
          />
        </div>
      </div>
    </div>
  );
}

function AddEntryDialog({
  noun,
  names,
  called,
  onAdd,
  onClose,
}: {
  readonly noun: string;
  readonly names: ReadonlyArray<string>;
  readonly called: SettingsNames;
  readonly onAdd: (name: string, from: string | null) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [name, setName] = useState("");
  const [from, setFrom] = useState<string>(NONE);
  const [tried, setTried] = useState(false);
  const problem = newEntryProblem(name.trim(), names);
  const add = () => {
    setTried(true);
    if (problem !== null) return;
    onAdd(name.trim(), from === NONE ? null : from);
    onClose();
  };
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>
              Add <Var>{noun}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            <T>
              It starts off. Pick its settings and save: the page then says what it still needs
              before it can run. Read-only settings are never copied.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="workflow-settings-add-entry"
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              add();
            }}
          >
            <div className="grid gap-1.5">
              <label htmlFor="workflow-settings-entry-name" className="text-sm font-medium">
                <T>Name</T>
              </label>
              <Input
                id="workflow-settings-entry-name"
                autoFocus
                value={name}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => setName(event.target.value)}
              />
              <p
                className={
                  tried && problem !== null
                    ? "text-xs text-destructive-foreground"
                    : "text-xs text-muted-foreground"
                }
                role={tried && problem !== null ? "alert" : undefined}
              >
                {tried && problem === "taken" ? (
                  <T>That name is taken.</T>
                ) : (
                  <T>Letters, digits, dashes and underscores, starting with a letter or digit.</T>
                )}
              </p>
            </div>
            {names.length === 0 ? null : (
              <div className="grid gap-1.5">
                <span className="text-sm font-medium">
                  <T>Start from</T>
                </span>
                <Select value={from} onValueChange={(value) => setFrom(value ?? NONE)}>
                  <SelectTrigger size="sm" aria-label={gt`Start from`}>
                    <SelectValue>
                      {from === NONE
                        ? gt`The defaults`
                        : gt`A copy of ${{ from: called.entry(from) }}`}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value={NONE}>
                      <T>The defaults</T>
                    </SelectItem>
                    {names.map((other) => (
                      <SelectItem key={other} value={other}>
                        {gt`A copy of ${{ from: called.entry(other) }}`}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            )}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form="workflow-settings-add-entry">
            <T context="add a workflow project to the settings">Add</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** What an entry still needs on the server, or no one can tell from here; nothing when all is there. */
function BeforeItRuns({
  outside,
  entry,
  saved,
}: {
  readonly outside: WorkflowSettingsOutside;
  readonly entry: string;
  readonly saved: boolean;
}) {
  const gt = useGT();
  const items = neededOnServer(outside, entry);
  if (items.length === 0 && saved) return null;
  return (
    <SettingsSection title={gt`Before it can run`}>
      {items.length === 0 ? (
        <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
          <T>Save it to see what it needs on the server.</T>
        </p>
      ) : (
        <ul className="space-y-2.5 px-3 py-3 sm:px-4">
          {items.map((item) => (
            <li key={item.label} className="flex gap-2 text-sm">
              {item.done === false ? (
                <CircleAlertIcon className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
              ) : (
                <CircleHelpIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              )}
              <div className="min-w-0 space-y-0.5">
                <p>
                  {item.label}{" "}
                  <span className="text-xs text-muted-foreground">
                    {item.done === false ? (
                      <T context="a checklist item still to do">To do</T>
                    ) : (
                      <T context="a checklist item the app can't check">
                        Can't be checked from here
                      </T>
                    )}
                  </span>
                </p>
                {item.how === undefined ? null : (
                  <p className="text-xs text-muted-foreground">{item.how}</p>
                )}
              </div>
            </li>
          ))}
          {outside.guide === undefined ? null : (
            <li className="text-xs">
              <GuideLink guide={outside.guide} />
            </li>
          )}
        </ul>
      )}
    </SettingsSection>
  );
}

function GuideLink({ guide }: { readonly guide: NonNullable<WorkflowSettingsOutside["guide"]> }) {
  return (
    <InlineButton render={<a href={guide.url} target="_blank" rel="noreferrer noopener" />}>
      {guide.title}
      <ExternalLinkIcon aria-hidden className="size-3" />
    </InlineButton>
  );
}

/** What the workflow says is set outside the app, read-only: an entry's values, then all entries'. */
function Outside({
  outside,
  entry,
}: {
  readonly outside: WorkflowSettingsOutside;
  readonly entry: string | null;
}) {
  const own = entry === null ? [] : (outside.entries[entry]?.items ?? []);
  // Once on the page: what an entry still needs links it too.
  const guide = neededOnServer(outside, entry).length > 0 ? undefined : outside.guide;
  const change = outside.guide === undefined && outside.change !== "" ? outside.change : undefined;
  if (
    outside.problem === null &&
    own.length + outside.shared.length === 0 &&
    guide === undefined &&
    change === undefined
  ) {
    return null;
  }
  return (
    <SettingsSection
      title={outside.title}
      icon={<LockIcon className="size-3.5" />}
      description={guide === undefined ? change : <GuideLink guide={guide} />}
    >
      {outside.problem === null ? null : (
        <p className="px-3 py-3 text-sm text-warning-foreground sm:px-4" role="status">
          {outside.problem}
        </p>
      )}
      {[...own, ...outside.shared].map((item) => (
        <div
          key={item.label}
          className="flex flex-col gap-1 px-3 py-2.5 text-sm sm:flex-row sm:justify-between sm:gap-6 sm:px-4"
        >
          <span className="text-muted-foreground">{item.label}</span>
          <span className="min-w-0 break-words font-medium sm:text-right">{item.value}</span>
        </div>
      ))}
    </SettingsSection>
  );
}

function ReadOnlyNote() {
  return (
    <p className="text-xs text-muted-foreground">
      <T>
        A change here loosens a check, so it needs your confirmation. Until the app can ask for
        that, change it in the workflow's files on the server.
      </T>
    </p>
  );
}

/** A long text as one row: its name and what it is for. It opens on its own page. */
function BriefRow({
  id,
  field,
  value,
  changed,
  problems,
  returnToRef,
  onOpen,
}: {
  readonly id: string;
  readonly field: WorkflowSettingsField;
  readonly value: Json | undefined;
  readonly changed: boolean;
  readonly problems: ReadonlyArray<WorkflowSettingsProblem>;
  readonly returnToRef: RefObject<string | null>;
  readonly onOpen: (id: string) => void;
}) {
  return (
    <button
      type="button"
      // Back from its page, the row is where the eye and the keyboard left it.
      ref={(row) => {
        if (row === null || returnToRef.current !== id) return;
        returnToRef.current = null;
        row.scrollIntoView({ block: "center" });
        row.focus({ preventScroll: true });
      }}
      onClick={() => {
        returnToRef.current = id;
        onOpen(id);
      }}
      className="flex w-full items-center gap-3 px-3 py-3 text-left hover:bg-accent/50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4"
    >
      <span className="min-w-0 flex-1 space-y-0.5">
        <span className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium">{field.title}</span>
          {changed ? (
            <Badge variant="warning">
              <T context="a setting edited and not saved yet">Changed</T>
            </Badge>
          ) : null}
          {field.confirm ? (
            <Badge variant="outline">
              <LockIcon />
              <T context="a setting the app cannot change">Read only</T>
            </Badge>
          ) : null}
        </span>
        {field.help ? (
          <span className="block text-xs text-muted-foreground">{field.help}</span>
        ) : null}
        {isEmptyText(value) ? (
          <span className="block text-sm text-muted-foreground">
            <T context="a long text with nothing in it">Empty</T>
          </span>
        ) : null}
        {problems.map((problem) => (
          <span
            key={problem.message}
            className="block text-xs text-destructive-foreground"
            role="alert"
          >
            {problem.message}
          </span>
        ))}
      </span>
      <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
    </button>
  );
}

export function FieldRow({
  field,
  value,
  saved,
  zone,
  problems,
  children,
}: {
  readonly field: WorkflowSettingsField;
  readonly value: Json | undefined;
  readonly saved: Json | undefined;
  /** For a time of day: the zone it is in. */
  readonly zone: string | null;
  readonly problems: ReadonlyArray<WorkflowSettingsProblem>;
  readonly children: ReactNode;
}) {
  const changed = !sameValue(value, saved);
  const shownDefault = field.default === undefined ? null : valueText(field, field.default);
  return (
    <div className="flex flex-col gap-2 px-3 py-3 sm:px-4 md:flex-row md:items-start md:justify-between md:gap-6">
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium">{field.title}</span>
          {changed ? (
            <Badge variant="warning">
              <T context="a setting edited and not saved yet">Changed</T>
            </Badge>
          ) : null}
          {field.confirm ? (
            <Badge variant="outline">
              <LockIcon />
              <T context="a setting the app cannot change">Read only</T>
            </Badge>
          ) : null}
        </div>
        {field.help ? <p className="text-xs text-muted-foreground">{field.help}</p> : null}
        {field.confirm ? <ReadOnlyNote /> : null}
        {sameValue(value, field.default) ? null : shownDefault !== null ? (
          <p className="text-xs text-muted-foreground">
            <T>
              Default: <Var>{shownDefault}</Var>
            </T>
          </p>
        ) : field.kind === "switch" && field.default !== undefined ? (
          <p className="text-xs text-muted-foreground">
            {field.default === true ? <T>Default: on</T> : <T>Default: off</T>}
          </p>
        ) : null}
        {problems.map((problem) => (
          <p key={problem.message} className="text-xs text-destructive-foreground" role="alert">
            {problem.message}
          </p>
        ))}
      </div>
      <div className="w-full space-y-1 md:w-72">
        {children}
        {zone === null ? null : <p className="text-xs text-muted-foreground">{zone}</p>}
      </div>
    </div>
  );
}

export function FieldControl({
  environmentId,
  field,
  value,
  project,
  found,
  asks,
  asksPictures = true,
  disabled,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly field: WorkflowSettingsField;
  readonly value: Json | undefined;
  readonly project: ProjectId | null;
  /** What the server found it can be, for a field that says it does. */
  readonly found?: ReadonlyArray<WorkflowSettingsFound> | undefined;
  /** For a field of folders: whose they are. */
  readonly asks?: FolderAsks | undefined;
  /** Whether a reviewer's switch for pictures shows. */
  readonly asksPictures?: boolean;
  readonly disabled: boolean;
  readonly onChange: (value: Json | undefined) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  switch (field.kind) {
    case "switch":
      return (
        <Switch
          checked={value === true}
          disabled={disabled}
          onCheckedChange={(checked) => onChange(checked)}
          aria-label={field.title}
        />
      );
    case "number":
      return (
        <NumberField
          size="sm"
          value={typeof value === "number" ? value : null}
          min={field.min}
          max={field.max}
          step={1}
          disabled={disabled}
          onValueChange={(next) => onChange(next === null ? undefined : Math.round(next))}
          aria-label={field.title}
        >
          <NumberFieldGroup>
            <NumberFieldDecrement />
            <NumberFieldInput />
            <NumberFieldIncrement />
          </NumberFieldGroup>
        </NumberField>
      );
    case "span":
      return <SpanControl field={field} value={value} disabled={disabled} onChange={onChange} />;
    case "choice":
      if (field.from === "projects") {
        return (
          <ProjectChoice
            environmentId={environmentId}
            field={field}
            value={value}
            disabled={disabled}
            onChange={onChange}
          />
        );
      }
      if (field.from === "repos") {
        return (
          <RepoChoice
            environmentId={environmentId}
            field={field}
            value={value}
            project={project}
            disabled={disabled}
            onChange={onChange}
          />
        );
      }
      if (field.from === "branches") {
        return (
          <BranchChoice
            environmentId={environmentId}
            field={field}
            value={value}
            project={project}
            disabled={disabled}
            onChange={onChange}
          />
        );
      }
      if (field.from === "tracker-states") {
        return (
          <TrackerChoice
            environmentId={environmentId}
            field={field}
            value={value}
            project={project}
            disabled={disabled}
            onChange={onChange}
          />
        );
      }
      return (
        <OptionSelect
          field={field}
          value={value}
          options={field.options ?? []}
          disabled={disabled}
          onChange={onChange}
        />
      );
    case "choices":
      if (field.folders !== undefined) {
        return asks === undefined ? null : (
          <FoldersControl
            // A folder half added isn't another entry's, or another repository's.
            key={`${asks.entry}/${asks.first ?? ""}`}
            environmentId={environmentId}
            list={serverEnvironment.workflowSettingsChoices}
            field={field}
            asks={asks}
            value={value}
            disabled={disabled}
            onChange={onChange}
          />
        );
      }
      if (field.from !== "tracker-labels") {
        return (
          <MultiChoice
            field={field}
            value={value}
            known={field.options ?? []}
            problem={null}
            search={gt`Search`}
            empty={<T>No matches</T>}
            gone={<T>A saved choice this field no longer offers stays until you take it off.</T>}
            disabled={disabled}
            onChange={onChange}
          />
        );
      }
      return (
        <TrackerLabels
          environmentId={environmentId}
          field={field}
          value={value}
          project={project}
          disabled={disabled}
          onChange={onChange}
        />
      );
    case "model":
      return (
        <ModelControl
          environmentId={environmentId}
          field={field}
          value={value}
          project={project}
          disabled={disabled}
          onChange={onChange}
        />
      );
    case "model-slots":
      return (
        <ModelSlots
          asksPictures={asksPictures}
          environmentId={environmentId}
          field={field}
          value={value}
          project={project}
          disabled={disabled}
          onChange={onChange}
        />
      );
    case "text":
      if (field.found === true) {
        return (
          <OptionSelect
            field={field}
            value={value}
            options={
              found?.map(({ value: id, label, usedAt }) => ({
                value: id,
                label:
                  usedAt === undefined
                    ? label
                    : gt`${{ label }}, last used ${{ ago: formatRelativeTimeLabel(usedAt, m) }}`,
              })) ?? null
            }
            disabled={disabled}
            onChange={onChange}
          />
        );
      }
      return (
        <Input
          size="sm"
          value={typeof value === "string" ? value : ""}
          disabled={disabled}
          aria-label={field.title}
          onChange={(event) =>
            onChange(event.target.value === "" && field.optional ? undefined : event.target.value)
          }
        />
      );
    // Drawn as a BriefRow, which opens it on its own page.
    case "long-text":
      return null;
  }
}

/** A choice of `options`, keeping a saved value that is not among them, marked not found. */
function OptionSelect({
  field,
  value,
  options,
  disabled,
  problem,
  onChange,
}: {
  readonly field: WorkflowSettingsField;
  readonly value: Json | undefined;
  /** Null while the list is coming, or when it could not be read. */
  readonly options: ReadonlyArray<{ readonly value: string; readonly label: string }> | null;
  readonly disabled: boolean;
  readonly problem?: string | null;
  readonly onChange: (value: Json | undefined) => void;
}) {
  const gt = useGT();
  const saved = typeof value === "string" ? value : null;
  // Only a list that was read can say a saved value is no longer among its choices.
  const known = problem == null ? options : null;
  const listed = known ?? [];
  const unread = saved !== null && known === null;
  const missing =
    saved !== null && known !== null && !known.some((option) => option.value === saved);
  const label =
    saved === null
      ? (field.empty ?? gt`None`)
      : (listed.find((option) => option.value === saved)?.label ?? saved);
  return (
    <div className="space-y-1">
      <Select
        value={saved ?? NONE}
        disabled={disabled}
        onValueChange={(next) => {
          if (next === null) return;
          onChange(next === NONE ? undefined : next);
        }}
      >
        <SelectTrigger size="sm" aria-label={field.title}>
          <SelectValue>{label}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {field.optional ? <SelectItem value={NONE}>{field.empty ?? gt`None`}</SelectItem> : null}
          {missing ? (
            <SelectItem value={saved}>
              <T>
                <Var>{saved}</Var> (not found)
              </T>
            </SelectItem>
          ) : null}
          {unread ? <SelectItem value={saved}>{saved}</SelectItem> : null}
          {listed.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      {missing ? (
        <p className="text-xs text-warning-foreground">
          <T>The saved value is not among the choices now. It stays until you pick another.</T>
        </p>
      ) : null}
      {problem ? <p className="text-xs text-muted-foreground">{problem}</p> : null}
    </div>
  );
}

function SpanControl({
  field,
  value,
  disabled,
  onChange,
}: {
  readonly field: WorkflowSettingsField;
  readonly value: Json | undefined;
  readonly disabled: boolean;
  readonly onChange: (value: Json | undefined) => void;
}) {
  const gt = useGT();
  const spans = field.spans ?? [];
  const saved = typeof value === "string" ? value : null;
  const [custom, setCustom] = useState(saved !== null && !spans.includes(saved));
  const parts = spanParts(saved) ?? { amount: 1, unit: "hours" as SpanUnit };
  const unitLabel = (unit: SpanUnit) =>
    ({
      millis: gt`milliseconds`,
      seconds: gt`seconds`,
      minutes: gt`minutes`,
      hours: gt`hours`,
      days: gt`days`,
      weeks: gt`weeks`,
    })[unit];
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select
        value={custom ? CUSTOM : (saved ?? NONE)}
        disabled={disabled}
        onValueChange={(next) => {
          if (next === null) return;
          if (next === CUSTOM) {
            setCustom(true);
            return;
          }
          setCustom(false);
          onChange(next === NONE ? undefined : next);
        }}
      >
        <SelectTrigger size="sm" className="min-w-36 flex-1" aria-label={field.title}>
          <SelectValue>{custom ? gt`Custom` : (saved ?? field.empty ?? gt`None`)}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {field.optional ? <SelectItem value={NONE}>{field.empty ?? gt`None`}</SelectItem> : null}
          {spans.map((span) => (
            <SelectItem key={span} value={span}>
              {span}
            </SelectItem>
          ))}
          <SelectItem value={CUSTOM}>
            <T>Custom…</T>
          </SelectItem>
        </SelectPopup>
      </Select>
      {custom ? (
        <div className="flex items-center gap-2">
          <NumberField
            size="sm"
            className="w-24"
            value={parts.amount}
            min={1}
            step={1}
            disabled={disabled}
            aria-label={gt`Amount`}
            onValueChange={(next) => {
              if (next !== null && next >= 1) onChange(spanText(Math.round(next), parts.unit));
            }}
          >
            <NumberFieldGroup>
              <NumberFieldInput />
            </NumberFieldGroup>
          </NumberField>
          <Select
            value={parts.unit}
            disabled={disabled}
            onValueChange={(unit) => {
              if (unit !== null) onChange(spanText(parts.amount, unit as SpanUnit));
            }}
          >
            <SelectTrigger size="sm" className="w-28" aria-label={gt`Unit`}>
              <SelectValue>{unitLabel(parts.unit)}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {SPAN_UNITS.map((unit) => (
                <SelectItem key={unit} value={unit}>
                  {unitLabel(unit)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      ) : null}
    </div>
  );
}

interface SourceProps {
  readonly environmentId: EnvironmentId;
  readonly field: WorkflowSettingsField;
  readonly value: Json | undefined;
  readonly project?: ProjectId | null;
  readonly disabled: boolean;
  readonly onChange: (value: Json | undefined) => void;
}

function ProjectChoice({ environmentId, field, value, disabled, onChange }: SourceProps) {
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  // Until the server's projects have come, the list says nothing about a saved one.
  const arrived = useEnvironmentShellHasSnapshot(environmentId);
  return (
    <OptionSelect
      field={field}
      value={value}
      options={
        arrived ? projects.map((project) => ({ value: project.id, label: project.title })) : null
      }
      disabled={disabled}
      onChange={onChange}
    />
  );
}

/** A repository the project's git remotes name; typed only when its checkout has none on GitHub. */
function RepoChoice({ environmentId, field, value, project, disabled, onChange }: SourceProps) {
  const gt = useGT();
  const choices = useEnvironmentQuery(
    project == null
      ? null
      : serverEnvironment.workflowSettingsChoices({
          environmentId,
          input: { from: "repos", project },
        }),
    useMessages(),
  );
  const problem =
    project == null
      ? gt`Pick the project first.`
      : (choices.error ?? choices.data?.problem ?? null);
  if (choices.data?.typed === true) {
    return (
      <div className="space-y-1">
        <Input
          size="sm"
          value={typeof value === "string" ? value : ""}
          disabled={disabled}
          aria-label={field.title}
          placeholder="owner/name"
          onChange={(event) =>
            onChange(event.target.value === "" && field.optional ? undefined : event.target.value)
          }
        />
        {problem ? <p className="text-xs text-muted-foreground">{problem}</p> : null}
      </div>
    );
  }
  return (
    <OptionSelect
      field={field}
      value={value}
      options={choices.data?.choices ?? null}
      disabled={disabled}
      problem={problem}
      onChange={onChange}
    />
  );
}

function TrackerChoice({ environmentId, field, value, project, disabled, onChange }: SourceProps) {
  const gt = useGT();
  const choices = useEnvironmentQuery(
    project == null || field.from !== "tracker-states"
      ? null
      : serverEnvironment.workflowSettingsChoices({
          environmentId,
          input: { from: "tracker-states", project },
        }),
    useMessages(),
  );
  const problem =
    project == null
      ? gt`Pick the project first.`
      : (choices.error ?? choices.data?.problem ?? null);
  return (
    <OptionSelect
      field={field}
      value={value}
      options={choices.data?.choices ?? null}
      disabled={disabled}
      problem={choices.data === null && choices.error === null && project != null ? null : problem}
      onChange={onChange}
    />
  );
}

function TrackerLabels({ environmentId, field, value, project, disabled, onChange }: SourceProps) {
  const gt = useGT();
  const choices = useEnvironmentQuery(
    project == null
      ? null
      : serverEnvironment.workflowSettingsChoices({
          environmentId,
          input: { from: "tracker-labels", project },
        }),
    useMessages(),
  );
  return (
    <MultiChoice
      field={field}
      value={value}
      known={choices.data?.choices ?? null}
      problem={
        project == null
          ? gt`Pick the project first.`
          : (choices.error ?? choices.data?.problem ?? null)
      }
      search={gt`Search labels`}
      empty={<T>No labels</T>}
      gone={<T>A saved label the tracker no longer lists stays until you take it off.</T>}
      disabled={disabled}
      onChange={onChange}
    />
  );
}

/** Several of a list, searchable; `known` is null while the list is still coming. */
function MultiChoice({
  field,
  value,
  known,
  problem,
  search,
  empty,
  gone,
  disabled,
  onChange,
}: {
  readonly field: WorkflowSettingsField;
  readonly value: Json | undefined;
  readonly known: ReadonlyArray<{ readonly value: string; readonly label: string }> | null;
  readonly problem: string | null;
  readonly search: string;
  readonly empty: ReactNode;
  readonly gone: ReactNode;
  readonly disabled: boolean;
  readonly onChange: (value: Json | undefined) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const saved = Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
  const listed = known?.map((choice) => choice.value) ?? [];
  const label = (item: string) => known?.find((choice) => choice.value === item)?.label ?? item;
  // Saved values stay whether or not the list has them now.
  const items = [...new Set([...saved, ...listed])];
  const shown = items.filter((item) =>
    label(item).toLowerCase().includes(query.trim().toLowerCase()),
  );
  // Only a whole list, read without a problem, can say a saved value is no longer on it.
  const missing =
    known === null || problem !== null ? [] : saved.filter((item) => !listed.includes(item));
  return (
    <div className="space-y-1">
      <Combobox
        multiple
        items={items}
        filteredItems={shown}
        value={saved}
        inputValue={query}
        onInputValueChange={setQuery}
        disabled={disabled}
        onValueChange={(next) => onChange([...next])}
      >
        <ComboboxTrigger
          render={<Button variant="outline" size="sm" />}
          className="w-full justify-between"
          aria-label={field.title}
        >
          <span className="truncate">
            {saved.length === 0 ? gt`None` : saved.map(label).join(", ")}
          </span>
          <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
        </ComboboxTrigger>
        <ComboboxPopup align="start" className="w-72">
          <ComboboxSearchInput placeholder={search} />
          <ComboboxEmpty>{empty}</ComboboxEmpty>
          <ComboboxList>
            {(item: string) => (
              <ComboboxItem key={item} value={item}>
                {missing.includes(item) ? (
                  <T>
                    <Var>{item}</Var> (not found)
                  </T>
                ) : (
                  label(item)
                )}
              </ComboboxItem>
            )}
          </ComboboxList>
        </ComboboxPopup>
      </Combobox>
      {problem ? <p className="text-xs text-muted-foreground">{problem}</p> : null}
      {missing.length > 0 ? <p className="text-xs text-warning-foreground">{gone}</p> : null}
    </div>
  );
}

function BranchChoice({ environmentId, field, value, project, disabled, onChange }: SourceProps) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const cwd =
    useProjects().find(
      (candidate) => candidate.environmentId === environmentId && candidate.id === project,
    )?.workspaceRoot ?? null;
  const arrived = useEnvironmentShellHasSnapshot(environmentId);
  const branches = usePaginatedBranches(
    { environmentId, cwd: open ? cwd : null, query },
    useMessages(),
  );
  const saved = typeof value === "string" ? value : null;
  // Looked up by name, as the list loads a page at a time: one past the pages loaded so far is
  // still a branch of the project.
  const lookup = useEnvironmentQuery(
    open && cwd !== null && saved !== null
      ? vcsEnvironment.listRefs({ environmentId, input: { cwd, query: saved, limit: 200 } })
      : null,
  );
  const names = branchNames(branches.refs);
  const shownSaved =
    saved !== null && !names.includes(saved) && saved.toLowerCase().includes(query.toLowerCase());
  const items = [
    ...(field.optional && query === "" ? [NONE] : []),
    ...(shownSaved ? [saved] : []),
    ...names,
  ];
  const missing =
    saved !== null &&
    lookup.error === null &&
    lookup.data !== null &&
    lookup.data.nextCursor === null &&
    !branchNames(lookup.data.refs).includes(saved);
  const hasNextPage = branches.data?.nextCursor != null;
  const close = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery("");
  };
  const pick = (name: string) => {
    onChange(name === NONE ? undefined : name);
    close(false);
  };
  return (
    <div className="space-y-1">
      <BranchPicker
        items={items}
        filteredItems={items}
        value={saved ?? (field.optional ? NONE : null)}
        query={query}
        onQueryChange={setQuery}
        open={open}
        onOpenChange={close}
        onSelectItem={pick}
        hasNextPage={hasNextPage}
        isFetchingNextPage={branches.isFetchingNextPage}
        onLoadNext={branches.loadNext}
        statusText={
          branches.error ??
          (branches.isLoadingFirstPage
            ? gt`Loading refs...`
            : branches.isFetchingNextPage
              ? gt`Loading more refs...`
              : null)
        }
        isLoadingRefs={branches.isLoadingFirstPage}
        popupProps={{ align: "start", side: "bottom", className: "flex w-72 flex-col" }}
        renderItem={(name, index) => (
          <ComboboxItem key={name} index={index} value={name} onClick={() => pick(name)}>
            {name === NONE ? <T>None</T> : name}
          </ComboboxItem>
        )}
      >
        <ComboboxTrigger
          disabled={disabled || cwd === null}
          render={<Button variant="outline" size="sm" />}
          className="w-full justify-between"
          aria-label={field.title}
        >
          <GitBranchIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="flex-1 truncate text-left">{saved ?? gt`None`}</span>
          <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
        </ComboboxTrigger>
      </BranchPicker>
      {cwd === null && arrived ? (
        <p className="text-xs text-muted-foreground">
          <T>The project isn't on this server, so its branches can't be listed.</T>
        </p>
      ) : null}
      {missing ? (
        <p className="text-xs text-warning-foreground">
          <T>
            <Var>{saved}</Var> is not a branch of the project now. It stays until you pick another.
          </T>
        </p>
      ) : null}
      {lookup.error === null ? null : (
        <p className="text-xs text-muted-foreground">{lookup.error}</p>
      )}
    </div>
  );
}

/** The reviewers: each its number, its model, its reasoning and whether it looks at pictures. */
function ModelSlots({
  environmentId,
  field,
  value,
  project,
  asksPictures,
  disabled,
  onChange,
}: SourceProps & { readonly asksPictures: boolean }) {
  const gt = useGT();
  const slots = modelSlots(value);
  // A server from before reviewers were set here holds which there are in its files.
  const fixed = field.fixedNames === true;
  return (
    <div className="space-y-3">
      {slots.map((slot, at) => {
        const number = at + 1;
        const title = gt`Reviewer ${{ number }}`;
        return (
          <div
            key={slot.name}
            role="group"
            aria-label={title}
            className="space-y-2 rounded-lg border border-border/70 p-3"
          >
            <div className="flex min-h-7 items-center justify-between gap-2">
              <span className="text-sm font-medium">{title}</span>
              {fixed ? null : (
                <span className="flex items-center gap-1">
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={disabled || at === 0}
                    aria-label={gt`Move reviewer ${{ number }} up`}
                    onClick={() => onChange(withMovedSlot(slots, slot.name, "up"))}
                  >
                    <ArrowUpIcon />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={disabled || at === slots.length - 1}
                    aria-label={gt`Move reviewer ${{ number }} down`}
                    onClick={() => onChange(withMovedSlot(slots, slot.name, "down"))}
                  >
                    <ArrowDownIcon />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={disabled || slots.length <= (field.min ?? 0)}
                    aria-label={gt`Remove reviewer ${{ number }}`}
                    onClick={() => onChange(withSlot(slots, slot.name, null))}
                  >
                    <Trash2Icon />
                  </Button>
                </span>
              )}
            </div>
            <ModelControl
              environmentId={environmentId}
              field={field}
              value={slot.model}
              project={project ?? null}
              disabled={disabled}
              onChange={(model) => {
                if (model !== undefined) onChange(withSlot(slots, slot.name, { model }));
              }}
            />
            {fixed || !asksPictures ? null : (
              <label className="flex items-center justify-between gap-3 text-sm">
                <T>Looks at pictures</T>
                <Switch
                  checked={slot.images === true}
                  disabled={disabled}
                  onCheckedChange={(images) => onChange(withSlot(slots, slot.name, { images }))}
                />
              </label>
            )}
          </div>
        );
      })}
      {fixed ? null : (
        <>
          <Button
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => onChange(withNewSlot(slots))}
          >
            <PlusIcon />
            <T>Add a reviewer</T>
          </Button>
          {field.min !== undefined && slots.length <= field.min ? (
            <p className="text-xs text-muted-foreground">
              <T>
                At least <Var>{field.min}</Var> stay. Add one to remove another.
              </T>
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}

function ModelControl({ environmentId, field, value, project, disabled, onChange }: SourceProps) {
  const gt = useGT();
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, project ?? null).map(
    offeredAsSetting,
  );
  const selection =
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as unknown as ModelSelection)
      : null;
  const entry = entries.find((candidate) => candidate.instanceId === selection?.instanceId);
  const offered = getCustomModelOptionsByInstance(
    settings,
    providers,
    selection?.instanceId ?? null,
    selection?.model ?? null,
  );
  // A saved model its instance no longer offers stays, shown as unavailable, not as another.
  const listedModels = selection === null ? [] : (offered.get(selection.instanceId) ?? []);
  const optionsByInstance =
    selection === null ||
    entry === undefined ||
    listedModels.some((option) => option.slug === selection.model)
      ? offered
      : new Map(offered).set(selection.instanceId, [
          ...listedModels,
          { slug: selection.model, name: selection.model, isUnavailable: true },
        ]);
  // What a step with no model runs on: the project's default model, or the server's.
  const setProject = useProjects().find(
    (candidate) => candidate.environmentId === environmentId && candidate.id === project,
  );
  const standard = field.optional
    ? resolveProjectSettings(settings, project ?? null, setProject).settings.defaultModelSelection
    : null;
  const standardModel =
    standard === null
      ? undefined
      : offered.get(standard.instanceId)?.find((option) => option.slug === standard.model);
  const standardName =
    standardModel === undefined
      ? standard?.model
      : getTriggerDisplayModelName(
          standardModel,
          entries.find((candidate) => candidate.instanceId === standard?.instanceId)?.driverKind,
        );
  // Only what the role can run, and the saved model, shown as unavailable where it can't.
  const pickable =
    field.models === undefined
      ? optionsByInstance
      : new Map(
          [...optionsByInstance].map(([instanceId, options]) => [
            instanceId,
            options.flatMap((option) =>
              isModelAmong(field.models, option.slug)
                ? [option]
                : instanceId === selection?.instanceId && option.slug === selection.model
                  ? [{ ...option, isUnavailable: true }]
                  : [],
            ),
          ]),
        );
  const listed =
    field.models === undefined
      ? entries
      : entries.filter((candidate) => (pickable.get(candidate.instanceId)?.length ?? 0) > 0);
  const nothingToPick =
    field.models !== undefined &&
    !listed.some(
      (candidate) =>
        isProviderInstancePickerReady(candidate) &&
        pickable
          .get(candidate.instanceId)
          ?.some((option) => isModelAmong(field.models, option.slug)),
    );
  // What the step would run on, where the field doesn't say of its own what none means.
  const runsOn = selection ?? (field.empty === undefined ? standard : null);
  const cantRun = runsOn !== null && !isModelAmong(field.models, runsOn.model);
  // With none set, the picker opens on the first agent with models to offer and marks none of them.
  const first = listed.find(isProviderInstancePickerReady) ?? listed[0];
  const shown = selection ?? (first ? { instanceId: first.instanceId, model: "" } : null);
  return (
    <div className="space-y-2">
      {selection === null && !field.optional ? (
        <p className="text-xs text-warning-foreground">
          <T>No model is set.</T>
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5">
        {shown === null ? null : (
          <ProviderModelPicker
            environmentId={environmentId}
            disabled={disabled}
            activeInstanceId={shown.instanceId}
            model={shown.model}
            lockedProvider={null}
            instanceEntries={listed}
            modelOptionsByInstance={pickable}
            isComposerOwned={false}
            opensOnModel
            namesInstances
            // As wide as the selects around it, and with their arrow.
            triggerClassName={cn(
              SETTINGS_PICKER_TRIGGER_CLASSNAME,
              "w-full text-left sm:max-w-none",
            )}
            triggerSuffix={
              <ChevronDownIcon
                aria-hidden
                data-composer-control-chevron
                className="order-last size-3.5"
              />
            }
            {...(selection === null
              ? {
                  triggerLabel: field.optional
                    ? (field.empty ??
                      (standardName === undefined
                        ? gt`Server's default`
                        : gt`Server's default (${{ model: standardName }})`))
                    : gt`Pick a model`,
                }
              : {})}
            onInstanceModelChange={(instanceId, model) => {
              if (instanceId === selection?.instanceId && model === selection.model) return;
              onChange(createModelSelection(instanceId, model) as unknown as Json);
            }}
          />
        )}
        {field.optional && selection !== null && !disabled ? (
          <Button size="sm" variant="ghost" onClick={() => onChange(undefined)}>
            {field.empty ?? gt`Use the server's default`}
          </Button>
        ) : null}
      </div>
      {nothingToPick ? (
        <p className="text-xs text-warning-foreground">
          <T>
            This server has no model that can run in this role (
            <Var>{field.models?.join(", ")}</Var>).
          </T>
        </p>
      ) : cantRun ? (
        <p className="text-xs text-warning-foreground">
          <T>
            <Var>
              {selection === null
                ? standardName
                : (optionsByInstance
                    .get(selection.instanceId)
                    ?.find((option) => option.slug === selection.model)?.name ?? selection.model)}
            </Var>{" "}
            can't run in this role on this server. Pick another model.
          </T>
        </p>
      ) : null}
      {selection !== null && entry === undefined ? (
        <p className="text-xs text-warning-foreground">
          <T>
            <Var>{selection.instanceId}</Var> is not on this server (not found)
          </T>
        </p>
      ) : null}
      <ModelTraits
        entry={entry ?? null}
        selection={selection}
        disabled={disabled}
        onChange={(options) => {
          if (selection === null) return;
          onChange(
            createModelSelection(selection.instanceId, selection.model, options) as unknown as Json,
          );
        }}
      />
    </div>
  );
}

/**
 * A model's reasoning as a choice of its own, always there: a model with no levels says so. Its
 * other options, such as its speed, stay together in one menu.
 */
function ModelTraits({
  entry,
  selection,
  disabled,
  onChange,
}: {
  readonly entry: ProviderInstanceEntry | null;
  readonly selection: ModelSelection | null;
  readonly disabled: boolean;
  readonly onChange: (options: ReadonlyArray<ProviderOptionSelection>) => void;
}) {
  const gt = useGT();
  const options = selection?.options ?? [];
  const known = entry?.models.some((model) => model.slug === selection?.model) === true;
  const reasoning =
    entry === null || selection === null
      ? undefined
      : getProviderOptionDescriptors({
          caps: getProviderModelCapabilities(
            entry.models,
            selection.model,
            entry.driverKind,
            selectsPlanAgent(selection.options),
          ),
          selections: options,
        }).find(isReasoningSelect);
  const level = getDescriptorStringValue(reasoning ?? null, selection);
  const levels = reasoning === undefined ? [] : selectableProviderOptionChoices(reasoning);
  // Everything but the reasoning, which each change here keeps as it is.
  const rest = options.filter((option) => option.id !== reasoning?.id);
  const kept = options.filter((option) => option.id === reasoning?.id);
  return (
    <>
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm">
          <T context="how hard a model thinks">Reasoning</T>
        </span>
        {selection === null ? (
          <span className="text-right text-xs text-muted-foreground">
            <T>Pick a model to choose its reasoning</T>
          </span>
        ) : reasoning === undefined || levels.length === 0 ? (
          <span className="text-right text-xs text-muted-foreground">
            {known ? <T>This model has no reasoning levels</T> : <T>Not known for this model</T>}
          </span>
        ) : (
          <Select
            value={level}
            disabled={disabled}
            onValueChange={(next) => {
              if (next !== null) onChange([...rest, { id: reasoning.id, value: next }]);
            }}
          >
            <SelectTrigger size="sm" className="w-36" aria-label={gt`Reasoning`}>
              <SelectValue>
                {reasoning.options.find((option) => option.id === level)?.label ??
                  level ??
                  gt`Pick a level`}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {levels.map((option) => (
                <SelectItem key={option.id} value={option.id}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        )}
      </div>
      {entry === null || selection === null ? null : (
        <TraitsPicker
          provider={entry.driverKind}
          models={entry.models.map((model) =>
            model.capabilities?.optionDescriptors === undefined
              ? model
              : {
                  ...model,
                  capabilities: {
                    ...model.capabilities,
                    optionDescriptors: model.capabilities.optionDescriptors.filter(
                      (descriptor) => descriptor.id !== reasoning?.id,
                    ),
                  },
                },
          )}
          model={selection.model}
          modelOptions={rest}
          allowPromptInjectedEffort={false}
          includePlanAgent={selectsPlanAgent(selection.options)}
          disabled={disabled}
          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
          onModelOptionsChange={(next) => onChange([...(next ?? []), ...kept])}
        />
      )}
    </>
  );
}

function History({
  environmentId,
  group,
  called,
  busy,
  onUndo,
}: {
  readonly environmentId: EnvironmentId;
  readonly group: WorkflowSettingsGroup;
  readonly called: SettingsNames;
  readonly busy: boolean;
  readonly onUndo: (version: number) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  return (
    <SettingsSection
      title={gt`History`}
      icon={<HistoryIcon className="size-4 text-muted-foreground" />}
    >
      {group.history.length === 0 ? (
        <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
          <T>Nothing was saved yet. The settings shown are the workflow's own.</T>
        </p>
      ) : (
        group.history.map((version) => (
          <div
            key={version.version}
            className="flex flex-col gap-1 px-3 py-2.5 sm:flex-row sm:items-start sm:justify-between sm:px-4"
          >
            <div className="min-w-0 space-y-0.5">
              <p className="text-xs text-muted-foreground">
                <T>
                  <Var>{formatRelativeTimeLabel(version.savedAt, m)}</Var> ·{" "}
                  <Var>{versionText(version)}</Var>
                </T>
              </p>
              <ul className="text-sm">
                {version.changes
                  .flatMap((change) => changeLines(group.declaration, change, providers, m, called))
                  .map((line) => (
                    <li key={line} className="break-words">
                      {line}
                    </li>
                  ))}
              </ul>
            </div>
            {version.version > 1 && version.changes.length > 0 ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => onUndo(version.version)}
              >
                <Undo2Icon />
                <T context="set back what one saved change did">Undo</T>
              </Button>
            ) : null}
          </div>
        ))
      )}
    </SettingsSection>
  );
}
