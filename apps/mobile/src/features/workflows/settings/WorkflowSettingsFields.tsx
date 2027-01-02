import { useAtomValue } from "@effect/atom-react";
import {
  branchNames,
  folderName,
  modelSlots,
  savedFolders,
  SPAN_UNITS,
  type SpanUnit,
  spanParts,
  spanText,
  withMovedSlot,
  withNewSlot,
  withSlot,
  type WorkflowSettingsJson as Json,
} from "@t3tools/client-runtime/workflow-settings";
import { pickOf } from "@t3tools/client-runtime/workflow-settings-picks";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderOptionDescriptor, ProviderOptionSelection } from "@t3tools/contracts/model";
import type {
  WorkflowSettingsField,
  WorkflowSettingsFound,
} from "@t3tools/contracts/workflowSettings";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { useNavigation } from "@react-navigation/native";
import {
  buildTraitsTriggerDisplay,
  getDescriptorStringValue,
  getPromptControlledTraits,
  isReasoningSelect,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import { createModelSelection, isModelAmong } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { ThemedSwitch } from "../../../components/ui/ThemedSwitch";
import { buildModelOptions, buildSettingModelOptions } from "../../../lib/modelOptions";
import {
  applyProviderOptionSelection,
  changedProviderOptions,
  resolveProviderOptionDescriptors,
} from "../../../lib/providerOptions";
import { useEnvironmentServerConfig, useProjects } from "../../../state/entities";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { environmentShell } from "../../../state/shell";
import { vcsEnvironment } from "../../../state/vcs";
import { FormField, PickerRow, SelectRow } from "../../settings/components/SettingsRows";
import { PickedNumber, PickedSites, PickedTimes, PickedZone } from "./WorkflowSettingsPicked";

/** The `name` of a target that is a choice of a project's setup, whose `entry` is the project. */
export const PROJECT_SETUP_FORM = "project-setup";

/** Where a field's value lives: the screens a field opens change it there. */
export type FieldTarget = {
  readonly environmentId: EnvironmentId;
  /** The settings group, as its workflow file declares it. */
  readonly name: string;
  /** The entry, or null for the shared fields. */
  readonly entry: string | null;
  readonly field: string;
  /** For a reviewer: its slot's name, which stays its own as others are added and removed. */
  readonly slot?: string;
  /** For a field of folders: the one whose choice is changed; none to add another. */
  readonly folder?: string;
};

// The native menus pass ids back as text: a value's id is VALUE plus the value, which the
// menu's own ids never start with.
const NONE = "t3:none";
const CUSTOM = "t3:custom";
const VALUE = "value:";

type Choice = { readonly value: string; readonly label: string };

interface ControlProps {
  readonly target: FieldTarget;
  readonly field: WorkflowSettingsField;
  readonly value: Json | undefined;
  readonly project: ProjectId | null;
  /** What the server found it can be, for a field that says it does. */
  readonly found?: ReadonlyArray<WorkflowSettingsFound> | undefined;
  /** For a number of times: the span that each one takes. */
  readonly takes?: Json | undefined;
  readonly disabled: boolean;
  /** Whether a reviewer's own switch for looking at pictures shows; a setup has none. */
  readonly asksPictures?: boolean;
  readonly onChange: (value: Json | undefined) => void;
}

function Note(props: { readonly children: ReactNode; readonly warning?: boolean }) {
  return (
    <Text
      className={
        props.warning
          ? "px-4 pb-2 text-sm text-warning-foreground"
          : "px-4 pb-2 text-sm text-foreground-muted"
      }
    >
      {props.children}
    </Text>
  );
}

export function FieldControl(props: ControlProps) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { field, value, disabled, onChange } = props;
  switch (field.kind) {
    case "switch":
      return (
        <View className="min-h-14 flex-row items-center gap-3 px-4 py-3">
          <Text textRole="body" className="min-w-0 flex-1 text-foreground">
            {field.title}
          </Text>
          <ThemedSwitch
            accessibilityLabel={field.title}
            value={value === true}
            disabled={disabled}
            onValueChange={(on) => onChange(on)}
          />
        </View>
      );
    case "number":
      return field.picks === undefined ? (
        <NumberInput {...props} />
      ) : (
        <PickedNumber {...props} takes={props.takes} />
      );
    case "span":
      return <SpanInput {...props} />;
    case "choice":
      if (field.from === "projects") return <ProjectChoice {...props} />;
      if (field.from === "repos") return <RepoChoice {...props} />;
      if (field.from === "branches") return <BranchChoice {...props} />;
      if (field.from === "tracker-states") return <TrackerChoice {...props} />;
      return <OptionRow {...props} options={field.options ?? []} problem={null} />;
    case "choices":
      if (field.folders !== undefined) return <FolderRows {...props} />;
      return <ChoicesRow {...props} />;
    case "model":
      return <ModelRow {...props} label={field.title} />;
    case "model-slots":
      return <ModelSlots {...props} />;
    case "text":
      if (field.found === true) {
        return (
          <OptionRow
            {...props}
            options={
              props.found?.map(({ value: id, label, usedAt }) => ({
                value: id,
                label:
                  usedAt === undefined
                    ? label
                    : gt`${{ label }}, last used ${{ ago: formatRelativeTimeLabel(usedAt, m) }}`,
              })) ?? null
            }
            problem={null}
          />
        );
      }
      switch (pickOf(field)) {
        case "zone":
          return (
            <PickedZone
              {...props}
              onOpen={() => navigation.navigate("WorkflowSettingsZone", props.target)}
            />
          );
        case "time":
          return <PickedTimes {...props} several={false} />;
        case "times":
          return <PickedTimes {...props} several />;
        case "sites":
          return <PickedSites {...props} />;
        case null:
      }
      return (
        <FormField
          label={field.title}
          value={typeof value === "string" ? value : ""}
          {...(field.optional ? { placeholder: gt`None` } : {})}
          disabled={disabled}
          onChange={(text) => onChange(text === "" && field.optional ? undefined : text)}
        />
      );
    case "long-text":
      // Read and edited on a screen of its own.
      return null;
  }
}

