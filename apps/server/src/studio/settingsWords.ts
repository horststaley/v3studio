// A setting's value in words, for the Studio chat's rows, its cards and its agent.
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { WorkflowSettingsField } from "@t3tools/contracts/workflowSettings";
import { isProviderAvailable } from "@t3tools/contracts/server";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import {
  SIDEBAR_ROW_ITEM_FORMS,
  SIDEBAR_ROW_ITEM_NAMES,
  SIDEBAR_ROW_LINES,
  type SidebarRowItemId,
} from "@t3tools/shared/sidebarRowLayout";
import * as Duration from "effect/Duration";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { same } from "../workflows/settings.ts";

type Providers = ReadonlyArray<ServerProvider>;
const isModel = Schema.is(ModelSelection);

const list = (parts: ReadonlyArray<string>) => (parts.length === 0 ? "None" : parts.join(", "));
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
  const [id, form] = String(item).split(":");
  return form === SIDEBAR_ROW_ITEM_FORMS[id as SidebarRowItemId]?.[0] ? id! : String(item);
};
const itemWords = (item: string) => {
  const [id, form] = plainItem(item).split(":");
  const name = SIDEBAR_ROW_ITEM_NAMES[id as SidebarRowItemId] ?? id;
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

/** Whether two values of a setting mean the same, however each is written. */
export const sameMeaning = (key: string, one: unknown, other: unknown): boolean => {
  if (isModel(one) && isModel(other)) return modelSelectionsEqual(one, other);
  const plain = (value: unknown): unknown => {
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

/** An app setting's value. */
export const appWords = (providers: Providers, key: string, value: unknown): string => {
  if (value === undefined || value === null) return "None";
  if (key === "defaultSidebarRowLayout") return layoutWords(value);
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (Duration.isDuration(value)) return Duration.format(value);
  if (Predicate.hasProperty(value, "instanceId")) return modelWords(providers, value);
  if (Array.isArray(value)) return list(value.map(text));
  return text(value) || "None";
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
