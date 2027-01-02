// What the Studio chat may ask the owner about a project's workflow settings, and how its card says it.
import type { STUDIO_PROJECT_FIELDS } from "@t3tools/contracts/studio";

import { named } from "./cards.ts";
import { LOOP } from "./projects.ts";

/**
 * The project settings a card may ask for, whoever started its run: the contract's `yes` ones,
 * which a test holds this list to, as no package can be loaded here.
 */
export const ON_YES = [
  "dispatch",
  "builder",
  "reviewers",
  "review_order",
  "rounds",
  "dispatcher_model",
  "timeout_dispatch",
  "timeout_build",
  "timeout_review",
  "timeout_question",
  "ci_poll",
  "ci_polls",
  "prove_wait",
  "prove_watch",
] as const satisfies ReadonlyArray<keyof typeof LOOP.fields & keyof typeof STUDIO_PROJECT_FIELDS>;

const Changed = Schema.Struct({
  field: Schema.Literals(ON_YES),
  /** The value the chat saw, and the one it asks for; null for none. */
  before: Schema.Json,
  after: Schema.Json,
});
export type Changed = typeof Changed.Type;
export const Changes = Schema.Array(Changed).check(Schema.isMinLength(1));

/** A model as the settings keep one. */
export const Model = Schema.Struct({
  instanceId: Schema.String,
  model: Schema.String,
  options: Schema.optional(
    Schema.Array(
      Schema.Struct({ id: Schema.String, value: Schema.Union([Schema.String, Schema.Boolean]) }),
    ),
  ),
});
const isModel = Schema.is(Model);
const isReviewers = Schema.is(
  Schema.Array(Schema.Struct({ model: Model, images: Schema.optional(Schema.Boolean) })),
);

const modelWords = ({ instanceId, model, options }: typeof Model.Type) =>
  [
    `${model} on ${instanceId}`,
    ...(options ?? []).map(({ id, value }) =>
      typeof value === "string" ? `${id} ${value}` : `${id} ${value ? "on" : "off"}`,
    ),
  ].join(", ");

/** A value as the card says it, one line each: from the value itself, never the chat's words. */
const valueWords = (field: Changed["field"], value: unknown): ReadonlyArray<string> => {
  const declared = LOOP.fields[field];
  if (value === null || value === undefined) return ["empty" in declared ? declared.empty : "None"];
  if (isModel(value)) return [modelWords(value)];
  if (isReviewers(value)) {
    return value.map(
      ({ model, images }, at) =>
        `${at + 1}. ${modelWords(model)}${images === true ? ", looks at pictures" : ""}`,
    );
  }
  const label =
    "options" in declared
      ? declared.options.find((option) => option.value === value)?.label
      : undefined;
  return [label ?? (typeof value === "string" ? value : JSON.stringify(value))];
};

/** Text the card shows as it is, whatever Markdown it holds. */
const shown = (text: string) => named(text).replace(/[\\*_[\]<>&~|$@]/g, "\\$&");

/** The same on one line, as the card shows it. */
export const said = (field: Changed["field"], value: unknown) =>
  valueWords(field, value).map(shown).join("; ");

/** What a card calls a setting: two of them are "Reviewers" on their page, each with its own help. */
export const titleOf = (field: Changed["field"]) =>
  field === "review_order" ? "Order of the reviewers" : LOOP.fields[field].title;

/** What the owner says yes to: each setting, as it is and as it would be. */
export const changeBody = (changes: ReadonlyArray<Changed>) =>
  changes
    .map(
      ({ field, before, after }) =>
        `${titleOf(field)}\n\n- Before: ${said(field, before)}\n- After: ${said(field, after)}`,
    )
    .join("\n\n");