/**
 * Whole numbers: what is typed or pasted keeps only its digits, and a leading minus where the
 * field allows one, so the field shows what saves.
 */
function NumberInput({ field, value, disabled, onChange }: ControlProps) {
  const [text, setText] = useState(typeof value === "number" ? String(value) : "");
  const signed = field.min === undefined || field.min < 0;
  return (
    <FormField
      label={field.title}
      value={text}
      keyboardType={signed ? "numeric" : "number-pad"}
      disabled={disabled}
      onChange={(next) => {
        const typed = signed
          ? next.replace(/[^\d-]/g, "").replace(/(?!^)-/g, "")
          : next.replace(/\D/g, "");
        setText(typed);
        onChange(/^-?\d+$/.test(typed) ? Number(typed) : undefined);
      }}
    />
  );
}

function SpanInput({ field, value, disabled, onChange }: ControlProps) {
  const gt = useGT();
  const spans = field.spans ?? [];
  const saved = typeof value === "string" ? value : null;
  const [custom, setCustom] = useState(saved !== null && !spans.includes(saved));
  const parts = spanParts(saved) ?? { amount: 1, unit: "hours" as SpanUnit };
  const [amount, setAmount] = useState(String(parts.amount));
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
    <>
      <SelectRow
        label={field.title}
        value={custom ? gt`Custom` : (saved ?? field.empty ?? gt`None`)}
        actions={
          disabled
            ? []
            : [
                ...(field.optional
                  ? [
                      {
                        id: NONE,
                        title: field.empty ?? gt`None`,
                        state: !custom && saved === null ? ("on" as const) : undefined,
                      },
                    ]
                  : []),
                ...spans.map((span) => ({
                  id: span,
                  title: span,
                  state: !custom && span === saved ? ("on" as const) : undefined,
                })),
                { id: CUSTOM, title: gt`Custom…`, state: custom ? ("on" as const) : undefined },
              ]
        }
        onSelect={(id) => {
          if (id === CUSTOM) {
            setCustom(true);
            setAmount(String(parts.amount));
            return;
          }
          setCustom(false);
          onChange(id === NONE ? undefined : id);
        }}
      />
      {custom ? (
        <>
          <FormField
            label={gt`Amount`}
            value={amount}
            placeholder={String(parts.amount)}
            keyboardType="number-pad"
            disabled={disabled}
            borderTop
            onChange={(next) => {
              const digits = next.replace(/\D/g, "").replace(/^0+/, "");
              setAmount(digits);
              if (digits !== "") onChange(spanText(Number(digits), parts.unit));
            }}
          />
          <SelectRow
            label={gt`Unit`}
            value={unitLabel(parts.unit)}
            borderTop
            actions={
              disabled
                ? []
                : SPAN_UNITS.map((unit) => ({
                    id: unit,
                    title: unitLabel(unit),
                    state: unit === parts.unit ? ("on" as const) : undefined,
                  }))
            }
            onSelect={(unit) => {
              setAmount(String(parts.amount));
              onChange(spanText(parts.amount, unit as SpanUnit));
            }}
          />
        </>
      ) : null}
    </>
  );
}

