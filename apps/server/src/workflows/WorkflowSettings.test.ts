import * as NodeServices from "@effect/platform-node/NodeServices";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import {
  WorkflowSettingsError,
  WorkflowSettingsField,
  type WorkflowSettingsValues,
} from "@t3tools/contracts/workflowSettings";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as SqlClient from "effect/sql/SqlClient";

import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import {
  declare,
  type OutsideReads,
  type Seed,
  type SettingsInput,
  type SettingsSource,
} from "./settings.ts";
import * as WorkflowSettings from "./WorkflowSettings.ts";

const isSettingsError = Schema.is(WorkflowSettingsError);

const model = (name: string) => ({ instanceId: "codex", model: name });

/** A small loop: one entry per project, a reviewer list held by the files until confirmed. */
const loop = (seed?: SettingsInput["seed"]): SettingsInput => ({
  title: "Loop",
  entries: "project",
  shared: { sweep: { kind: "span", title: "Sweep", default: "15 minutes" } },
  fields: {
    project: { kind: "choice", title: "Project", from: "projects" },
    base: { kind: "choice", title: "Base", from: "branches", project: "project" },
    rounds: { kind: "number", title: "Review rounds", min: 1, max: 20, default: 3 },
    reviewers: { kind: "model-slots", title: "Reviewers", min: 1, confirm: true },
    brief: { kind: "long-text", title: "Brief", optional: true },
  },
  check: (values) =>
    Object.entries(values.entries).flatMap(([name, entry]) =>
      entry.values["base"] === "forbidden"
        ? [{ entry: name, field: "base", message: "That base is not allowed." }]
        : [],
    ),
  ...(seed === undefined ? {} : { seed }),
});

const seeded =
  (rounds = 3): (() => Seed | undefined) | undefined =>
  () => ({
    from: "projects.json",
    values: {
      entries: {
        app: {
          values: {
            project: "p1",
            base: "main",
            rounds,
            reviewers: [{ name: "a", model: model("gpt") }],
          },
        },
      },
    },
  });

const app = { label: "Phone", sessionId: "session-1" };

/**
 * A registry over `store` that has taken one file declaring `input`, as a load would. Its file
 * fails to load with values `breaks` names, as one whose triggers refuse them would.
 */
const loaded = Effect.fn("loaded")(function* (
  input: SettingsInput,
  store: WorkflowSettings.SettingsStore = WorkflowSettings.memoryStore(),
  breaks: (values: WorkflowSettingsValues) => string | undefined = () => undefined,
  reads?: OutsideReads,
) {
  const registry = yield* WorkflowSettings.makeRegistry(store);
  const reloads: Array<string> = [];
  const load = () => {
    const made = declare("loop", input, registry.source);
    return registry.accept("loop.ts", [made]).pipe(Effect.as(made));
  };
  const made = yield* load();
  const service = registry.service({
    runsUnderWay: () => Effect.succeed(2),
    changed: (file) => Effect.sync(() => reloads.push(file)),
    // Loading a file lets other work in, as it does on the server.
    verify: (_file, name, values) =>
      Effect.map(Effect.yieldNow, () => {
        try {
          declare(name, input, { get: () => ({ version: 99, values }) });
          return breaks(values);
        } catch (error) {
          return String(error);
        }
      }),
    ...(reads === undefined ? {} : { reads }),
  });
  return { registry, store, made, service, reloads, load };
});

const valuesOf = (group: { readonly values: WorkflowSettingsValues }) => group.values;
const withEntry = (
  values: WorkflowSettingsValues,
  name: string,
  change: Readonly<Record<string, unknown>>,
  on?: boolean,
): WorkflowSettingsValues => {
  const entry = values.entries[name]!;
  return {
    ...values,
    entries: {
      ...values.entries,
      [name]: {
        on: on ?? entry.on,
        values: { ...entry.values, ...(change as WorkflowSettingsValues["shared"]) },
      },
    },
  };
};

it("a declaration is checked as the file loads, so a mistake names the field", () => {
  const wrong = (input: SettingsInput, says: string) =>
    assert.throws(() => declare("loop", input), says);
  wrong({ title: "Loop", fields: {} }, "has fields for each entry but no entries");
  wrong(
    { title: "Loop", shared: { n: { kind: "number", title: "N", default: "two" } } },
    `field "n"'s default: N is a whole number.`,
  );
  wrong(
    { title: "Loop", shared: { n: { kind: "number", title: "N", from: "projects" } } },
    "a number field takes no `from`",
  );
  wrong(
    {
      title: "Loop",
      entries: "project",
      fields: { base: { kind: "choice", title: "Base", from: "branches" } },
    },
    "takes branches of a project",
  );
  wrong(
    {
      title: "Loop",
      entries: "project",
      shared: { a: { kind: "switch", title: "A" } },
      fields: { a: { kind: "switch", title: "A" } },
    },
    `names the field "a" twice`,
  );
  wrong(
    { title: "Loop", shared: { a: { kind: "switch", title: "A", colour: "red" } as never } },
    "colour",
  );
  const shared = (field: Readonly<Record<string, unknown>>, key = "a") =>
    ({ title: "Loop", shared: { [key]: { title: "A", ...field } } }) as unknown as SettingsInput;
  wrong(shared({ kind: "choice" }), "lists its `options` or names where they come `from`");
  wrong(shared({ kind: "switch", help: 3 }), `field "a"'s help is text`);
  wrong(shared({ kind: "number", min: "1" }), `field "a"'s min is a number`);
  wrong(shared({ kind: "choice", options: "a,b" }), `field "a"'s options are a list`);
  wrong(
    shared({ kind: "choice", options: [{ value: 1, label: "One" }] }),
    "options are names, or { value, label } with both as text",
  );
  // A span list is checked whether or not the field has a default.
  wrong(shared({ kind: "span", spans: ["soon"] }), `field "a"'s spans: A is a length of time`);
  wrong(shared({ kind: "span", spans: "1 hour" }), `field "a"'s spans are a list`);
  // A selector offers the default among its spans, in order of length.
  const spansOf = (field: Readonly<Record<string, unknown>>) =>
    declare("loop", shared(field)).declaration.shared[0]?.spans;
  assert.deepStrictEqual(spansOf({ kind: "span", default: "6 hours" }), [
    "5 minutes",
    "15 minutes",
    "30 minutes",
    "1 hour",
    "2 hours",
    "4 hours",
    "6 hours",
    "8 hours",
    "1 day",
    "7 days",
  ]);
  assert.deepStrictEqual(spansOf({ kind: "span", spans: ["1 minute"], default: "1 hour" }), [
    "1 minute",
    "1 hour",
  ]);
  assert.deepStrictEqual(
    spansOf({ kind: "span", spans: ["1 hour", "2 days"], default: "500 millis" }),
    ["500 millis", "1 hour", "2 days"],
  );
  assert.deepStrictEqual(spansOf({ kind: "span", spans: ["1 hour"], default: "1 hour" }), [
    "1 hour",
  ]);
  wrong(shared({ kind: "switch" }, "constructor"), "name a field with letters");
  // A long text's blanks reach the app as declared.
  const blanks = [{ name: "ticket.title", becomes: "The ticket's title" }];
  assert.deepStrictEqual(
    declare("loop", shared({ kind: "long-text", blanks })).declaration.shared[0]?.blanks,
    blanks,
  );
  wrong(shared({ kind: "text", blanks }), "only a long-text field takes `blanks`");
  // The models a role can run reach the app's lists as declared.
  assert.deepStrictEqual(
    declare("loop", shared({ kind: "model", models: ["claude-*"] })).declaration.shared[0]?.models,
    ["claude-*"],
  );
  wrong(shared({ kind: "text", models: ["claude-*"] }), "only a model field takes `models`");
  wrong(shared({ kind: "model", models: "claude-*" }), `field "a"'s models`);
  wrong(shared({ kind: "long-text", blanks: "ticket" }), `field "a"'s blanks are a list`);
  wrong(shared({ kind: "long-text", blanks: [{ name: "a b", becomes: "x" }] }), "blanks are each");
  wrong(shared({ kind: "long-text", blanks: [{ name: "a" }] }), "blanks are each");
  // A typo must not leave a protected field writable.
  wrong(shared({ kind: "switch", confirm: "true" }), `field "a"'s confirm is true or false`);
  wrong(shared({ kind: "switch", optional: 1 }), `field "a"'s optional is true or false`);
  // What an empty optional field means is said in its place; only an optional field has it.
  assert.strictEqual(
    declare("loop", shared({ kind: "model", optional: true, empty: "Opus on the builder's" }))
      .declaration.shared[0]?.empty,
    "Opus on the builder's",
  );
  // What folds, which zone a time is in and what the server finds reach the app as declared.
  const placed = declare("loop", {
    title: "Loop",
    shared: {
      send: { kind: "switch", title: "Send", default: false },
      at: { kind: "text", title: "At", zone: "zone", more: true, when: ["send"] },
      zone: { kind: "text", title: "Zone", more: false },
      chat: { kind: "text", title: "Chat", optional: true, found: true },
    },
  }).declaration.shared;
  assert.deepStrictEqual(
    placed.map(({ key, more, zone, found, when }) => [key, more, zone, found, when]),
    [
      ["send", undefined, undefined, undefined, undefined],
      ["at", true, "zone", undefined, ["send"]],
      ["zone", undefined, undefined, undefined, undefined],
      ["chat", undefined, undefined, true, undefined],
    ],
  );
  wrong(shared({ kind: "text", more: "yes" }), `field "a"'s more is true or false`);
  wrong(shared({ kind: "text", zone: "gone" }), "`zone` names a text field beside it");
  const above = '`when` names switches, or choices with an "off", declared above it';
  wrong(shared({ kind: "text", when: ["gone"] }), above);
  // A choice with no way to be off would leave the field on for good.
  wrong(
    {
      title: "Loop",
      shared: {
        how: { kind: "choice", title: "How", options: ["a", "b"] },
        field: { kind: "text", title: "Field", when: ["how"] },
      },
    },
    above,
  );
  wrong(shared({ kind: "number", found: true }), "only a text field takes `found`");
  wrong(shared({ kind: "model", empty: "Opus" }), "only an optional field says what empty means");
  wrong(shared({ kind: "model", optional: true, empty: 5 }), `field "a"'s empty is text`);
  wrong({ title: "Loop", description: 5 } as unknown as SettingsInput, "description is text");
  assert.throws(() => declare("no spaces", { title: "Loop" }), "Name settings with letters");
});

