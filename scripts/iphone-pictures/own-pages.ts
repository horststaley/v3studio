import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

// x86Sim takes `-…` for an option, `@…` and `e12` for its own number of an element, and two numbers for a point.
const NUMBER = String.raw`[-+]?(?:[\d.]+(?:e[-+]?\d+)?|inf|infinity|nan)`;
const Target = Schema.String.check(
  Schema.isMaxLength(120),
  Schema.isPattern(/^\S(.*\S)?$/),
  Schema.isPattern(
    new RegExp(String.raw`^(?![-@]|e\d+$|[\s,]*${NUMBER}[\s,]+${NUMBER}[\s,]*$)`, "i"),
  ),
);

// PRs and Issues share one, and the walk picks the list. The bar has no room for Usage, a row in Settings.
const TABS = ["Chats", "Needs you", "PRs", "Issues", "Workflows", "Settings"] as const;

const OwnPage = Schema.Struct({
  name: Schema.String.check(Schema.isMaxLength(20), Schema.isPattern(/^[a-z][a-z0-9-]*$/)),
  press: Schema.TupleWithRest(
    Schema.Tuple([Schema.Literals(TABS.map((tab) => `control:${tab}`))]),
    [Schema.Union([Target, Schema.Struct({ gone: Target })])],
  ),
  shows: Target,
  gone: Schema.optionalKey(Target),
  turns: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 50 }))),
  on: Schema.optionalKey(
    Schema.NonEmptyArray(
      Schema.Literals(["duo-folded", "duo-open", "duo-open-turned", "pro-upright"]),
    ),
  ),
});
export type OwnPage = typeof OwnPage.Type;

const decodeOwnPages = Schema.decodeEffect(Schema.fromJsonString(Schema.NonEmptyArray(OwnPage)), {
  onExcessProperty: "error",
});

export class OwnPagesError extends Schema.TaggedError<OwnPagesError>()("OwnPagesError", {
  file: Schema.String,
  message: Schema.String,
}) {}

/** The pages that a pull request brings for the walk, from every file in the folder. */
export const readOwnPages = Effect.fn("readOwnPages")(function* (
  folder: string,
  taken: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(folder))) return [];
  const names = new Set(taken);
  const pages: OwnPage[] = [];
  for (const file of (yield* fs.readDirectory(folder)).toSorted()) {
    const refuse = (error: { readonly message: string }) =>
      new OwnPagesError({ file, message: `${file}: ${error.message}` });
    const own = yield* fs
      .readFileString(path.join(folder, file))
      .pipe(Effect.flatMap(decodeOwnPages), Effect.mapError(refuse));
    for (const page of own) {
      if (names.has(page.name)) {
        return yield* refuse({ message: `Another page is already named ${page.name}.` });
      }
      names.add(page.name);
      pages.push(page);
    }
  }
  return pages;
});