/** A choice of `options`, keeping a saved value that is not among them, marked not found. */
function OptionRow({
  field,
  value,
  disabled,
  onChange,
  options,
  problem,
}: ControlProps & {
  /** Null while the list is coming, or when it could not be read. */
  readonly options: ReadonlyArray<Choice> | null;
  readonly problem: string | null;
}) {
  const gt = useGT();
  const saved = typeof value === "string" ? value : null;
  // Only a list that was read can say a saved value is no longer among its choices.
  const known = problem === null ? options : null;
  const listed = known ?? [];
  const missing =
    saved !== null && known !== null && !known.some((option) => option.value === saved);
  const label =
    saved === null
      ? (field.empty ?? gt`None`)
      : (listed.find((option) => option.value === saved)?.label ?? saved);
  return (
    <>
      <SelectRow
        label={field.title}
        value={missing ? gt`${{ value: label }} (not found)` : label}
        actions={
          disabled
            ? []
            : [
                ...(field.optional
                  ? [
                      {
                        id: NONE,
                        title: field.empty ?? gt`None`,
                        state: saved === null ? ("on" as const) : undefined,
                      },
                    ]
                  : []),
                // Listed or not, the saved value stays a choice.
                ...(saved !== null && !listed.some((option) => option.value === saved)
                  ? [
                      {
                        id: VALUE + saved,
                        title: missing ? gt`${{ value: saved }} (not found)` : saved,
                        state: "on" as const,
                      },
                    ]
                  : []),
                ...listed.map((option) => ({
                  id: VALUE + option.value,
                  title: option.label,
                  state: option.value === saved ? ("on" as const) : undefined,
                })),
              ]
        }
        onSelect={(id) => onChange(id.startsWith(VALUE) ? id.slice(VALUE.length) : undefined)}
      />
      {missing ? (
        <Note warning>
          <T>The saved value is not among the choices now. It stays until you pick another.</T>
        </Note>
      ) : null}
      {problem === null ? null : <Note>{problem}</Note>}
    </>
  );
}

function useShellArrived(environmentId: EnvironmentId) {
  return useAtomValue(environmentShell.hasSnapshotAtom(environmentId));
}

function ProjectChoice(props: ControlProps) {
  const { environmentId } = props.target;
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  // Until the server's projects have come, the list says nothing about a saved one.
  const arrived = useShellArrived(environmentId);
  return (
    <OptionRow
      {...props}
      options={
        arrived ? projects.map((project) => ({ value: project.id, label: project.title })) : null
      }
      problem={null}
    />
  );
}