it("how a text or a number is picked reaches the app, and the value stays what it was", () => {
  const fields = {
    zone: { kind: "text", title: "Zone", pick: "zone", default: "Europe/Paris" },
    times: {
      kind: "text",
      title: "Times",
      pick: "times",
      help: "With a space between them.",
      pickHelp: "More than one a day.",
      default: "08:30 18:00",
    },
    sites: { kind: "text", title: "Sites", pick: "sites", pattern: "^[a-z.]+$", optional: true },
    wait: { kind: "span", title: "Wait", default: "2 minutes" },
    looks: {
      kind: "number",
      title: "Looks",
      picks: [15, 60],
      takes: "wait",
      min: 1,
      max: 99,
      default: 60,
    },
  } as const;
  const made = declare("loop", { title: "Loop", shared: fields });
  const [zone, times, sites, , looks] = made.declaration.shared;
  // A zone under the name it has now, which Node's own list doesn't give.
  for (const name of ["America/Los_Angeles", "Asia/Kolkata", "Europe/Kyiv", "UTC"]) {
    assert.include(zone?.zones ?? [], name);
  }
  assert.notInclude(zone?.zones ?? [], "Asia/Calcutta");
  assert.strictEqual(zone?.zonesBefore?.["Asia/Calcutta"], "Asia/Kolkata");
  for (const name of Object.values(zone?.zonesBefore ?? {}))
    assert.include(zone?.zones ?? [], name);
  for (const name of zone?.zones ?? []) {
    assert.doesNotThrow(() => new Intl.DateTimeFormat("en", { timeZone: name }), name);
  }
  assert.deepStrictEqual(
    [times?.pick, times?.help, times?.pickHelp, times?.zones],
    ["times", "With a space between them.", "More than one a day.", undefined],
  );
  assert.deepStrictEqual([sites?.pick, sites?.pattern], ["sites", "^[a-z.]+$"]);
  assert.deepStrictEqual([looks?.picks, looks?.takes], [[15, 60], "wait"]);
  assert.deepStrictEqual(made.handle.now().shared, {
    zone: "Europe/Paris",
    times: "08:30 18:00",
    wait: "2 minutes",
    looks: 60,
  });
});

it("an app from before the hints reads the same declaration, as the fields it knows", () => {
  const { declaration } = declare("loop", {
    title: "Loop",
    shared: {
      times: { kind: "text", title: "Times", help: "Typed.", pick: "times", pickHelp: "Picked." },
      zone: { kind: "text", title: "Zone", pick: "zone", default: "UTC" },
      sites: { kind: "text", title: "Sites", pick: "sites", pattern: "^a$", optional: true },
      wait: { kind: "span", title: "Wait", default: "2 minutes" },
      looks: { kind: "number", title: "Looks", picks: [5], takes: "wait", min: 1, max: 9 },
    },
  });
  const sent = Schema.encodeSync(WorkflowSettingsField);
  const older = Schema.decodeUnknownSync(
    WorkflowSettingsField.mapFields(
      Struct.omit(["pick", "pickHelp", "pattern", "picks", "takes", "zones", "zonesBefore"]),
    ),
  );
  const plain = { optional: false, confirm: false };
  assert.deepStrictEqual(
    declaration.shared.map((field) => older(sent(field))).filter(({ kind }) => kind !== "span"),
    [
      { key: "times", kind: "text", title: "Times", help: "Typed.", ...plain },
      { key: "zone", kind: "text", title: "Zone", default: "UTC", ...plain },
      { key: "sites", kind: "text", title: "Sites", optional: true, confirm: false },
      { key: "looks", kind: "number", title: "Looks", min: 1, max: 9, ...plain },
    ],
  );
});

it("a field that can't be picked as it says stops the file loading", () => {
  const wrong = (field: Readonly<Record<string, unknown>>, says: string) =>
    assert.throws(
      () =>
        declare("loop", {
          title: "Loop",
          shared: { a: { title: "A", ...field } },
        } as unknown as SettingsInput),
      says,
    );
  const text = "only a text field that isn't `found` takes `pick`";
  wrong({ kind: "number", pick: "time" }, text);
  wrong({ kind: "text", found: true, optional: true, pick: "sites" }, text);
  wrong({ kind: "text", pick: "colour" }, "pick is one of zone, time, times, sites");
  wrong({ kind: "text", pick: "time", pattern: "a" }, "only `sites` take a `pattern`");
  wrong({ kind: "text", pick: "sites", pattern: "(" }, "pattern is a regular expression");
  wrong({ kind: "text", picks: [1] }, "only a number field takes `picks` and `takes`");
  wrong({ kind: "number", picks: 5 }, "picks are a list of whole numbers");
  for (const picks of [[null], Array(1)]) {
    wrong(
      { kind: "number", optional: true, min: 1, max: 9, picks },
      "picks are a list of whole numbers",
    );
  }
  wrong({ kind: "number", max: 20, picks: [5] }, "has a `min` and a `max`");
  wrong({ kind: "number", min: 1, max: 20, picks: [5, 50] }, "picks: A is at most 20.");
  wrong({ kind: "text", optional: true, pick: "zone" }, "is never optional");
  wrong({ kind: "text", optional: true, pick: "time" }, "is never optional");
  wrong({ kind: "number", takes: "gone" }, "only a field with `picks` takes `takes`");
  wrong(
    { kind: "number", min: 1, max: 9, picks: [5], takes: "gone" },
    "`takes` names a span field beside it",
  );
  wrong({ kind: "text", pickHelp: "Pick one." }, "takes `pickHelp`");
});

it("a seed that breaks a rule stops the file loading, saying what is wrong where", () => {
  assert.throws(() => declare("loop", loop(seeded(0))), "app: Review rounds is at least 1.");
  const made = declare("loop", loop(seeded()));
  assert.deepStrictEqual(made.handle.now(), {
    version: 0,
    shared: { sweep: "15 minutes" },
    entries: {
      app: {
        on: true,
        values: {
          project: "p1",
          base: "main",
          rounds: 3,
          reviewers: [{ name: "a", model: model("gpt") }],
        },
      },
    },
  });
});

it("once values are saved, only the seed's confirm fields count, and they win", () => {
  const saved: WorkflowSettingsValues = {
    shared: { sweep: "1 hour" },
    entries: {
      app: {
        on: false,
        values: {
          project: "p1",
          base: "dev",
          rounds: 5,
          reviewers: [{ name: "old", model: model("old") }],
        },
      },
    },
  };
  const source: SettingsSource = { get: () => ({ version: 4, values: saved }) };
  // The seed's rounds would fail the check, but the saved values hold rounds now.
  const made = declare("loop", loop(seeded(0)), source);
  const now = made.handle.now();
  assert.strictEqual(now.version, 4);
  assert.deepStrictEqual(now.shared, { sweep: "1 hour" });
  assert.deepStrictEqual(now.entries["app"]?.values, {
    project: "p1",
    base: "dev",
    rounds: 5,
    reviewers: [{ name: "a", model: model("gpt") }],
  });
  assert.isUndefined(made.handle.entry("app"), "a turned-off entry reads as not there");
});

it.effect("names the files a version came from as the declaration does now", () =>
  Effect.gen(function* () {
    const store = WorkflowSettings.memoryStore();
    yield* loaded(loop(seeded()), store);
    const renamed = () => ({ from: "the settings file", values: seeded()!()!.values });
    const { service } = yield* loaded(loop(renamed), store);
    // Kept as another file's, in the words of a version from before them too.
    const old = yield* store.version("loop", 1);
    yield* store.insert("loop", 1, old!.values, { label: "old.json" }, "Imported from old.json");
    yield* store.insert("loop", 2, old!.values, { label: "My phone" }, "Undid a version");
    assert.deepStrictEqual(
      (yield* service.list).groups[0]!.history.map((one) => [one.savedBy, one.note]),
      [
        ["My phone", "Undid a version"],
        ["the settings file", "Taken over from the settings file"],
        ["the settings file", "Taken over from the settings file"],
      ],
    );
    // Gone since, the files are still called what the declaration calls them.
    const gone = yield* loaded(
      loop(() => ({ from: "the settings file" })),
      store,
    );
    assert.deepStrictEqual(
      (yield* gone.service.list).groups[0]!.history.map((one) => one.savedBy),
      ["My phone", "the settings file", "the settings file"],
    );
  }),
);

