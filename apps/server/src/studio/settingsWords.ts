// A setting's value in words, for the Studio chat's rows, its cards and its agent.
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  EnvironmentMachineKind,
  ThreadEnvMode,
  WorktreeSubmodules,
} from "@t3tools/contracts/environment";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { PullRequestMergeMethod } from "@t3tools/contracts/pullRequest";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  BackgroundActivityProfileSelection,
  BackgroundActivitySettings,
  BranchNamingMode,
  DefaultAppearancePreference,
  IdleCompactionMode,
  ResponseStreamingMode,
  ServerSettings,
  SourceControlWritingStyleSettings,
} from "@t3tools/contracts/settings";
import type { SpeechModelUnloadTimeout } from "@t3tools/contracts/speech";
import type { WorkflowSettingsField } from "@t3tools/contracts/workflowSettings";
import { isProviderAvailable } from "@t3tools/contracts/server";
import {
  SIDEBAR_ROW_ITEM_FORMS,
  SIDEBAR_ROW_ITEM_NAMES,
  SIDEBAR_ROW_LINES,
} from "@t3tools/shared/sidebarRowLayout";
import * as Duration from "effect/Duration";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { same } from "../workflows/settings.ts";

type Providers = ReadonlyArray<ServerProvider>;
const isModel = Schema.is(ModelSelection);
const Reviewer = Schema.StructWithRest(Schema.Struct({ model: ModelSelection }), [
  Schema.Record(Schema.String, Schema.Unknown),
]);
const isReviewers = Schema.is(Schema.Array(Reviewer));
/** A model with its options in one order, and none where it has no options. */
const plainModel = ({ instanceId, model, options = [] }: ModelSelection) => ({
  instanceId,
  model,
  options: options.toSorted((one, other) => (one.id < other.id ? -1 : one.id > other.id ? 1 : 0)),
});

const list = (parts: ReadonlyArray<string>) => (parts.length === 0 ? "None" : parts.join(", "));
/** What `names` has for `name` itself: a name the owner typed can be any word, "constructor" too. */
const own = <Value>(names: Readonly<Record<string, Value>>, name: string): Value | undefined =>
  Object.hasOwn(names, name) ? names[name] : undefined;
const text = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

/**
 * A model and its options as the app names them: "Opus 5.6, high". Where another account has one of
 * that name, or its own no longer has it, with the account: "Opus 5.6 on Work, high".
 */
const modelWords = (providers: Providers, value: unknown): string => {
  if (!Predicate.hasProperty(value, "model")) return "None";
  const { instanceId, model, options } = value as ModelSelection;
  const account = providers.find((provider) => provider.instanceId === instanceId);
  const found = account?.models.find((one) => one.slug === model);
  const name = found?.name ?? model;
  const others = providers.filter((provider) => provider !== account);
  const called = others.some(({ displayName }) => displayName === account?.displayName)
    ? instanceId
    : (account?.displayName ?? instanceId);
  const alone =
    found !== undefined && !others.some(({ models }) => models.some((one) => one.name === name));
  const chosen = (Array.isArray(options) ? options : []).map(({ id, value: picked }) => {
    const option = found?.capabilities?.optionDescriptors?.find((one) => one.id === id);
    if (typeof picked === "boolean") return `${option?.label ?? id} ${picked ? "on" : "off"}`;
    const choice =
      option?.type === "select" ? option.options.find((one) => one.id === picked) : undefined;
    return choice?.label ?? picked;
  });
  return [alone ? name : `${name} on ${called}`, ...chosen].join(", ");
};

/** An item of the row layout without a form that is its usual one anyway. */
const plainItem = (item: unknown) => {
  const [id = "", form] = String(item).split(":");
  return form !== undefined && form === own(SIDEBAR_ROW_ITEM_FORMS, id)?.[0] ? id : String(item);
};
const itemWords = (item: string) => {
  const [id = "", form] = plainItem(item).split(":");
  const name = own(SIDEBAR_ROW_ITEM_NAMES, id) ?? id;
  return form === undefined ? name : `${name} (${form === "compact" ? "icon only" : "two lines"})`;
};

/** The row layout, line by line: "Top: Project icon, Project name. Middle: Thread title." */
const layoutWords = (value: unknown): string => {
  const layout = value as Readonly<Record<string, ReadonlyArray<string>>>;
  if (Object.keys(layout).length === 0) return "The standard layout";
  const lines = SIDEBAR_ROW_LINES.flatMap((line) => {
    const items = layout[line] ?? [];
    return items.length === 0
      ? []
      : [`${line[0]!.toUpperCase()}${line.slice(1)}: ${items.map(itemWords).join(", ")}`];
  });
  return [...lines, ...(layout["keep"]?.length ? ["Every row has the same height"] : [])].join(
    ". ",
  );
};