function useSourceChoices(
  environmentId: EnvironmentId,
  project: ProjectId | null,
  /** Null asks for nothing. */
  from: "repos" | "tracker-states" | "tracker-labels" | null,
) {
  const gt = useGT();
  const choices = useEnvironmentQuery(
    project === null || from === null
      ? null
      : serverEnvironment.workflowSettingsChoices({ environmentId, input: { from, project } }),
  );
  return {
    data: choices.data,
    problem:
      from === null
        ? null
        : project === null
          ? gt`Pick the project first.`
          : (choices.error ?? choices.data?.problem ?? null),
  };
}

/** A repository the project's git remotes name; typed only when its checkout has none on GitHub. */
function RepoChoice(props: ControlProps) {
  const { field, value, disabled, onChange } = props;
  const choices = useSourceChoices(props.target.environmentId, props.project, "repos");
  if (choices.data?.typed === true) {
    return (
      <>
        <FormField
          label={field.title}
          value={typeof value === "string" ? value : ""}
          placeholder="owner/name"
          disabled={disabled}
          onChange={(text) => onChange(text === "" && field.optional ? undefined : text)}
        />
        {choices.problem === null ? null : <Note>{choices.problem}</Note>}
      </>
    );
  }
  return <OptionRow {...props} options={choices.data?.choices ?? null} problem={choices.problem} />;
}

function TrackerChoice(props: ControlProps) {
  const choices = useSourceChoices(props.target.environmentId, props.project, "tracker-states");
  return <OptionRow {...props} options={choices.data?.choices ?? null} problem={choices.problem} />;
}

/** Several of a list, picked on a screen of their own. */
function ChoicesRow({ target, field, value, project, disabled }: ControlProps) {
  const gt = useGT();
  const navigation = useNavigation();
  const { known, problem } = useChoiceList(target.environmentId, field, project);
  const saved = Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
  const missing = missingChoices(saved, known, problem);
  const label = (item: string) =>
    missing.includes(item)
      ? gt`${{ value: item }} (not found)`
      : (known?.find((option) => option.value === item)?.label ?? item);
  return (
    <>
      <PickerRow
        label={field.title}
        value={saved.length === 0 ? gt`None` : saved.map(label).join(", ")}
        disabled={disabled}
        onPress={() => navigation.navigate("WorkflowSettingsChoices", target)}
      />
      {missing.length > 0 ? (
        <Note warning>
          <ChoicesGone fromTracker={field.from === "tracker-labels"} />
        </Note>
      ) : null}
    </>
  );
}

/** Folders of the entry's repository, each with what is picked for it on a screen of its own. */
function FolderRows({ target, field, value, disabled }: ControlProps) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const saved = savedFolders(value);
  return (
    <>
      <Text textRole="body" className="px-4 pt-3 pb-1 text-foreground">
        {field.title}
      </Text>
      {saved.map(({ folder, name }) => (
        <PickerRow
          key={folder}
          label={folderName(folder, m)}
          value={name}
          disabled={disabled}
          onPress={() => navigation.navigate("WorkflowSettingsFolder", { ...target, folder })}
        />
      ))}
      <PickerRow
        label={gt`Add a folder`}
        value={saved.length === 0 ? gt`None` : ""}
        disabled={disabled}
        onPress={() => navigation.navigate("WorkflowSettingsFolder", target)}
      />
    </>
  );
}

/** A field's choices: its own list, or the project's tracker labels once they have come. */
export function useChoiceList(
  environmentId: EnvironmentId,
  field: WorkflowSettingsField,
  project: ProjectId | null,
) {
  const fromTracker = field.from === "tracker-labels";
  const choices = useSourceChoices(environmentId, project, fromTracker ? "tracker-labels" : null);
  return {
    known: fromTracker ? (choices.data?.choices ?? null) : (field.options ?? []),
    problem: choices.problem,
  };
}

/** Only a whole list, read without a problem, can say a saved value is no longer on it. */
export const missingChoices = (
  saved: ReadonlyArray<string>,
  known: ReadonlyArray<{ readonly value: string }> | null,
  problem: string | null,
) =>
  known === null || problem !== null
    ? []
    : saved.filter((item) => !known.some((choice) => choice.value === item));