it.effect("the seed is imported once as the first version, then saves follow it", () =>
  Effect.gen(function* () {
    const { service, reloads, store, load } = yield* loaded(loop(seeded()));
    const [group] = (yield* service.list).groups;
    assert.strictEqual(group?.version, 1);
    assert.strictEqual(group?.runsUnderWay, 2);
    assert.deepStrictEqual(
      group?.history.map((one) => [one.version, one.savedBy, one.note]),
      [[1, "projects.json", "Taken over from projects.json"]],
    );

    const next = withEntry(valuesOf(group!), "app", { rounds: 4, brief: "Be brief." });
    assert.deepStrictEqual(
      yield* service.save({ name: "loop", baseVersion: 1, values: next }, app),
      {
        version: 2,
      },
    );
    assert.deepStrictEqual(reloads, ["loop.ts"]);
    // Loading the file again imports nothing more: what was saved stands.
    yield* load();
    const [after] = (yield* service.list).groups;
    assert.strictEqual(after?.version, 2);
    assert.strictEqual(after?.values.entries["app"]?.values["rounds"], 4);
    assert.deepStrictEqual(after?.history[0]?.changes, [
      { entry: "app", field: "rounds", before: 3, after: 4 },
      { entry: "app", field: "brief" },
    ]);
    assert.strictEqual((yield* store.versions("loop", 10)).length, 2);
  }),
);

it.effect("only a signed-in app saves, and only over the version it read", () =>
  Effect.gen(function* () {
    const { service, reloads } = yield* loaded(loop(seeded()));
    const [group] = (yield* service.list).groups;
    const next = withEntry(valuesOf(group!), "app", { rounds: 4 });

    const tokenSave = yield* service
      .save({ name: "loop", baseVersion: 1, values: next }, { label: "t3 CLI" })
      .pipe(Effect.flip);
    assert.include(tokenSave.message, "Only a signed-in app can change workflow settings");

    const stale = yield* service
      .save({ name: "loop", baseVersion: 0, values: next }, app)
      .pipe(Effect.flip);
    assert.include(stale.message, "changed on another device");

    const unknown = yield* service
      .save({ name: "nothing", baseVersion: 1, values: next }, app)
      .pipe(Effect.flip);
    assert.include(unknown.message, `No loaded workflow declares settings("nothing")`);

    // Saving what is there already keeps no new version.
    assert.deepStrictEqual(
      yield* service.save({ name: "loop", baseVersion: 1, values: valuesOf(group!) }, app),
      { version: 1 },
    );
    assert.deepStrictEqual(reloads, []);
  }),
);

it.effect("a card's answer from a signed-in app saves as that app would, and no other does", () =>
  Effect.gen(function* () {
    const { made, service, reloads, store } = yield* loaded(loop(seeded()));
    const save = (change: Readonly<Record<string, unknown>>, answeredBySession?: string) =>
      made.handle.save(
        (now) => withEntry(now, "app", change),
        { answeredBy: "Phone", answeredBySession },
        "Answered a card",
      );
    for (const session of [undefined, ""]) {
      const unsigned = yield* save({ rounds: 4 }, session).pipe(Effect.flip);
      assert.include(unsigned.message, "Only a signed-in app can change workflow settings");
    }
    const ruled = yield* save({ base: "forbidden" }, "session-1").pipe(Effect.flip);
    assert.strictEqual(ruled.problems[0]?.message, "That base is not allowed.");
    assert.deepStrictEqual(reloads, []);

    assert.deepStrictEqual(yield* save({ rounds: 4 }, "session-1"), { version: 2 });
    assert.strictEqual(made.handle.entry("app")?.["rounds"], 4);
    assert.deepStrictEqual(reloads, ["loop.ts"]);
    // The same answer again, as a step run twice gives it, is no second change.
    assert.deepStrictEqual(yield* save({ rounds: 4 }, "session-1"), { version: 2 });
    const [group] = (yield* service.list).groups;
    assert.deepStrictEqual(
      group?.history.map((one) => [one.version, one.savedBy, one.note]),
      [
        [2, "Phone", "Answered a card"],
        [1, "projects.json", "Taken over from projects.json"],
      ],
    );
    assert.strictEqual((yield* store.versions("loop", 10)).length, 2);

    // A file checked outside the runtime has nowhere to save.
    const checked = declare("loop", loop(seeded()), { get: () => undefined });
    const nowhere = yield* checked.handle
      .save((now) => now, { answeredBySession: "session-1" }, "Answered a card")
      .pipe(Effect.flip);
    assert.include(nowhere.message, "can't be saved here");
  }),
);

it.effect("two cards answered at once are both saved", () =>
  Effect.gen(function* () {
    const { made } = yield* loaded(loop(seeded()));
    const answer = (change: Readonly<Record<string, unknown>>) =>
      made.handle.save(
        (now) => withEntry(now, "app", change),
        { answeredBy: "Phone", answeredBySession: "session-1" },
        "Answered a card",
      );
    yield* Effect.all([answer({ rounds: 4 }), answer({ brief: "Two at once" })], {
      concurrency: "unbounded",
    });
    assert.strictEqual(made.handle.now().version, 3);
    assert.deepInclude(made.handle.entry("app"), { rounds: 4, brief: "Two at once" });
  }),
);

it.effect("a save that breaks a rule or changes a confirm field keeps nothing", () =>
  Effect.gen(function* () {
    const { service, reloads } = yield* loaded(loop(seeded()));
    const [group] = (yield* service.list).groups;
    const values = valuesOf(group!);

    const tooMany = yield* service
      .save({ name: "loop", baseVersion: 1, values: withEntry(values, "app", { rounds: 99 }) }, app)
      .pipe(Effect.flip);
    assert.deepStrictEqual(tooMany.problems, [
      { entry: "app", field: "rounds", message: "Review rounds is at most 20." },
    ]);

    const ruled = yield* service
      .save(
        { name: "loop", baseVersion: 1, values: withEntry(values, "app", { base: "forbidden" }) },
        app,
      )
      .pipe(Effect.flip);
    assert.deepStrictEqual(ruled.problems, [
      { entry: "app", field: "base", message: "That base is not allowed." },
    ]);

    const reviewers = yield* service
      .save(
        {
          name: "loop",
          baseVersion: 1,
          values: withEntry(values, "app", {
            reviewers: [{ name: "a", model: model("cheaper") }],
          }),
        },
        app,
      )
      .pipe(Effect.flip);
    assert.deepStrictEqual(
      reviewers.problems.map((problem) => [problem.entry, problem.field]),
      [["app", "reviewers"]],
    );
    assert.include(
      reviewers.problems[0]?.message ?? "",
      "change it in the workflow's files on the server",
    );

    const [after] = (yield* service.list).groups;
    assert.strictEqual(after?.version, 1);
    assert.deepStrictEqual(reloads, []);
  }),
);

it.effect("undo sets back what one version changed, over what came after it", () =>
  Effect.gen(function* () {
    const { service } = yield* loaded(loop(seeded()));
    const first = valuesOf((yield* service.list).groups[0]!);
    yield* service.save(
      { name: "loop", baseVersion: 1, values: withEntry(first, "app", { rounds: 4 }) },
      app,
    );
    const second = valuesOf((yield* service.list).groups[0]!);
    yield* service.save(
      {
        name: "loop",
        baseVersion: 2,
        values: { ...withEntry(second, "app", {}, false), shared: { sweep: "1 hour" } },
      },
      app,
    );

    assert.deepStrictEqual(yield* service.undo({ name: "loop", baseVersion: 3, version: 2 }, app), {
      version: 4,
    });
    const [group] = (yield* service.list).groups;
    assert.strictEqual(group?.values.entries["app"]?.values["rounds"], 3);
    assert.strictEqual(group?.values.entries["app"]?.on, false, "version 3's change stands");
    assert.strictEqual(group?.values.shared["sweep"], "1 hour");
    assert.strictEqual(group?.history[0]?.note, "Undid version 2");
    assert.strictEqual(group?.history[0]?.savedBy, "Phone");

    const firstVersion = yield* service
      .undo({ name: "loop", baseVersion: 4, version: 1 }, app)
      .pipe(Effect.flip);
    assert.include(firstVersion.message, "The first version is where the history starts");
    const noSuch = yield* service
      .undo({ name: "loop", baseVersion: 4, version: 9 }, app)
      .pipe(Effect.flip);
    assert.include(noSuch.message, "There is no version 9 to undo.");
  }),
);

it.effect("undo refuses a version that changed an entry no longer there", () =>
  Effect.gen(function* () {
    // Reviewers changeable here, so entries can come and go.
    const input = loop(seeded());
    const { service } = yield* loaded({
      ...input,
      fields: { ...input.fields, reviewers: { ...input.fields!["reviewers"]!, confirm: false } },
    });
    const first = valuesOf((yield* service.list).groups[0]!);
    const extra = {
      on: true,
      values: { ...first.entries["app"]!.values, project: "p2" },
    };
    yield* service.save(
      {
        name: "loop",
        baseVersion: 1,
        values: { ...first, entries: { ...first.entries, web: extra } },
      },
      app,
    );
    const second = valuesOf((yield* service.list).groups[0]!);
    yield* service.save(
      {
        name: "loop",
        baseVersion: 2,
        values: withEntry(second, "web", { rounds: 6 }),
      },
      app,
    );
    yield* service.save(
      {
        name: "loop",
        baseVersion: 3,
        values: { ...second, entries: { app: second.entries["app"]! } },
      },
      app,
    );
    const gone = yield* service
      .undo({ name: "loop", baseVersion: 4, version: 3 }, app)
      .pipe(Effect.flip);
    assert.include(gone.message, "Version 3 changed web, which is no longer there.");
  }),
);

