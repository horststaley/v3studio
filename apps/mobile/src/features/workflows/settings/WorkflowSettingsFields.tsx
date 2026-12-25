import { useAtomValue } from "@effect/atom-react";
import {
  branchNames,
  SPAN_UNITS,
  type SpanUnit,
  spanParts,
  spanText,
  type WorkflowSettingsJson as Json,
} from "@t3tools/client-runtime/workflow-settings";
import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  WorkflowSettingsField,
} from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import {
  buildTraitsTriggerDisplay,
  getPromptControlledTraits,
} from "@t3tools/client-runtime/model-traits";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { ThemedSwitch } from "../../../components/ui/ThemedSwitch";
import { buildModelOptions } from "../../../lib/modelOptions";
import { resolveProviderOptionDescriptors } from "../../../lib/providerOptions";
import { useEnvironmentServerConfig, useProjects } from "../../../state/entities";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { environmentShell } from "../../../state/shell";
import { vcsEnvironment } from "../../../state/vcs";
import { FormField, PickerRow, SelectRow } from "../../settings/components/SettingsRows";

/** Where a field's value lives: the screens a field opens change it there. */
export type FieldTarget = {
  readonly environmentId: EnvironmentId;
  /** The settings group, as its workflow file declares it. */
  readonly name: string;
  /** The entry, or null for the shared fields. */
  readonly entry: string | null;
  readonly field: string;
  /** For a reviewer slot: which one. */
  readonly slot?: number;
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
  readonly disabled: boolean;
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
      return <NumberInput {...props} />;
    case "span":
      return <SpanInput {...props} />;
    case "choice":
      if (field.from === "projects") return <ProjectChoice {...props} />;
      if (field.from === "repos") return <RepoChoice {...props} />;
      if (field.from === "branches") return <BranchChoice {...props} />;
      if (field.from === "tracker-states") return <TrackerChoice {...props} />;
      return <OptionRow {...props} options={field.options ?? []} problem={null} />;
    case "choices":
      return <ChoicesRow {...props} />;
    case "model":
      return <ModelRow {...props} label={field.title} />;
    case "model-slots":
      return (
        <>
          {(Array.isArray(value) ? value : []).map((slot, at) => {
            const named = slot as { readonly name: string; readonly model: Json };
            return (
              <View
                key={named.name}
                className={at === 0 ? undefined : "border-t border-border-subtle"}
              >
                <ModelRow
                  {...props}
                  target={{ ...props.target, slot: at }}
                  label={named.name}
                  value={named.model}
                  onChange={(model) => {
                    if (model === undefined || !Array.isArray(value)) return;
                    onChange(
                      value.map((other, index) => (index === at ? { ...named, model } : other)),
                    );
                  }}
                />
              </View>
            );
          })}
        </>
      );
    case "text":
      return (
        <FormField
          label={field.title}
          value={typeof value === "string" ? value : ""}
          disabled={disabled}
          onChange={(text) => onChange(text === "" && field.optional ? undefined : text)}
        />
      );
    case "long-text":
      return (
        <FormField
          label={field.title}
          multiline
          value={typeof value === "string" ? value : ""}
          placeholder={gt`Empty`}
          disabled={disabled}
          onChange={(text) => onChange(text)}
        />
      );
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
        value={custom ? gt`Custom` : (saved ?? gt`None`)}
        actions={
          disabled
            ? []
            : [
                ...(field.optional
                  ? [
                      {
                        id: NONE,
                        title: gt`None`,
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
    saved === null ? gt`None` : (listed.find((option) => option.value === saved)?.label ?? saved);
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
                        title: gt`None`,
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
  props: ControlProps,
  from: "repos" | "tracker-states" | "tracker-labels",
) {
  const gt = useGT();
  const { project } = props;
  const choices = useEnvironmentQuery(
    project === null
      ? null
      : serverEnvironment.workflowSettingsChoices({
          environmentId: props.target.environmentId,
          input: { from, project },
        }),
  );
  return {
    data: choices.data,
    problem:
      project === null
        ? gt`Pick the project first.`
        : (choices.error ?? choices.data?.problem ?? null),
  };
}

/** A repository the project's git remotes name; typed only when its checkout has none on GitHub. */
function RepoChoice(props: ControlProps) {
  const { field, value, disabled, onChange } = props;
  const choices = useSourceChoices(props, "repos");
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
  const choices = useSourceChoices(props, "tracker-states");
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

/** A field's choices: its own list, or the project's tracker labels once they have come. */
export function useChoiceList(
  environmentId: EnvironmentId,
  field: WorkflowSettingsField,
  project: ProjectId | null,
) {
  const gt = useGT();
  const fromTracker = field.from === "tracker-labels";
  const choices = useEnvironmentQuery(
    fromTracker && project !== null
      ? serverEnvironment.workflowSettingsChoices({
          environmentId,
          input: { from: "tracker-labels", project },
        })
      : null,
  );
  return {
    known: fromTracker ? (choices.data?.choices ?? null) : (field.options ?? []),
    problem: !fromTracker
      ? null
      : project === null
        ? gt`Pick the project first.`
        : (choices.error ?? choices.data?.problem ?? null),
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

const selectionOf = (value: Json | undefined): ModelSelection | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as unknown as ModelSelection)
    : null;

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
  const option = buildModelOptions(config, selection, undefined, project).find(
    (candidate) =>
      candidate.selection.instanceId === selection?.instanceId &&
      candidate.selection.model === selection?.model,
  );
  const descriptors = resolveProviderOptionDescriptors({
    capabilities: option?.capabilities,
    selections: selection?.options,
  });
  const traits =
    descriptors.length === 0
      ? (selection?.options ?? []).map((choice) =>
          typeof choice.value === "string" ? choice.value : `${choice.id}: ${choice.value}`,
        )
      : [
          buildTraitsTriggerDisplay(
            {
              descriptors,
              primarySelectDescriptorId:
                getPromptControlledTraits(descriptors, "").primarySelectDescriptor?.id ?? null,
              ultrathinkPromptControlled: false,
              modelSelection: selection,
            },
            m,
          ).label,
        ].filter((label) => label !== "");
  const notFound =
    selection !== null &&
    config !== null &&
    !config.providers.some((provider) => provider.instanceId === selection.instanceId);
  // The instance is here but no longer offers the saved model.
  const modelGone = !notFound && option?.isRetired === true;
  return (
    <>
      <PickerRow
        label={label}
        value={
          selection === null
            ? field.optional
              ? gt`Server's default`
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
      {modelGone ? (
        <Note warning>{gt`${{ value: selection?.model ?? "" }} (not found)`}</Note>
      ) : null}
      {notFound ? (
        <Note warning>
          <T>
            <Var>{selection.instanceId}</Var> is not on this server (not found)
          </T>
        </Note>
      ) : null}
      {field.optional && selection !== null && !disabled ? (
        <Pressable
          accessibilityRole="button"
          className="self-start px-4 pb-2 active:opacity-70"
          onPress={() => onChange(undefined)}
        >
          <Text className="text-sm text-primary">
            <T>Use the server's default</T>
          </Text>
        </Pressable>
      ) : null}
    </>
  );
}