export function ChoicesGone({ fromTracker }: { readonly fromTracker: boolean }) {
  return fromTracker ? (
    <T>A saved label the tracker no longer lists stays until you take it off.</T>
  ) : (
    <T>A saved choice this field no longer offers stays until you take it off.</T>
  );
}

function BranchChoice({ target, field, value, project, disabled, onChange }: ControlProps) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId } = target;
  const cwd =
    useProjects().find(
      (candidate) => candidate.environmentId === environmentId && candidate.id === project,
    )?.workspaceRoot ?? null;
  const arrived = useShellArrived(environmentId);
  const saved = typeof value === "string" ? value : null;
  // Looked up by name, as the picker loads a page at a time.
  const lookup = useEnvironmentQuery(
    cwd !== null && saved !== null
      ? vcsEnvironment.listRefs({ environmentId, input: { cwd, query: saved, limit: 200 } })
      : null,
  );
  const missing =
    saved !== null &&
    lookup.error === null &&
    lookup.data !== null &&
    lookup.data.nextCursor === null &&
    !branchNames(lookup.data.refs).includes(saved);
  return (
    <>
      <PickerRow
        label={field.title}
        value={saved ?? gt`None`}
        disabled={disabled || cwd === null}
        onPress={() => navigation.navigate("WorkflowSettingsBranch", target)}
      />
      {field.optional && saved !== null && !disabled ? (
        <Pressable
          accessibilityRole="button"
          className="self-start px-4 pb-2 active:opacity-70"
          onPress={() => onChange(undefined)}
        >
          <Text className="text-sm text-primary">
            <T>Set to none</T>
          </Text>
        </Pressable>
      ) : null}
      {project === null ? (
        <Note>
          <T>Pick the project first.</T>
        </Note>
      ) : cwd === null && arrived ? (
        <Note>
          <T>The project isn't on this server, so its branches can't be listed.</T>
        </Note>
      ) : null}
      {missing ? (
        <Note warning>
          <T>
            <Var>{saved}</Var> is not a branch of the project now. It stays until you pick another.
          </T>
        </Note>
      ) : null}
      {lookup.error === null ? null : <Note>{lookup.error}</Note>}
    </>
  );
}

export const selectionOf = (value: Json | undefined): ModelSelection | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as unknown as ModelSelection)
    : null;