it.effect("undo takes out an entry a version added, and puts back one a version removed", () =>
  Effect.gen(function* () {
    const input = loop(seeded());
    const { service } = yield* loaded({
      ...input,
      fields: { ...input.fields, reviewers: { ...input.fields!["reviewers"]!, confirm: false } },
    });
    const first = valuesOf((yield* service.list).groups[0]!);
    const web = { on: true, values: { ...first.entries["app"]!.values, project: "p2", rounds: 6 } };
    yield* service.save(
      { name: "loop", baseVersion: 1, values: { ...first, entries: { ...first.entries, web } } },
      app,
    );
    const second = valuesOf((yield* service.list).groups[0]!);
    yield* service.save(
      { name: "loop", baseVersion: 2, values: withEntry(second, "app", { rounds: 5 }) },
      app,
    );

    yield* service.undo({ name: "loop", baseVersion: 3, version: 2 }, app);
    const without = valuesOf((yield* service.list).groups[0]!);
    assert.deepStrictEqual(Object.keys(without.entries), ["app"]);
    assert.strictEqual(without.entries["app"]?.values["rounds"], 5, "version 3's change stands");

    yield* service.undo({ name: "loop", baseVersion: 4, version: 4 }, app);
    const back = valuesOf((yield* service.list).groups[0]!);
    assert.deepStrictEqual(back.entries["web"], web);
    assert.strictEqual(back.entries["app"]?.values["rounds"], 5);

    // Taken out (6) and added again with other values (7): undoing the first addition leaves
    // the second one alone.
    yield* service.save(
      { name: "loop", baseVersion: 5, values: { ...back, entries: { app: back.entries["app"]! } } },
      app,
    );
    const readded = { on: true, values: { ...web.values, rounds: 9 } };
    const taken = valuesOf((yield* service.list).groups[0]!);
    yield* service.save(
      {
        name: "loop",
        baseVersion: 6,
        values: { ...taken, entries: { ...taken.entries, web: readded } },
      },
      app,
    );
    yield* service.undo({ name: "loop", baseVersion: 7, version: 2 }, app);
    const [group] = (yield* service.list).groups;
    assert.deepStrictEqual(group?.values.entries["web"], readded);

    // Taken out again (8): undoing the first removal (6) doesn't bring back the entry it took
    // out, as a later version added one again since.
    const now = valuesOf((yield* service.list).groups[0]!);
    yield* service.save(
      { name: "loop", baseVersion: 7, values: { ...now, entries: { app: now.entries["app"]! } } },
      app,
    );
    yield* service.undo({ name: "loop", baseVersion: 8, version: 6 }, app);
    const [last] = (yield* service.list).groups;
    assert.deepStrictEqual(Object.keys(last?.values.entries ?? {}), ["app"]);
  }),
);

it.effect("undo of a change to an entry taken out and added again since is refused", () =>
  Effect.gen(function* () {
    const input = loop(seeded());
    const { service } = yield* loaded({
      ...input,
      fields: { ...input.fields, reviewers: { ...input.fields!["reviewers"]!, confirm: false } },
    });
    const first = valuesOf((yield* service.list).groups[0]!);
    const web = { on: true, values: { ...first.entries["app"]!.values, project: "p2", rounds: 6 } };
    const save = (baseVersion: number, values: WorkflowSettingsValues) =>
      service.save({ name: "loop", baseVersion, values }, app);
    yield* save(1, { ...first, entries: { ...first.entries, web } });
    yield* save(2, withEntry(valuesOf((yield* service.list).groups[0]!), "web", { rounds: 7 }));
    yield* save(3, { ...first, entries: { app: first.entries["app"]! } });
    const readded = { on: true, values: { ...web.values, rounds: 9 } };
    yield* save(4, { ...first, entries: { ...first.entries, web: readded } });
    // Version 3 changed the web taken out in version 4, not the one there now.
    const refused = yield* service
      .undo({ name: "loop", baseVersion: 5, version: 3 }, app)
      .pipe(Effect.flip);
    assert.include(refused.message, "Version 3 changed web, which is no longer there.");
    const [group] = (yield* service.list).groups;
    assert.strictEqual(group?.version, 5);
    assert.deepStrictEqual(group?.values.entries["web"], readded);
  }),
);

it("saved values read with the defaults of fields declared since", () => {
  const input: SettingsInput = {
    title: "Later",
    shared: {
      sweep: { kind: "span", title: "Sweep", default: "15 minutes" },
      added: { kind: "number", title: "Added later", default: 4 },
    },
  };
  const saved: WorkflowSettingsValues = { shared: { sweep: "1 hour", gone: true }, entries: {} };
  const now = declare("later", input, { get: () => ({ version: 2, values: saved }) }).handle.now();
  assert.deepStrictEqual(now.shared, { sweep: "1 hour", added: 4 });
});

it.effect("undo of a save made after the files brought in an entry undoes only the save", () =>
  Effect.gen(function* () {
    let withWeb = false;
    const input: SettingsInput = {
      ...loop(),
      seed: () => {
        const given = seeded()!()!;
        const app = given.values.entries!["app"]!;
        return withWeb
          ? {
              ...given,
              values: { entries: { app, web: { values: { ...app.values, project: "p2" } } } },
            }
          : given;
      },
    };
    const { service, load } = yield* loaded(input);
    withWeb = true;
    yield* load();
    // Bringing web in is a version of the files' own, with nothing for the app to undo.
    const brought = (yield* service.list).groups[0]!;
    assert.strictEqual(brought.version, 2);
    assert.deepStrictEqual(
      [brought.history[0]?.savedBy, brought.history[0]?.note, brought.history[0]?.changes],
      ["projects.json", "Brought in web from projects.json", []],
    );
    const first = valuesOf(brought);
    assert.deepStrictEqual(Object.keys(first.entries), ["app", "web"]);
    yield* service.save(
      { name: "loop", baseVersion: 2, values: withEntry(first, "app", { rounds: 6 }) },
      app,
    );
    // The history gives the save only what it changed, not web, which the files brought in.
    const saved = (yield* service.list).groups[0]?.history[0];
    assert.deepStrictEqual(saved?.changes, [
      { entry: "app", field: "rounds", before: 3, after: 6 },
    ]);
    yield* service.undo({ name: "loop", baseVersion: 3, version: 3 }, app);
    const [group] = (yield* service.list).groups;
    assert.strictEqual(group?.version, 4);
    assert.strictEqual(group?.values.entries["app"]?.values["rounds"], 3);
    assert.deepStrictEqual(Object.keys(group?.values.entries ?? {}), ["app", "web"]);
  }),
);

it.effect("the first save to an entry the files brought in is in its history, and undoes", () =>
  Effect.gen(function* () {
    let withWeb = false;
    const input: SettingsInput = {
      ...loop(),
      seed: () => {
        const given = seeded()!()!;
        const app = given.values.entries!["app"]!;
        return withWeb
          ? {
              ...given,
              values: {
                entries: { app, web: { values: { ...app.values, project: "p2", rounds: 6 } } },
              },
            }
          : given;
      },
    };
    const { service, load } = yield* loaded(input);
    withWeb = true;
    yield* load();
    const first = valuesOf((yield* service.list).groups[0]!);
    yield* service.save(
      { name: "loop", baseVersion: 2, values: withEntry(first, "web", { rounds: 9 }) },
      app,
    );
    const saved = (yield* service.list).groups[0]?.history[0];
    assert.deepStrictEqual(saved?.changes, [
      { entry: "web", field: "rounds", before: 6, after: 9 },
    ]);
    // Loading again brings nothing new in, so it keeps no version.
    yield* load();
    assert.strictEqual((yield* service.list).groups[0]?.version, 3);
    yield* service.undo({ name: "loop", baseVersion: 3, version: 3 }, app);
    const [group] = (yield* service.list).groups;
    assert.strictEqual(group?.version, 4);
    assert.strictEqual(group?.values.entries["web"]?.values["rounds"], 6);
  }),
);

it.effect(
  "a confirm field the files changed is no version's change, even once its entry goes",
  () =>
    Effect.gen(function* () {
      let files: "first" | "changed" | "gone" = "first";
      const input: SettingsInput = {
        ...loop(),
        seed: () => {
          const given = seeded()!()!;
          const app = given.values.entries!["app"]!;
          const changed = {
            values: { ...app.values, reviewers: [{ name: "b", model: model("o") }] },
          };
          const web = { values: { ...app.values, project: "p2" } };
          return {
            ...given,
            values: {
              entries:
                files === "first" ? { app } : files === "changed" ? { app: changed } : { web },
            },
          };
        },
      };
      const { service, load } = yield* loaded(input);
      files = "changed";
      yield* load();
      const first = valuesOf((yield* service.list).groups[0]!);
      yield* service.save(
        { name: "loop", baseVersion: 1, values: { ...first, shared: { sweep: "30 minutes" } } },
        app,
      );
      // app leaves the files (web comes in), so its saved reviewers are all that's left of it.
      files = "gone";
      yield* load();
      const history = (yield* service.list).groups[0]?.history ?? [];
      assert.deepStrictEqual(
        history.map((one) => [
          one.version,
          one.changes.map((change) => [change.entry, change.field]),
        ]),
        [
          [3, []],
          [2, [[null, "sweep"]]],
          [1, []],
        ],
      );
      yield* service.undo({ name: "loop", baseVersion: 3, version: 2 }, app);
      const [group] = (yield* service.list).groups;
      assert.strictEqual(group?.version, 4);
      assert.strictEqual(group?.values.shared["sweep"], "15 minutes");
    }),
);