/** What the app's pages call the values that are kept as ids, and the lack of one ("unset"). */
const VALUE_NAMES: Partial<Record<keyof ServerSettings, Readonly<Record<string, string>>>> = {
  defaultModelSelection: { unset: "Automatic" },
  defaultRuntimeMode: {
    "approval-required": "Supervised",
    "auto-accept-edits": "Auto-accept edits",
    auto: "Auto",
    "full-access": "Full access",
  } satisfies Record<RuntimeMode, string>,
  sidebarAutoSettleAfterDays: { unset: "Never" },
  responseStreamingMode: {
    turn: "Wait for the full response",
    paragraph: "Show finished paragraphs",
  } satisfies Record<ResponseStreamingMode, string>,
  defaultThreadEnvMode: {
    unset: "As the repository says",
    local: "Current checkout",
    worktree: "New worktree",
  } satisfies Record<ThreadEnvMode | "unset", string>,
  worktreeSubmodules: {
    unset: "As the repository says",
    recursive: "All",
    "top-level": "Only the repository's own",
    none: "None",
  } satisfies Record<WorktreeSubmodules | "unset", string>,
  branchNamingMode: {
    static: "Always the same prefix",
    semantic: "A prefix that fits the work",
    custom: "Custom instructions",
  } satisfies Record<BranchNamingMode, string>,
  idleCompaction: {
    onReturn: "When you return",
    beforeCacheExpires: "Before the cache expires (beta)",
    off: "Never",
  } satisfies Record<IdleCompactionMode, string>,
  pullRequestMergeMethod: {
    unset: "Last selected",
    merge: "Merge",
    squash: "Squash and merge",
    rebase: "Rebase and merge",
    "fast-forward": "Fast-forward merge",
  } satisfies Record<PullRequestMergeMethod | "unset", string>,
  sourceControlWriterModelSelection: { unset: "Text generation model" },
  reviewGuideModelSelection: { unset: "Source control writer model" },
  speechPostProcessingModelSelection: { unset: "Text generation model" },
  speechAcceleration: { auto: "Auto", cpu: "CPU" },
  speechModelUnloadTimeout: {
    never: "Never",
    immediately: "Immediately",
    min_2: "After 2 minutes",
    min_5: "After 5 minutes",
    min_10: "After 10 minutes",
    min_15: "After 15 minutes",
    hour_1: "After 1 hour",
  } satisfies Record<SpeechModelUnloadTimeout, string>,
  addProjectBaseDirectory: { unset: "~/" },
  worktreesDirectory: { unset: "Default" },
  branchNamePrefix: { unset: "No prefix" },
  environmentName: { unset: "The machine's name" },
  environmentIcon: {
    unset: "The one that fits the machine",
    server: "Server",
    cloud: "Cloud VM",
    linux: "Linux/WSL",
    desktop: "Desktop",
    laptop: "Laptop",
    "mac-mini": "Mini PC",
    "mac-studio": "Workstation",
  } satisfies Record<EnvironmentMachineKind | "unset", string>,
  defaultTheme: { unset: "Each device's own" },
  defaultAppearance: {
    unset: "Each device's own",
    system: "System",
    light: "Light",
    dark: "Dark",
  } satisfies Record<Exclude<DefaultAppearancePreference, ""> | "unset", string>,
};
const BACKGROUND_PROFILES: Record<BackgroundActivityProfileSelection, string> = {
  balanced: "Balanced",
  performance: "Performance",
  "battery-saver": "Battery saver",
  custom: "Advanced",
};

const WRITING_STYLES: Record<SourceControlWritingStyleSettings["mode"], string> = {
  repo_conventions: "Repository conventions",
  conventional_commits: "Conventional Commits",
  custom: "Custom instructions",
};

/** Whether two values of a setting mean the same, however each is written. */
export const sameMeaning = (key: string, one: unknown, other: unknown): boolean => {
  const plain = (value: unknown): unknown => {
    if (isModel(value)) return plainModel(value);
    if (isReviewers(value))
      return value.map((slot) => ({ ...slot, model: plainModel(slot.model) }));
    // A line of the layout that holds nothing is as good as left out, and so is a usual form.
    if (key === "defaultSidebarRowLayout" && Predicate.isObject(value)) {
      return Object.fromEntries(
        Object.entries(value).flatMap(([line, items]) =>
          !Array.isArray(items) || items.length === 0
            ? []
            : [[line, line === "keep" ? items.toSorted() : items.map(plainItem)]],
        ),
      );
    }
    if (key === "hiddenThreadTags" && Array.isArray(value)) return [...new Set(value)].toSorted();
    return value;
  };
  return same(plain(one), plain(other));
};

/**
 * Reviewers under the names they go by, which no page or card shows: one on the model of a reviewer
 * there is now stays that one, or else one in its place, whatever name the chat gave it. The
 * history's Undo tells them apart by name, so it would undo more than the card said.
 */