/** The reviewers: each its number, its model, its reasoning and whether it looks at pictures. */
function ModelSlots(props: ControlProps) {
  const { field, value, disabled, onChange } = props;
  const gt = useGT();
  const slots = modelSlots(value);
  // A server from before reviewers were set here holds which there are in its files.
  const fixed = field.fixedNames === true;
  const fewest = field.min ?? 0;
  return (
    <>
      {slots.map((slot, at) => {
        const number = at + 1;
        return (
          <View
            key={slot.name}
            className={at === 0 ? undefined : "border-t border-border-subtle pt-1"}
          >
            <ModelRow
              {...props}
              target={{ ...props.target, slot: slot.name }}
              label={gt`Reviewer ${{ number }}`}
              value={slot.model}
              onChange={(model) => {
                if (model !== undefined) onChange(withSlot(slots, slot.name, { model }));
              }}
            />
            {fixed ? null : (
              <>
                {props.asksPictures === false ? null : (
                  <View className="min-h-14 flex-row items-center gap-3 px-4 py-3">
                    <Text textRole="body" className="min-w-0 flex-1 text-foreground">
                      <T>Looks at pictures</T>
                    </Text>
                    <ThemedSwitch
                      accessibilityLabel={gt`Reviewer ${{ number }} looks at pictures`}
                      value={slot.images === true}
                      disabled={disabled}
                      onValueChange={(images) => onChange(withSlot(slots, slot.name, { images }))}
                    />
                  </View>
                )}
                {disabled ? null : (
                  <View className="flex-row flex-wrap">
                    {at === 0 ? null : (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt`Move reviewer ${{ number }} up`}
                        className="min-h-11 justify-center px-4 active:opacity-70"
                        onPress={() => onChange(withMovedSlot(slots, slot.name, "up"))}
                      >
                        <Text className="text-sm text-primary">{gt`Move up`}</Text>
                      </Pressable>
                    )}
                    {at === slots.length - 1 ? null : (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt`Move reviewer ${{ number }} down`}
                        className="min-h-11 justify-center px-4 active:opacity-70"
                        onPress={() => onChange(withMovedSlot(slots, slot.name, "down"))}
                      >
                        <Text className="text-sm text-primary">{gt`Move down`}</Text>
                      </Pressable>
                    )}
                    {slots.length <= fewest ? null : (
                      <Pressable
                        accessibilityRole="button"
                        className="min-h-11 justify-center px-4 active:opacity-70"
                        onPress={() => onChange(withSlot(slots, slot.name, null))}
                      >
                        <Text className="text-sm text-danger-foreground">
                          {gt`Remove reviewer ${{ number }}`}
                        </Text>
                      </Pressable>
                    )}
                  </View>
                )}
              </>
            )}
          </View>
        );
      })}
      {fixed || disabled ? null : (
        <Pressable
          accessibilityRole="button"
          className="min-h-14 justify-center border-t border-border-subtle px-4 active:opacity-70"
          onPress={() => onChange(withNewSlot(slots))}
        >
          <Text textRole="body" className="text-primary">
            <T>Add a reviewer</T>
          </Text>
        </Pressable>
      )}
      {!fixed && fewest > 0 && slots.length <= fewest ? (
        <Note>
          <T>
            At least <Var>{fewest}</Var> stay. Add one to remove another.
          </T>
        </Note>
      ) : null}
    </>
  );
}

const LEVEL = "level:";

/**
 * A model's reasoning as a row of its own, always there: a model with no levels says so. The
 * model's screen has its other options, such as its speed.
 */
function ReasoningRow(props: {
  readonly selection: ModelSelection | null;
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
  /** Whether the server lists the model, and so says which levels it has. */
  readonly known: boolean;
  readonly disabled: boolean;
  readonly onChange: (options: ReadonlyArray<ProviderOptionSelection>) => void;
}) {
  const gt = useGT();
  const { selection, descriptors } = props;
  const reasoning = descriptors.find(isReasoningSelect);
  const level = getDescriptorStringValue(reasoning ?? null, selection);
  const levels = reasoning === undefined ? [] : selectableProviderOptionChoices(reasoning);
  return (
    <SelectRow
      label={gt({ context: "how hard a model thinks" })`Reasoning`}
      value={
        selection === null
          ? gt`Pick a model first`
          : reasoning === undefined || levels.length === 0
            ? props.known
              ? gt`This model has no levels`
              : gt`Not known for this model`
            : (reasoning.options.find((option) => option.id === level)?.label ??
              level ??
              gt`Pick a level`)
      }
      actions={
        props.disabled
          ? []
          : levels.map((option) => ({
              id: LEVEL + option.id,
              title: option.label,
              state: option.id === level ? ("on" as const) : undefined,
            }))
      }
      onSelect={(id) => {
        if (reasoning === undefined) return;
        const next = applyProviderOptionSelection(descriptors, {
          id: reasoning.id,
          value: id.slice(LEVEL.length),
        });
        if (next !== null) props.onChange(next);
      }}
    />
  );
}