it.effect("an entry the files take out keeps its saved values through saves made meanwhile", () =>
  Effect.gen(function* () {
    let web: Readonly<Record<string, unknown>> | undefined = { rounds: 6 };
    const input: SettingsInput = {
      ...loop(),
      seed: () => {
        const given = seeded()!()!;
        const app = given.values.entries!["app"]!;
        return web === undefined
          ? given
          : {
              ...given,
              values: {
                entries: { app, web: { values: { ...app.values, project: "p2", ...web } } },
              },
            };
      },
    };
    const { service, load } = yield* loaded(input);
    const first = valuesOf((yield* service.list).groups[0]!);
    yield* service.save(
      { name: "loop", baseVersion: 1, values: withEntry(first, "web", { rounds: 9 }, false) },
      app,
    );
    // Taken out of the files, then a save while it is out, then back in the files.
    web = undefined;
    yield* load();
    const without = valuesOf((yield* service.list).groups[0]!);
    // It was off, so it stays, waiting for the files, without the reviewers they gave it.
    assert.deepStrictEqual(Object.keys(without.entries), ["app", "web"]);
    assert.strictEqual(without.entries["web"]?.on, false);
    assert.isUndefined(without.entries["web"]?.values["reviewers"]);
    yield* service.save(
      { name: "loop", baseVersion: 2, values: withEntry(without, "app", { rounds: 5 }) },
      app,
    );
    web = { rounds: 6 };
    yield* load();
    const back = valuesOf((yield* service.list).groups[0]!);
    assert.strictEqual(back.entries["web"]?.values["rounds"], 9);
    assert.strictEqual(back.entries["web"]?.on, false);
    assert.strictEqual(back.entries["app"]?.values["rounds"], 5);

    // The files trimmed to the entry's own defaults: an undo of the save before doesn't take
    // the files' values for the entry's saved ones.
    web = {};
    yield* load();
    yield* service.undo({ name: "loop", baseVersion: 3, version: 3 }, app);
    const [group] = (yield* service.list).groups;
    assert.strictEqual(group?.version, 4);
    assert.strictEqual(group?.values.entries["app"]?.values["rounds"], 3);
    assert.strictEqual(group?.values.entries["web"]?.values["rounds"], 9);
  }),
);

it.effect("undo of a version from before the files brought an entry in leaves that entry be", () =>
  Effect.gen(function* () {
    let web: Readonly<Record<string, unknown>> | undefined;
    const input: SettingsInput = {
      ...loop(),
      seed: () => {
        const given = seeded()!()!;
        const app = given.values.entries!["app"]!;
        return web === undefined
          ? given
          : {
              ...given,
              values: {
                entries: { app, web: { values: { ...app.values, project: "p2", ...web } } },
              },
            };
      },
    };
    const { service, load } = yield* loaded(input);
    web = { rounds: 6 };
    yield* load();
    const first = valuesOf((yield* service.list).groups[0]!);
    yield* service.save(
      { name: "loop", baseVersion: 2, values: withEntry(first, "app", { rounds: 5 }) },
      app,
    );
    // The files trimmed: web's rounds fall back to the default there, its saved 6 stands.
    web = {};
    yield* load();
    yield* service.undo({ name: "loop", baseVersion: 3, version: 3 }, app);
    const [group] = (yield* service.list).groups;
    assert.strictEqual(group?.values.entries["app"]?.values["rounds"], 3);
    assert.strictEqual(group?.values.entries["web"]?.values["rounds"], 6);
  }),
);

it.effect("two files cannot declare the same settings", () =>
  Effect.gen(function* () {
    const { registry, made } = yield* loaded(loop());
    assert.isUndefined(registry.clash("loop.ts", [made]));
    assert.include(registry.clash("other.ts", [made]) ?? "", "declared in loop.ts already");
    assert.include(registry.clash("loop.ts", [made, made]) ?? "", "twice");
    registry.forget("loop.ts");
    assert.isUndefined(registry.clash("other.ts", [made]));
  }),
);