export const withOwnNames = (before: unknown, after: unknown, fresh: () => string): unknown => {
  if (!isReviewers(after)) return after;
  const left: Array<typeof Reviewer.Type | undefined> = isReviewers(before) ? [...before] : [];
  const names = after.map((): unknown => undefined);
  const stays = (at: number, from: number) => {
    if (names[at] !== undefined || left[from] === undefined) return;
    names[at] = left[from]["name"];
    left[from] = undefined;
  };
  for (const [at, { model }] of after.entries()) {
    stays(
      at,
      left.findIndex(
        (one) => one?.model.instanceId === model.instanceId && one.model.model === model.model,
      ),
    );
  }
  for (const at of after.keys()) stays(at, at);
  for (const [at, { name }] of after.entries()) {
    stays(
      at,
      left.findIndex((one) => one !== undefined && one["name"] === name),
    );
  }
  return after.map(({ model, images }, at) => ({
    name: names[at] ?? fresh(),
    model,
    ...(images === undefined ? {} : { images }),
  }));
};

/** An app setting's value. */
export const appWords = (providers: Providers, key: string, value: unknown): string => {
  const names = VALUE_NAMES[key as keyof ServerSettings] ?? {};
  if (value === undefined || value === null || value === "") return names["unset"] ?? "None";
  // The page names the graphics card, which the settings have only the id of.
  if (key === "speechAcceleration" && String(value).startsWith("gpu:")) return "Selected GPU";
  if (typeof value === "string" && value !== "unset") return own(names, value) ?? value;
  if (key === "defaultSidebarRowLayout") return layoutWords(value);
  if (key === "backgroundActivity") {
    return BACKGROUND_PROFILES[(value as BackgroundActivitySettings).profile];
  }
  if (key === "sourceControlWritingStyle") {
    const { mode, customInstructions, followChangeRequestTemplates } =
      value as SourceControlWritingStyleSettings;
    return [
      WRITING_STYLES[mode],
      ...(mode === "custom" && customInstructions !== "" ? [customInstructions] : []),
      `Follow pull request templates: ${followChangeRequestTemplates ? "On" : "Off"}`,
    ].join(". ");
  }
  if (key === "sidebarAutoSettleAfterDays") return value === 1 ? "1 day" : `${text(value)} days`;
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (Duration.isDuration(value)) {
    const seconds = Duration.toSeconds(value);
    return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
  }
  if (Predicate.hasProperty(value, "instanceId")) return modelWords(providers, value);
  if (Array.isArray(value)) return list(value.map(text));
  return text(value);
};

/** An app setting that holds a value for each of some projects, by the projects' names. */
export const byProjectWords = (value: object, titleOf: (id: string) => string | undefined) =>
  list(
    Object.entries(value).map(
      ([id, held]) =>
        `${titleOf(id) ?? "A project that is gone"}: ${held === true ? "On" : held === false ? "Off" : text(held)}`,
    ),
  );

/** A workflow setting's value, as its field says it. */
export const fieldWords = (
  providers: Providers,
  field: WorkflowSettingsField,
  value: unknown,
): string => {
  if (value === undefined || value === null) return field.empty ?? "None";
  switch (field.kind) {
    case "switch":
      return value === true ? "On" : "Off";
    case "model":
      return modelWords(providers, value);
    case "model-slots":
      return Array.isArray(value)
        ? value
            .map((slot, at) =>
              Predicate.hasProperty(slot, "model")
                ? `${at + 1}. ${modelWords(providers, slot.model)}${Predicate.hasProperty(slot, "images") && slot.images === true ? ", looks at pictures" : ""}`
                : `${at + 1}.`,
            )
            .join("; ")
        : "None";
    case "choice":
      return field.options?.find((option) => option.value === value)?.label ?? text(value);
    case "choices":
      return Array.isArray(value)
        ? list(
            value.map((each: unknown) =>
              Predicate.hasProperty(each, "folder") && Predicate.hasProperty(each, "name")
                ? `${text(each.folder)}: ${text(each.name)}`
                : text(each),
            ),
          )
        : "None";
    default:
      return text(value) || (field.empty ?? "None");
  }
};

/** Why `value` can't be the model of new chats on this server; undefined when it can. */
export const modelProblem = (providers: Providers, value: ModelSelection): string | undefined => {
  const provider = providers.find((one) => one.instanceId === value.instanceId);
  if (provider === undefined || !provider.enabled || !isProviderAvailable(provider)) {
    return `There is no account "${value.instanceId}" that is on. Read the models first.`;
  }
  const model = provider.models.find((one) => one.slug === value.model);
  if (model === undefined) {
    return `"${value.instanceId}" has no model "${value.model}". Read the models first.`;
  }
  for (const { id, value: picked } of value.options ?? []) {
    const option = model.capabilities?.optionDescriptors?.find((one) => one.id === id);
    const fits =
      option?.type === "select"
        ? option.options.some((one) => one.id === picked)
        : option !== undefined && typeof picked === "boolean";
    if (!fits) return `${model.name} has no option "${id}" that can be ${JSON.stringify(picked)}.`;
  }
  return undefined;
};