function ModelRow({
  target,
  field,
  value,
  project,
  disabled,
  onChange,
  label,
}: ControlProps & { readonly label: string }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const config = useEnvironmentServerConfig(target.environmentId);
  const selection = selectionOf(value);
  const optionFor = (wanted: ModelSelection | null) =>
    buildModelOptions(config, wanted, undefined, project, true, true).find(
      (candidate) =>
        candidate.selection.instanceId === wanted?.instanceId &&
        candidate.selection.model === wanted?.model,
    );
  const option = optionFor(selection);
  // What a step with no model runs on: the project's default model, or the server's.
  const setProject = useProjects().find(
    (candidate) => candidate.environmentId === target.environmentId && candidate.id === project,
  );
  const standard =
    selection === null && field.optional && config !== null
      ? resolveProjectSettings(config.settings, project, setProject).settings.defaultModelSelection
      : null;
  const standardOption = optionFor(standard);
  // Its short name, as the row has little room.
  const standardName = standardOption?.shortName ?? standardOption?.label ?? standard?.model;
  // What the step would run on, where the field doesn't say of its own what none means.
  const runsOn = selection ?? (field.empty === undefined ? standard : null);
  const cantRun = runsOn !== null && !isModelAmong(field.models, runsOn.model);
  const nothingToPick =
    config !== null &&
    field.models !== undefined &&
    buildSettingModelOptions(config, null, project, field.models).length === 0;
  const descriptors = resolveProviderOptionDescriptors({
    capabilities: option?.capabilities,
    selections: selection?.options,
  });
  // The reasoning has a row of its own, below.
  const others = changedProviderOptions(descriptors, option?.capabilities).filter(
    (descriptor) => !isReasoningSelect(descriptor),
  );
  const traits =
    descriptors.length === 0
      ? (selection?.options ?? []).map((choice) =>
          typeof choice.value === "string" ? choice.value : `${choice.id}: ${choice.value}`,
        )
      : [
          buildTraitsTriggerDisplay(
            {
              descriptors: others,
              primarySelectDescriptorId:
                getPromptControlledTraits(others, "").primarySelectDescriptor?.id ?? null,
              ultrathinkPromptControlled: false,
              modelSelection: selection,
            },
            m,
          ).label,
        ].filter((label) => label !== "");
  const provider = config?.providers.find(
    (candidate) => candidate.instanceId === selection?.instanceId,
  );
  const notFound = selection !== null && config !== null && provider === undefined;
  // The instance is here but no longer offers the saved model.
  const modelGone = !notFound && option?.isRetired === true;
  return (
    <>
      <PickerRow
        label={label}
        value={
          selection === null
            ? field.optional
              ? (field.empty ??
                (standardName === undefined
                  ? gt`Server's default`
                  : gt`Server's default (${{ model: standardName }})`))
              : gt`Pick a model`
            : [option?.label ?? selection.model, ...traits].join(" · ")
        }
        disabled={disabled}
        onPress={() => navigation.navigate("WorkflowSettingsModel", target)}
      />
      {selection === null && !field.optional ? (
        <Note warning>
          <T>No model is set.</T>
        </Note>
      ) : null}
      {nothingToPick ? (
        <Note warning>
          <T>
            This server has no model that can run in this role (
            <Var>{field.models?.join(", ")}</Var>).
          </T>
        </Note>
      ) : cantRun ? (
        <Note warning>
          <T>
            <Var>{(selection === null ? standardName : option?.label) ?? runsOn.model}</Var> can't
            run in this role on this server. Pick another model.
          </T>
        </Note>
      ) : null}
      {modelGone ? (
        <Note warning>
          <T context="badge on a model that cannot be selected">Unavailable</T>
        </Note>
      ) : null}
      {notFound ? (
        <Note warning>
          <T>
            <Var>{selection.instanceId}</Var> is not on this server (not found)
          </T>
        </Note>
      ) : null}
      <ReasoningRow
        selection={selection}
        descriptors={descriptors}
        known={provider?.models.some((model) => model.slug === selection?.model) === true}
        disabled={disabled}
        onChange={(options) => {
          if (selection === null) return;
          onChange(
            createModelSelection(selection.instanceId, selection.model, options) as unknown as Json,
          );
        }}
      />
      {field.optional && selection !== null && !disabled ? (
        <Pressable
          accessibilityRole="button"
          className="self-start px-4 pb-2 active:opacity-70"
          onPress={() => onChange(undefined)}
        >
          <Text className="text-sm text-primary">
            {field.empty ?? <T>Use the server's default</T>}
          </Text>
        </Pressable>
      ) : null}
    </>
  );
}