it.effect("the database keeps each version, and a second save over one version is stale", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-workflow-settings-" });
    yield* Effect.gen(function* () {
      const store = yield* WorkflowSettings.makeStore;
      const { service } = yield* loaded(loop(seeded()), store);
      const first = valuesOf((yield* service.list).groups[0]!);
      yield* service.save(
        { name: "loop", baseVersion: 1, values: withEntry(first, "app", { rounds: 7 }) },
        app,
      );
      assert.strictEqual(
        yield* store.insert("loop", 1, first, app, null),
        "stale",
        "version 2 is taken",
      );
      // A new registry over the same table reads what was saved, as after a restart.
      const again = yield* loaded(loop(seeded()), yield* WorkflowSettings.makeStore);
      const [group] = (yield* again.service.list).groups;
      assert.strictEqual(group?.version, 2);
      assert.strictEqual(group?.values.entries["app"]?.values["rounds"], 7);
      assert.deepStrictEqual(
        group?.history.map((one) => [one.version, one.savedBy]),
        [
          [2, "Phone"],
          [1, "projects.json"],
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") })));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a save that would stop the file loading keeps nothing", () =>
  Effect.gen(function* () {
    const { service, reloads } = yield* loaded(loop(seeded()), undefined, (values) =>
      values.shared["sweep"] === "30 seconds" ? "every: run at most once a minute" : undefined,
    );
    const values = valuesOf((yield* service.list).groups[0]!);
    const refused = yield* service
      .save(
        { name: "loop", baseVersion: 1, values: { ...values, shared: { sweep: "30 seconds" } } },
        app,
      )
      .pipe(Effect.flip);
    assert.include(refused.message, "loop.ts would not load with these settings");
    assert.include(refused.message, "at most once a minute");
    assert.strictEqual((yield* service.list).groups[0]?.version, 1);
    assert.deepStrictEqual(reloads, []);
  }),
);

it.effect("adding or removing an entry can't set or drop its confirm fields", () =>
  Effect.gen(function* () {
    const { service } = yield* loaded(loop(seeded()));
    const values = valuesOf((yield* service.list).groups[0]!);
    const removed = yield* service
      .save({ name: "loop", baseVersion: 1, values: { ...values, entries: {} } }, app)
      .pipe(Effect.flip);
    assert.deepStrictEqual(
      removed.problems.map((problem) => [problem.entry, problem.field]),
      [
        ["app", null],
        ["app", "reviewers"],
      ],
    );
    assert.include(
      removed.message,
      "The workflow's files on the server list app: take it out there first.",
    );
    const added = yield* service
      .save(
        {
          name: "loop",
          baseVersion: 1,
          values: {
            ...values,
            entries: {
              ...values.entries,
              web: { on: true, values: { ...values.entries["app"]!.values, project: "p2" } },
            },
          },
        },
        app,
      )
      .pipe(Effect.flip);
    assert.deepStrictEqual(
      added.problems.map((problem) => [problem.entry, problem.field]),
      [
        ["web", null],
        ["web", "reviewers"],
      ],
    );
    // An entry with nothing in its confirm fields is still one the files don't list.
    const bare = {
      on: true,
      values: Object.fromEntries(
        Object.entries(values.entries["app"]!.values).filter(([key]) => key !== "reviewers"),
      ),
    };
    const noReviewers = yield* service
      .save(
        {
          name: "loop",
          baseVersion: 1,
          values: { ...values, entries: { ...values.entries, web: bare } },
        },
        app,
      )
      .pipe(Effect.flip);
    // Refused only for being on: its reviewers wait for the files, so none is no problem yet.
    assert.deepStrictEqual(
      noReviewers.problems.map((problem) => [problem.entry, problem.field]),
      [["web", null]],
    );
    assert.include(
      noReviewers.message,
      "web stays off until the workflow's files on the server list it.",
    );
  }),
);

it.effect("a project added in the app saves off and waits for the files to list it", () =>
  Effect.gen(function* () {
    let listed = false;
    const input: SettingsInput = {
      ...loop(),
      seed: () => {
        const given = seeded()!()!;
        const app = given.values.entries!["app"]!;
        return listed
          ? {
              ...given,
              values: {
                entries: {
                  app,
                  web: {
                    values: {
                      ...app.values,
                      project: "p9",
                      reviewers: [{ name: "b", model: model("o") }],
                    },
                  },
                },
              },
            }
          : given;
      },
      outside: (values) => ({
        title: "Set on the server",
        change: "Change these on the server.",
        problem: null,
        shared: [{ label: "Entries", value: Object.keys(values.entries).join(", ") }],
        entries: {},
      }),
    };
    const { service, load } = yield* loaded(input);
    const first = valuesOf((yield* service.list).groups[0]!);
    const { reviewers: _reviewers, ...copied } = first.entries["app"]!.values;
    const web = { on: false, values: { ...copied, project: "p2" } };
    yield* service.save(
      { name: "loop", baseVersion: 1, values: { ...first, entries: { ...first.entries, web } } },
      app,
    );
    const [saved] = (yield* service.list).groups;
    assert.deepStrictEqual(saved?.values.entries["web"], web);
    assert.deepStrictEqual(saved?.waiting, { from: "projects.json", entries: ["web"] });
    assert.deepStrictEqual(saved?.outside?.shared, [{ label: "Entries", value: "app, web" }]);
    assert.deepStrictEqual(
      saved?.history[0]?.changes.map((change) => [change.entry, change.field]),
      [
        ["web", null],
        ["web", "project"],
        ["web", "base"],
        ["web", "rounds"],
      ],
    );

    // Turning it on waits for the files; taking it out again is the app's to do.
    const on = yield* service
      .save(
        { name: "loop", baseVersion: 2, values: withEntry(saved!.values, "web", {}, true) },
        app,
      )
      .pipe(Effect.flip);
    assert.include(on.message, "web stays off until the workflow's files on the server list it.");
    yield* service.save(
      { name: "loop", baseVersion: 2, values: { ...first, shared: saved!.values.shared } },
      app,
    );
    assert.deepStrictEqual(Object.keys((yield* service.list).groups[0]!.values.entries), ["app"]);
    yield* service.undo({ name: "loop", baseVersion: 3, version: 3 }, app);

    // Once the files list it, its reviewers come from them and its own values stand.
    listed = true;
    yield* load();
    const [after] = (yield* service.list).groups;
    assert.deepStrictEqual(after?.waiting, { from: "projects.json", entries: [] });
    assert.strictEqual(after?.values.entries["web"]?.values["project"], "p2");
    assert.deepStrictEqual(after?.values.entries["web"]?.values["reviewers"], [
      { name: "b", model: model("o") },
    ]);
    assert.strictEqual(after?.values.entries["web"]?.on, false);
  }),
);

it.effect("a workflow that can't say what is set outside the app still lists its settings", () =>
  Effect.gen(function* () {
    const { service } = yield* loaded({
      ...loop(seeded()),
      outside: () => Promise.reject(new Error("connect ENOENT /run/limits/sock")),
    });
    const [group] = (yield* service.list).groups;
    assert.strictEqual(group?.version, 1);
    // It says what is missing; the reason, with its path, is in the server's log.
    assert.include(group?.outside?.problem ?? "", "a spending limit, couldn't be read");
    assert.notInclude(group?.outside?.problem ?? "", "/run");
    const wrong = yield* loaded({ ...loop(seeded()), outside: () => ({ title: 3 }) as never });
    const [other] = (yield* wrong.service.list).groups;
    assert.include(other?.outside?.problem ?? "", "a spending limit, couldn't be read");
  }),
);

it.effect("what is set outside the app can say what the server's own records hold", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* WorkflowsMigration;
    const run = (id: string, key: string, status: string) => sql`
      INSERT INTO workflow_runs
        (run_id, workflow, version, engine_tag, idempotency_key, title, status, input_json,
          result_json, started_at, updated_at)
      VALUES (${id}, 'ticket', 1, 't', ${key}, 'T', ${status}, '{"project":"app"}',
        ${`{"pr":"${id}"}`}, '2026-05-01', '2026-05-01')
    `;
    yield* run("r1", "runs/app/9/", "completed");
    // More than a page of them, with the one asked for last.
    yield* sql`
      WITH RECURSIVE n(at) AS (SELECT 1000 UNION ALL SELECT at + 1 FROM n WHERE at < 1600)
      INSERT INTO workflow_runs
        (run_id, workflow, version, engine_tag, idempotency_key, title, status, result_json,
          started_at, updated_at)
      SELECT 'n' || at, 'ticket', 1, 't', 'runs/app/' || at || '/', 'T', 'completed',
        '{"pr":"n"}', '2026-05-01', '2026-05-01' FROM n
    `;
    yield* run("r2", "runs/app_two/1/", "failed");
    yield* sql`
      INSERT INTO workflow_store (key, value_json, updated_at)
      VALUES ('chats/app', '{"last":"t1"}', '2026-05-01')
    `;
    const at = DateTime.makeUnsafe("2026-05-02T08:00:00.000Z");
    const shell = (id: string, deleted = false) =>
      ({
        id,
        title: `Chat ${id}`,
        createdAt: at,
        latestUserMessageAt: null,
        deletedAt: deleted ? at : null,
      }) as unknown as OrchestrationV2ThreadShell;
    const reads = yield* WorkflowSettings.makeReads((id) =>
      Effect.succeed(id === "t1" ? shell(id) : id === "t2" ? shell(id, true) : null),
    );
    const seen: Array<unknown> = [];
    const is = (pr: string) => (one: { readonly result: unknown }) =>
      (one.result as { readonly pr: string }).pr === pr;
    const { service } = yield* loaded(
      {
        ...loop(seeded()),
        outside: async (_values, given) => {
          seen.push(
            await given.completed("ticket", "runs/app/", is("r1")),
            await given.completed("ticket", "runs/app/", is("r2")),
            await given.completed("ticket", "runs/app_two/", () => true),
            await given.completed("other", "runs/app/", () => true),
            await given.stored("chats/app"),
            await given.stored("chats/web"),
            await given.thread("t1"),
            await given.thread("t2"),
            await given.thread("t3"),
          );
          return { title: "On the server", change: "", problem: null, shared: [], entries: {} };
        },
      },
      undefined,
      undefined,
      reads,
    );
    assert.strictEqual((yield* service.list).groups[0]?.outside?.problem, null);
    assert.deepStrictEqual(seen, [
      true,
      false,
      false,
      false,
      { last: "t1" },
      undefined,
      { title: "Chat t1", usedAt: "2026-05-02T08:00:00.000Z" },
      undefined,
      undefined,
    ]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it("where entries have confirm fields, the files say which entries there are, after a save too", () => {
  // Saved while the files gave nothing: only the shared sweep, no entries.
  const saved: WorkflowSettingsValues = { shared: { sweep: "1 hour" }, entries: {} };
  const source: SettingsSource = { get: () => ({ version: 1, values: saved }) };
  const withApp = declare("loop", loop(seeded()), source).handle.now();
  assert.deepStrictEqual(Object.keys(withApp.entries), ["app"], "the files' new entry comes in");
  assert.strictEqual(withApp.shared["sweep"], "1 hour", "the saved values still stand");

  // An entry the files no longer have goes; its saved values come back with it.
  const both: WorkflowSettingsValues = {
    shared: { sweep: "1 hour" },
    entries: {
      app: { on: false, values: { ...withApp.entries["app"]!.values, rounds: 7 } },
      gone: { on: true, values: { ...withApp.entries["app"]!.values, project: "p9" } },
    },
  };
  const later = declare("loop", loop(seeded()), { get: () => ({ version: 2, values: both }) });
  assert.deepStrictEqual(Object.keys(later.handle.now().entries), ["app"]);
  assert.strictEqual(later.handle.now().entries["app"]?.values["rounds"], 7);
  assert.strictEqual(later.handle.now().entries["app"]?.on, false);

  // An entry the files bring in after a save is checked whole, rules and all, as an import is.
  const withWeb = (web: Readonly<Record<string, unknown>>): SettingsInput => ({
    ...loop(),
    seed: () => {
      const given = seeded()!()!;
      const app = given.values.entries!["app"]!;
      return {
        ...given,
        values: {
          entries: { app, web: { values: { ...app.values, project: "p2", ...web } } },
        },
      };
    },
  });
  assert.throws(
    () => declare("loop", withWeb({ project: undefined }), source),
    "web: Project needs a value.",
  );
  assert.throws(
    () => declare("loop", withWeb({ base: "forbidden" }), source),
    "web: That base is not allowed.",
  );
  // An older saved value out of bounds doesn't keep the rules from the new entry.
  const outOfDate: SettingsSource = {
    get: () => ({
      version: 1,
      values: {
        shared: {},
        entries: {
          app: { on: true, values: { ...withApp.entries["app"]!.values, rounds: 99 } },
        },
      },
    }),
  };
  assert.throws(
    () => declare("loop", withWeb({ base: "forbidden" }), outOfDate),
    "web: That base is not allowed.",
  );
  assert.deepStrictEqual(Object.keys(declare("loop", withWeb({}), source).handle.now().entries), [
    "app",
    "web",
  ]);
});

it("once values are saved, the workflow's rules still hold for the confirm fields the files give", () => {
  const saved = declare("loop", loop(seeded())).handle.now();
  const source: SettingsSource = {
    get: () => ({ version: 2, values: { shared: saved.shared, entries: saved.entries } }),
  };
  const twice: SettingsInput = {
    ...loop(() => ({
      from: "projects.json",
      values: {
        entries: {
          app: {
            values: {
              project: "p1",
              base: "main",
              reviewers: [
                { name: "a", model: model("gpt") },
                { name: "b", model: model("gpt") },
              ],
            },
          },
        },
      },
    })),
    check: (values) =>
      Object.entries(values.entries).flatMap(([entry, { values: fields }]) => {
        const models = (fields["reviewers"] as ReadonlyArray<{ model: { model: string } }>).map(
          (slot) => slot.model.model,
        );
        return [
          ...(new Set(models).size === models.length
            ? []
            : [{ entry, field: "reviewers", message: "each reviewer needs a model of its own" }]),
          // A rule on a field the files no longer give doesn't stop the file loading.
          { entry, field: "base", message: "not looked at once saved" },
        ];
      }),
  };
  assert.throws(() => declare("loop", twice, source), "each reviewer needs a model of its own");
  assert.doesNotThrow(() =>
    declare("loop", { ...twice, check: (...given) => twice.check!(...given).slice(1) }, source),
  );
});

it("once values are saved, a rule they broke already is the app's to fix, and the file loads", () => {
  const saved = declare("loop", loop(seeded(15))).handle.now();
  const source: SettingsSource = {
    get: () => ({ version: 2, values: { shared: saved.shared, entries: saved.entries } }),
  };
  const ruled = (
    seed: SettingsInput["seed"],
    rule: (fields: Readonly<Record<string, unknown>>) => boolean,
  ): SettingsInput => ({
    ...loop(seed),
    check: (values) =>
      Object.entries(values.entries).flatMap(([entry, { values: fields }]) =>
        rule(fields) ? [{ entry, message: "a rule as a whole" }] : [],
      ),
  });
  // A rule added since that the saved rounds break: the file loads, so the app can fix them.
  assert.doesNotThrow(() =>
    declare(
      "loop",
      ruled(seeded(), (fields) => (fields["rounds"] as number) > 10),
      source,
    ),
  );
  // One the files' reviewers break still stops it.
  const renamed: SettingsInput["seed"] = () => {
    const given = seeded()!()!;
    const app = given.values.entries!["app"]!;
    return {
      ...given,
      values: {
        entries: {
          app: { values: { ...app.values, reviewers: [{ name: "b", model: model("gpt") }] } },
        },
      },
    };
  };
  assert.throws(
    () =>
      declare(
        "loop",
        ruled(renamed, (fields) =>
          (fields["reviewers"] as ReadonlyArray<{ readonly name: string }>).some(
            (reviewer) => reviewer.name === "b",
          ),
        ),
        source,
      ),
    "app: a rule as a whole",
  );
});

it.effect("an entry named like an object's own property is refused, not a crash", () =>
  Effect.gen(function* () {
    const { service } = yield* loaded(loop(seeded()));
    const values = valuesOf((yield* service.list).groups[0]!);
    const odd = yield* service
      .save(
        {
          name: "loop",
          baseVersion: 1,
          values: {
            ...values,
            entries: { ...values.entries, toString: { on: true, values: { project: "p3" } } },
          },
        },
        app,
      )
      .pipe(Effect.flip);
    assert.isTrue(isSettingsError(odd));
    assert.include(odd.message, "toString is not a name an entry can have");
  }),
);

class NotARepository extends Schema.TaggedError<NotARepository>()("NotARepository", {
  message: Schema.String,
}) {}

const remote = (name: string, url: string, isPrimary = false) => ({
  name,
  url,
  pushUrl: Option.none(),
  isPrimary,
});

it("a project's repositories are the GitHub repos its remotes name, the primary's first", () => {
  assert.deepStrictEqual(
    WorkflowSettings.githubRepos([
      remote("upstream", "https://github.com/Someone/Tool.git"),
      remote("origin", "git@github.com:Me/Tool.git", true),
      remote("mirror", "https://gitlab.com/me/tool.git"),
      remote("alias", "work:me/tool"),
      remote("again", "ssh://git@ssh.github.com:443/me/tool.git"),
    ]),
    ["me/tool", "someone/tool"],
  );
});

it.effect("a project with no GitHub remote is typed, and one that can't be read says why", () =>
  Effect.gen(function* () {
    const root = (found: boolean) => () =>
      Effect.succeed(found ? Option.some("/code/tool") : Option.none<string>());
    const remotes = (listed: ReadonlyArray<ReturnType<typeof remote>>) => () =>
      Effect.succeed(listed);
    assert.deepStrictEqual(
      yield* WorkflowSettings.projectRepos(
        {
          workspaceRoot: root(true),
          remotes: remotes([remote("origin", "git@github.com:me/tool", true)]),
        },
        "p1",
      ),
      { choices: [{ value: "me/tool", label: "me/tool" }], problem: null },
    );
    const none = yield* WorkflowSettings.projectRepos(
      { workspaceRoot: root(true), remotes: remotes([]) },
      "p1",
    );
    assert.isTrue(none.typed);
    assert.include(none.problem ?? "", "no GitHub remote");
    const gone = yield* WorkflowSettings.projectRepos(
      { workspaceRoot: root(false), remotes: remotes([]) },
      "p1",
    );
    assert.isUndefined(gone.typed);
    assert.include(gone.problem ?? "", "isn't on this server");
    const broken = yield* WorkflowSettings.projectRepos(
      {
        workspaceRoot: root(true),
        remotes: () => Effect.fail(new NotARepository({ message: "not a git repository" })),
      },
      "p1",
    );
    assert.isUndefined(broken.typed);
    assert.include(broken.problem ?? "", "not a git repository");
  }),
);

/** The loop with reviewers the app adds, removes and changes, on entries the files list. */
const slotLoop = (adopt?: SettingsInput["adopt"]) => {
  const input = loop();
  return {
    ...input,
    fields: {
      ...input.fields,
      reviewers: { kind: "model-slots", title: "Reviewers", min: 1 },
      proof: { kind: "switch", title: "Proof", confirm: true, default: false },
    },
    seed: () => {
      const given = seeded()!()!;
      const entry = given.values.entries!["app"]!;
      const reviewers = [
        { name: "a", model: model("gpt") },
        { name: "b", model: model("opus") },
      ];
      return {
        ...given,
        values: { entries: { app: { values: { ...entry.values, reviewers } } } },
      };
    },
    ...(adopt === undefined ? {} : { adopt }),
  } satisfies SettingsInput;
};

const slotsOf = (values: WorkflowSettingsValues) =>
  (
    values.entries["app"]!.values["reviewers"] as ReadonlyArray<{
      readonly name: string;
      readonly model: { readonly model: string };
    }>
  ).map((slot) => `${slot.name}:${slot.model.model}`);

const withSlots = (values: WorkflowSettingsValues, slots: ReadonlyArray<string>) =>
  withEntry(values, "app", {
    reviewers: slots.map((slot) => {
      const [name, chosen] = slot.split(":");
      return { name, model: model(chosen!) };
    }),
  });

/** The slot loop with a way to save its reviewers, undo a version, and read them. */
const slotApp = Effect.fn("slotApp")(function* () {
  const { service } = yield* loaded(slotLoop());
  const group = Effect.map(service.list, (list) => list.groups[0]!);
  const read = Effect.map(group, (now) => slotsOf(now.values));
  const save = Effect.fn(function* (...slots: ReadonlyArray<string>) {
    const now = yield* group;
    return yield* service.save(
      { name: "loop", baseVersion: now.version, values: withSlots(now.values, slots) },
      app,
    );
  });
  const undo = Effect.fn(function* (version: number) {
    const now = yield* group;
    return yield* service.undo({ name: "loop", baseVersion: now.version, version }, app);
  });
  return { group, read, save, undo };
});

it.effect("a saved model that can't run any more stops no other save", () =>
  Effect.gen(function* () {
    const runs = ["gpt", "opus", "glm"];
    const input = slotLoop();
    const { service, load } = yield* loaded({
      ...input,
      fields: {
        ...input.fields,
        reviewers: { ...input.fields.reviewers, models: runs },
        builder: { kind: "model", title: "Builder", optional: true, models: runs },
        proud: { kind: "switch", title: "Proud", default: false },
      },
    });
    const save = Effect.fn(function* (change: Readonly<Record<string, unknown>>) {
      const now = (yield* service.list).groups[0]!;
      return yield* service.save(
        { name: "loop", baseVersion: now.version, values: withEntry(now.values, "app", change) },
        app,
      );
    });
    const reviewers = (...models: ReadonlyArray<string>) => ({
      reviewers: models.map((slug, at) => ({ name: `r${at}`, model: model(slug) })),
    });
    yield* save({ ...reviewers("gpt", "opus"), builder: model("opus") });
    runs.splice(runs.indexOf("opus"), 1);
    yield* load();

    yield* save({ proud: true });
    yield* save({ brief: "Water the beds first." });
    // The other reviewer, one more, and the untouched one's level or place.
    yield* save(reviewers("glm", "opus"));
    yield* save(reviewers("gpt", "opus", "glm"));
    yield* save(reviewers("opus", "gpt"));

    const changed = yield* Effect.flip(save(reviewers("opus", "kimi")));
    assert.include(changed.message, "Reviewer 2 is on kimi, which can't run as a reviewer");
    assert.notInclude(changed.message, "Reviewer 1");
    yield* save({ ...reviewers("gpt", "glm"), builder: model("gpt") });
    const again = yield* Effect.flip(save(reviewers("gpt", "opus")));
    assert.include(again.message, "Reviewer 2 is on opus");
    const builder = yield* Effect.flip(save({ builder: model("opus") }));
    assert.include(builder.message, "Builder is on opus");
  }),
);

it.effect("model slots are added, removed and changed in the app, each in the history", () =>
  Effect.gen(function* () {
    const { group, read, save } = yield* slotApp();
    assert.deepStrictEqual(yield* read, ["a:gpt", "b:opus"]);
    for (const slots of [
      ["a:gpt", "b:opus", "c:glm"],
      ["b:opus", "c:glm"],
      ["b:kimi", "c:glm"],
    ]) {
      yield* save(...slots);
      assert.deepStrictEqual(yield* read, slots);
      const [latest] = (yield* group).history;
      assert.deepStrictEqual(
        latest?.changes.map((change) => [change.entry, change.field]),
        [["app", "reviewers"]],
      );
    }
  }),
);

it.effect(
  "a model its field can't run is refused in the app's words, in one field and in a slot",
  () =>
    Effect.gen(function* () {
      const input = slotLoop();
      const { service } = yield* loaded({
        ...input,
        fields: {
          ...input.fields,
          reviewers: { ...input.fields.reviewers, models: ["gpt", "opus", "glm-*"] },
          builder: { kind: "model", title: "Builder", optional: true, models: ["gpt"] },
        },
        check: (values, nameOf) => {
          const { base, builder } = values.entries["app"]!.values;
          return base === "forbidden" ? [`Not with ${nameOf(builder as never)}.`] : [];
        },
      });
      const now = (yield* service.list).groups[0]!;
      const save = (values: WorkflowSettingsValues) =>
        service.save({ name: "loop", baseVersion: now.version, values }, app, ({ model }) =>
          model.toUpperCase(),
        );
      const slot = yield* Effect.flip(save(withSlots(now.values, ["a:gpt", "b:glm"])));
      assert.strictEqual(
        slot.message,
        "Reviewer 2 is on GLM, which can't run as a reviewer on this server. Pick another model for it.",
      );
      const one = yield* Effect.flip(
        save(withEntry(now.values, "app", { builder: model("gpt-mini") })),
      );
      assert.strictEqual(
        one.message,
        "Builder is on GPT-MINI, which can't run in this role on this server. Pick another model for it.",
      );
      const rule = yield* Effect.flip(
        save(withEntry(now.values, "app", { base: "forbidden", builder: model("gpt") })),
      );
      assert.strictEqual(rule.message, "Not with GPT.");
      yield* save(withSlots(now.values, ["a:gpt", "b:glm-5"]));
    }),
);

it.effect("undo sets back only the model slots that version added, removed or changed", () =>
  Effect.gen(function* () {
    const { read, save, undo } = yield* slotApp();
    yield* save("a:gpt", "b:opus", "c:glm"); // 2 adds c
    yield* save("a:kimi", "b:opus", "c:glm"); // 3 changes a
    yield* save("a:kimi", "c:glm"); // 4 removes b
    yield* undo(2);
    assert.deepStrictEqual(yield* read, ["a:kimi"]);
    yield* undo(4);
    assert.deepStrictEqual(yield* read, ["a:kimi", "b:opus"]);
    yield* undo(3);
    assert.deepStrictEqual(yield* read, ["a:gpt", "b:opus"]);
  }),
);

it.effect("undo leaves a model slot that was taken out or put back since to that version", () =>
  Effect.gen(function* () {
    const { read, save, undo } = yield* slotApp();
    yield* save("a:gpt"); // 2 removes b
    yield* undo(2); // 3 puts b back
    yield* save("a:gpt"); // 4 removes b again
    yield* undo(2);
    assert.deepStrictEqual(yield* read, ["a:gpt"]);
    yield* undo(4);
    assert.deepStrictEqual(yield* read, ["a:gpt", "b:opus"]);
    yield* save("a:gpt", "b:kimi"); // 6 changes b
    yield* save("a:gpt"); // 7 removes it
    yield* save("a:gpt", "b:glm"); // 8 adds another of its name
    yield* undo(6);
    assert.deepStrictEqual(yield* read, ["a:gpt", "b:glm"]);
  }),
);

it.effect("undo puts a model slot back in its place among those still there", () =>
  Effect.gen(function* () {
    const { read, save, undo } = yield* slotApp();
    yield* save("a:gpt", "b:opus", "c:glm", "d:kimi"); // 2
    yield* save("a:gpt", "c:glm", "d:kimi"); // 3 removes b
    yield* save("c:glm", "d:kimi"); // 4 removes a, which came before it
    yield* save("c:glm", "d:kimi", "e:sonnet"); // 5
    yield* undo(3);
    assert.deepStrictEqual(yield* read, ["b:opus", "c:glm", "d:kimi", "e:sonnet"]);
    yield* undo(4);
    assert.deepStrictEqual(yield* read, ["a:gpt", "b:opus", "c:glm", "d:kimi", "e:sonnet"]);
    yield* save("a:gpt", "e:sonnet"); // 8 removes three in a row
    yield* undo(8);
    assert.deepStrictEqual(yield* read, ["a:gpt", "b:opus", "c:glm", "d:kimi", "e:sonnet"]);
  }),
);

it.effect("undo moves model slots back, and leaves where later versions put the others", () =>
  Effect.gen(function* () {
    const { read, save, undo } = yield* slotApp();
    yield* save("b:opus", "a:gpt"); // 2 moves b up
    yield* undo(2);
    assert.deepStrictEqual(yield* read, ["a:gpt", "b:opus"]);
    yield* save("a:gpt", "b:opus", "c:glm"); // 4 adds c
    yield* save("b:opus", "a:gpt", "c:glm"); // 5 moves b up
    yield* save("c:glm", "b:kimi", "a:gpt"); // 6 moves c to the front, and changes b
    yield* undo(5);
    assert.deepStrictEqual(yield* read, ["c:glm", "a:gpt", "b:kimi"]);
    yield* save("d:sonnet", "b:kimi", "c:glm"); // 8 moves b and c, adds d and removes a
    yield* undo(8);
    assert.deepStrictEqual(yield* read, ["c:glm", "a:gpt", "b:kimi"]);
    yield* save("b:kimi", "a:gpt", "c:glm"); // 10 turns them round
    yield* save("a:gpt", "c:glm"); // 11 removes b
    yield* undo(10);
    assert.deepStrictEqual(yield* read, ["c:glm", "a:gpt"]);
  }),
);

it.effect("undo of the first model slots keeps those added since", () =>
  Effect.gen(function* () {
    const { service } = yield* loaded(slotLoop());
    const group = Effect.map(service.list, (list) => list.groups[0]!);
    const saveOff = Effect.fn(function* (slots?: ReadonlyArray<string>) {
      const now = yield* group;
      const { reviewers: _, ...bare } = now.values.entries["app"]!.values;
      const off = { ...now.values, entries: { app: { on: false, values: bare } } };
      const values = slots === undefined ? off : withSlots(off, slots);
      yield* service.save({ name: "loop", baseVersion: now.version, values }, app);
    });
    const undo = Effect.fn(function* (version: number) {
      const now = yield* group;
      yield* service.undo({ name: "loop", baseVersion: now.version, version }, app);
      return (yield* group).values;
    });
    yield* saveOff(); // 2
    yield* saveOff(["a:gpt", "b:opus"]); // 3
    // With none added since, the field is as it was: not there.
    assert.notProperty((yield* undo(3)).entries["app"]!.values, "reviewers"); // 4
    yield* saveOff(["a:gpt", "b:opus"]); // 5
    yield* saveOff(["a:gpt", "b:opus", "c:glm"]); // 6
    assert.deepStrictEqual(slotsOf(yield* undo(5)), ["c:glm"]);
  }),
);

it.effect("undo of a version later ones undid already changes nothing", () =>
  Effect.gen(function* () {
    const { group, save, undo } = yield* slotApp();
    yield* save("a:gpt", "b:opus", "c:glm");
    yield* save("a:gpt", "b:opus");
    yield* undo(2);
    assert.strictEqual((yield* group).version, 3);
  }),
);

it.effect("an entry that is off may be saved before its model slots, and turns on with them", () =>
  Effect.gen(function* () {
    const { service } = yield* loaded(slotLoop());
    const now = (yield* service.list).groups[0]!;
    const { reviewers: _, ...bare } = now.values.entries["app"]!.values;
    const saves = (on: boolean) =>
      service.save(
        {
          name: "loop",
          baseVersion: now.version,
          values: { ...now.values, entries: { app: { on, values: bare } } },
        },
        app,
      );
    assert.include((yield* saves(true).pipe(Effect.flip)).message, "Reviewers");
    yield* saves(false);
    assert.isFalse((yield* service.list).groups[0]!.values.entries["app"]!.on);
  }),
);

it.effect("values from before a file declared its fields so are adopted once, as a version", () =>
  Effect.gen(function* () {
    const store = WorkflowSettings.memoryStore();
    const old = yield* loaded(slotLoop(), store);
    const first = (yield* old.service.list).groups[0]!;
    yield* old.service.save(
      { name: "loop", baseVersion: 1, values: withSlots(first.values, ["a:kimi", "b:opus"]) },
      app,
    );
    // Each slot now says whether it is quick, which the older versions don't.
    const { service, load } = yield* loaded(
      slotLoop((values) => ({
        ...values,
        entries: Object.fromEntries(
          Object.entries(values.entries).map(([name, entry]) => [
            name,
            {
              ...entry,
              values: {
                ...entry.values,
                reviewers: (
                  entry.values["reviewers"] as ReadonlyArray<WorkflowSettingsValues["shared"]>
                ).map((slot) => ({ quick: false, ...slot })),
              },
            },
          ]),
        ),
      })),
      store,
    );
    const [group] = (yield* service.list).groups;
    assert.strictEqual(group!.version, 3);
    assert.strictEqual(group!.history[0]?.note, "Took over reviewers from projects.json");
    yield* load();
    assert.strictEqual((yield* service.list).groups[0]!.version, 3);
    // The save before it changed one model, and reads and undoes as that.
    assert.deepStrictEqual(
      group!.history
        .find((version) => version.version === 2)
        ?.changes.map((change) => change.field),
      ["reviewers"],
    );
    yield* service.undo({ name: "loop", baseVersion: 3, version: 2 }, app);
    const [back] = (yield* service.list).groups;
    assert.deepStrictEqual(back!.values.entries["app"]!.values["reviewers"], [
      { name: "a", model: model("gpt"), quick: false },
      { name: "b", model: model("opus"), quick: false },
    ]);
  }),
);

it.effect("a folder's picker lists what the workflow gives, and says so when it can't", () =>
  Effect.gen(function* () {
    const input = (choices: SettingsInput["choices"]): SettingsInput => ({
      title: "Loop",
      entries: "project",
      fields: {
        links: { kind: "choices", title: "Links", folders: "Ledger", optional: true },
        labels: { kind: "choices", title: "Labels", options: ["a"], optional: true },
      },
      ...(choices === undefined ? {} : { choices }),
    });
    const asks = {
      settings: "loop",
      entry: "app",
      field: "links",
      from: "linked",
      search: "b",
    } as const;
    const { service } = yield* loaded(
      input(async ({ from, search }) => ({
        choices: [{ value: from, label: search }],
        problem: null,
      })),
    );
    assert.deepStrictEqual(yield* service.folderChoices(asks), {
      choices: [{ value: "linked", label: "b" }],
      problem: null,
    });
    for (const wrong of [{ field: "labels" }, { settings: "other" }]) {
      const none = yield* service.folderChoices({ ...asks, ...wrong });
      assert.deepStrictEqual(none.choices, []);
      assert.include(none.problem ?? "", "Open them again");
    }
    const failing = yield* loaded(input(() => Promise.reject(new Error("ENOENT /run/secret"))));
    assert.deepStrictEqual(yield* failing.service.folderChoices(asks), {
      choices: [],
      problem: "The list couldn't be read just now. The server's log says why.",
    });
    assert.throws(() => declare("loop", input(undefined)), "needs `choices`");
    const list = { kind: "choices", title: "One", optional: true } as const;
    const by = (
      foldersBy: ReadonlyArray<string>,
      picked: { folders?: string; options?: string[] },
    ) =>
      declare("loop", {
        ...input(async () => ({ choices: [], problem: null })),
        fields: {
          links: { ...list, ...picked, foldersBy },
          labels: { ...list, options: ["a"] },
        },
      }).declaration.fields[0]?.foldersBy;
    assert.deepEqual(by(["labels"], { folders: "Ledger" }), ["labels"]);
    assert.throws(() => by(["gone"], { folders: "Ledger" }), "only `folders` take `foldersBy`");
    assert.throws(() => by(["labels"], { options: ["a"] }), "only `folders` take `foldersBy`");
  }),
);
