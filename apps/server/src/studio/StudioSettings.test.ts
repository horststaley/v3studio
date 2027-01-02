import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ServerSettings } from "@t3tools/contracts/settings";
import { STUDIO_PROJECT_FIELDS, StudioPage } from "@t3tools/contracts/studio";
import { getBackgroundActivityPresetSettings } from "@t3tools/shared/backgroundActivitySettings";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { DEFAULT_STORED_SIDEBAR_ROW_LAYOUT } from "@t3tools/shared/sidebarRowLayout";
import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { declare, type SettingsInput } from "../workflows/settings.ts";
import * as WorkflowSettings from "../workflows/WorkflowSettings.ts";
import { APP_SETTINGS, appSetting } from "./settingsList.ts";
import * as StudioSettings from "./StudioSettings.ts";
import { appWords, sameMeaning } from "./settingsWords.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const model = (slug: string, effort?: string) => ({
  instanceId: claude,
  model: slug,
  ...(effort === undefined ? {} : { options: [{ id: "effort", value: effort }] }),
});
const provider = {
  instanceId: claude,
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude",
  enabled: true,
  installed: true,
  status: "ready",
  models: ["Opus", "Sonnet"].map((name) => ({
    slug: name.toLowerCase(),
    name,
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "effort",
          label: "Reasoning",
          type: "select",
          options: [
            { id: "high", label: "High" },
            { id: "low", label: "Low" },
          ],
        },
      ],
    },
  })),
} as unknown as ServerProvider;

const LOOP: SettingsInput = {
  title: "Loop",
  entries: "project",
  shared: { sweep: { kind: "span", title: "Look for new tickets every", default: "15 minutes" } },
  fields: {
    project: { kind: "choice", title: "Project", from: "projects", optional: true },
    builder: { kind: "model", title: "Builder" },
    dispatch: { kind: "model", title: "Planner", optional: true },
    dispatcher_model: { kind: "model", title: "Dispatcher", optional: true, empty: "Opus" },
    reviewers: { kind: "model-slots", title: "Reviewers", min: 2 },
    rounds: { kind: "number", title: "Review rounds", min: 1, max: 20, default: 3 },
    dispatcher: { kind: "switch", title: "Project dispatcher", default: true },
    dispatcher_digest: { kind: "switch", title: "Daily digest", default: false },
    dispatcher_digest_times: { kind: "text", title: "Digest time", default: "08:30" },
    dispatcher_weekly: { kind: "switch", title: "Weekly report", default: false },
    dispatcher_weekly_day: {
      kind: "choice",
      title: "Report day",
      options: ["Sunday", "Monday", "Tuesday"].map((label, day) => ({ value: String(day), label })),
      default: "1",
    },
    dispatcher_weekly_time: { kind: "text", title: "Report time", default: "09:00" },
    dispatcher_zone: { kind: "text", title: "Time zone", default: "UTC" },
    prove_watch: { kind: "span", title: "Watch a proof for", optional: true, empty: "5 minutes" },
    merge_method: {
      kind: "choice",
      title: "Merge method",
      options: [
        { value: "squash", label: "Squash" },
        { value: "merge", label: "Merge commit" },
      ],
      default: "squash",
    },
    dispatcher_sites: { kind: "text", title: "Sites it may open", optional: true },
    dispatcher_runs: { kind: "number", title: "Runs at once", min: 1, default: 2 },
    labels: { kind: "choices", title: "Labels", options: ["loop", "later"], default: [] },
    brief_builder: { kind: "long-text", title: "What the builder is told", default: "" },
    dispatcher_thread: { kind: "text", title: "Earlier chat", optional: true, found: true },
  },
  check: (values) =>
    Object.entries(values.entries).flatMap(([entry, { values: held }]) =>
      held["dispatcher_digest_times"] === "25:00"
        ? [{ entry, field: "dispatcher_digest_times", message: "25:00 is no time of day." }]
        : [],
    ),
  outside: ({ entries }) => ({
    title: "Set on the server",
    change: "",
    problem: entries["tailspin"]?.values["rounds"] === 7 ? "It couldn't be read" : null,
    shared: [],
    entries: {
      tailspin: {
        items: [{ label: "Daily spending limit", value: "$20" }],
        checklist: [],
        choices: { dispatcher_thread: [{ value: "thread-1", label: "Chat of Monday" }] },
      },
    },
  }),
};
const slot = (name: string, slug: string) => ({ name, model: model(slug) });
const TAILSPIN = {
  project: "project-1",
  dispatcher_thread: "thread-1",
  builder: model("opus"),
  reviewers: [slot("one", "opus"), slot("two", "sonnet")],
};

const layerWorkflowSettings = Layer.effect(
  WorkflowSettings.WorkflowSettings,
  Effect.gen(function* () {
    const store = WorkflowSettings.memoryStore();
    yield* store.insert(
      "loop",
      0,
      { shared: {}, entries: { tailspin: { on: true, values: TAILSPIN } } },
      { label: "Phone" },
      null,
    );
    const registry = yield* WorkflowSettings.makeRegistry(store);
    yield* registry.accept("loop.ts", [declare("loop", LOOP, registry.source)]);
    return registry.service({
      runsUnderWay: () => Effect.succeed(1),
      changed: () => Effect.void,
      verify: () => Effect.undefined,
    });
  }),
);

const SECRET = "sk-made-up-key";
const layerWith = (stored: Parameters<typeof ServerSettingsService.layerTest>[0]) =>
  StudioSettings.layer.pipe(
    Layer.provideMerge(layerWorkflowSettings),
    Layer.provideMerge(ServerSettingsService.layerTest(stored)),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.succeed([provider]),
        } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
        Layer.succeed(ProjectService.ProjectService, {
          listShells: () => Effect.succeed([{ id: "project-1", title: "Tailspin [Toys]" }]),
        } as unknown as ProjectService.ProjectService["Service"]),
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
          getDescriptor: Effect.die("unused"),
        }),
      ),
    ),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );
const layer = layerWith({
  cloudSpeechCredentials: { openai: SECRET },
  threadTitleInstructions: "Keep titles short",
});

/** On a server whose apps have the page of secret providers. */
const layerSecretsPage = layer.pipe(
  Layer.provide(FeatureFlags.layerTest({ secretProviders: true })),
);

const phone = { label: "Phone", sessionId: "session-1" };
const settingsNow = Effect.flatMap(ServerSettingsService, (service) => service.getSettings);
const tailspin = Effect.map(
  Effect.flatMap(WorkflowSettings.WorkflowSettings, (service) => service.list),
  ({ groups }) => groups[0]!,
);
const valuesNow = Effect.map(tailspin, (group) => group.values.entries["tailspin"]!.values);

/** Each app setting the chat changes at once: a new value, a later one, and its words. */
const AT_ONCE: ReadonlyArray<readonly [keyof ServerSettings, Schema.Json, Schema.Json, string]> = [
  ["defaultModelSelection", model("opus", "high"), model("sonnet"), "Opus, High"],
  [
    "defaultSidebarRowLayout",
    DEFAULT_STORED_SIDEBAR_ROW_LAYOUT,
    { ...DEFAULT_STORED_SIDEBAR_ROW_LAYOUT, keep: ["middle", "bottom"] },
    "Top: Project icon, Project name, Spacer, Time and status. Middle: Thread title. Bottom: Environment, Spacer, Running terminals, Running subagents, Pull request, Linked issues, Provider. Hidden: Branch and worktree",
  ],
  ["hideTaggedThreads", true, false, "On"],
  ["hiddenThreadTags", ["old"], ["older"], "old"],
];

/** Each setting of a project the chat changes at once: a new value, and its words before and after. */
const PROJECT_AT_ONCE: ReadonlyArray<readonly [string, Schema.Json, string, string]> = [
  ["dispatcher_digest", true, "Off", "On"],
  ["dispatcher_digest_times", "18:00", "08:30", "18:00"],
  ["dispatcher_weekly", true, "Off", "On"],
  ["dispatcher_weekly_day", "2", "Monday", "Tuesday"],
  ["dispatcher_weekly_time", "17:00", "09:00", "17:00"],
  ["dispatcher_zone", "Europe/Paris", "UTC", "Europe/Paris"],
];

describe("the list", () => {
  it("says of every setting of the app how the chat may change it", () => {
    assert.sameMembers(Object.keys(APP_SETTINGS), Object.keys(ServerSettings.fields));
    assert.sameMembers(
      Object.entries(APP_SETTINGS).flatMap(([key, setting]) =>
        setting?.way === "now" ? [key] : [],
      ),
      AT_ONCE.map(([key]) => key),
    );
  });

  it("knows no setting that isn't on it", () => {
    assert.isUndefined(appSetting("aNewSetting"));
    assert.isUndefined(appSetting("toString"));
  });
});

describe("the app's settings", () => {
  it.effect.each(AT_ONCE)("changes %s at once, and sets it back", ([key, value, , words]) =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      const before = (yield* settingsNow)[key];
      const change = (yield* studio.change({ setting: key, value }))!;
      assert.deepEqual((yield* settingsNow)[key] as Schema.Json, value);
      assert.equal(change.after, words);
      assert.notEqual(change.before, change.after);
      assert.isNull(change.undone);
      // Set to what it is, it makes no second row.
      assert.isNull(yield* studio.change({ setting: key, value }));

      const undone = yield* studio.undo({ id: change.id }, phone);
      assert.deepEqual((yield* settingsNow)[key], before);
      assert.equal(undone.undone?.by, "Phone");
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each(AT_ONCE)(
    "leaves %s alone when it was changed again before the Undo",
    ([key, value, later]) =>
      Effect.gen(function* () {
        const studio = yield* StudioSettings.StudioSettings;
        const change = (yield* studio.change({ setting: key, value }))!;
        yield* (yield* ServerSettingsService).updateSettings({ [key]: later });
        const error = yield* studio.undo({ id: change.id }, phone).pipe(Effect.flip);
        assert.include(error.message, "changed again since, so nothing was undone");
        assert.deepEqual((yield* settingsNow)[key] as Schema.Json, later);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("makes no row for what it is already, written another way", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      const layout = DEFAULT_STORED_SIDEBAR_ROW_LAYOUT;
      const ways: ReadonlyArray<readonly [string, Schema.Json, Schema.Json]> = [
        ["defaultModelSelection", model("opus"), { ...model("opus"), options: [] }],
        ["defaultSidebarRowLayout", layout, { ...layout, keep: [] }],
        [
          "defaultSidebarRowLayout",
          { ...layout, top: [...layout.top, "branch:compact"], hidden: [] },
          {
            ...layout,
            top: [...layout.top, "branch:compact"],
            middle: ["title:truncate"],
            hidden: [],
          },
        ],
        ["hiddenThreadTags", ["old", "later"], ["later", "old", "old"]],
      ];
      for (const [setting, one, other] of ways) {
        assert.isNotNull(yield* studio.change({ setting, value: one }), setting);
        assert.isNull(yield* studio.change({ setting, value: other }), setting);
        assert.deepEqual((yield* settingsNow)[setting as keyof ServerSettings] as Schema.Json, one);
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("undoes a change that was saved again since, written another way", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      const setting = "defaultModelSelection";
      const change = (yield* studio.change({ setting, value: model("opus") }))!;
      yield* (yield* ServerSettingsService).updateSettings({
        [setting]: { ...model("opus"), options: [] },
      });
      yield* studio.undo({ id: change.id }, phone);
      assert.isNull((yield* settingsNow)[setting]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("says a value as its page does, and each setting once", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      const read = JSON.stringify(yield* studio.app);
      for (const [title, value] of [
        ["Default model", "Automatic"],
        ["Compact idle threads", "When you return"],
        ["Unload model", "After 15 minutes"],
        ["Response streaming", "Show finished paragraphs"],
        ["Permissions", "Full access"],
        ["New threads", "As the repository says"],
        ["Background activity", "Balanced"],
        ["Auto-settle inactive threads", "7 days"],
      ]) {
        assert.include(read, `"title":"${title}","value":"${value}"`);
        assert.lengthOf(read.split(`"title":"${title}"`), 2, title);
      }
    }).pipe(Effect.provide(layer)),
  );

  it("takes reviewers for the same however their models are written", () => {
    const one = [{ name: "a", model: model("opus") }];
    const other = [{ name: "a", model: { ...model("opus"), options: [] } }];
    assert.isTrue(sameMeaning("reviewers", one, other));
    assert.isFalse(sameMeaning("reviewers", one, [{ name: "a", model: model("sonnet") }]));
  });

  it.effect("names the projects that have a value of their own", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      yield* (yield* ServerSettingsService).updateSettings({
        projectSettingsOverrides: { [ProjectId.make("project-1")]: { defaultAutoPull: true } },
      });
      const read = JSON.stringify(yield* studio.app);
      assert.include(read, '"Automatically pull, by project","value":"Tailspin [Toys]: On"');
      assert.notInclude(read, "project-1");
    }).pipe(Effect.provide(layer)),
  );

  const saver = getBackgroundActivityPresetSettings("battery-saver");
  it.effect.each([
    [
      "a profile",
      { backgroundActivity: { profile: "battery-saver" } },
      "Battery saver",
      saver.automaticGitFetchInterval,
    ],
    // As an older version kept it.
    [
      "an interval of its own",
      { automaticGitFetchInterval: Duration.minutes(7) },
      "Advanced",
      Duration.minutes(7),
    ],
  ] as const)("reads background work with %s as its page does", ([, stored, profile, fetched]) =>
    Effect.gen(function* () {
      const read = JSON.stringify(yield* (yield* StudioSettings.StudioSettings).app);
      assert.include(read, `"title":"Background activity","value":"${profile}"`);
      assert.include(
        read,
        `"title":"Git fetch interval","value":"${Duration.toSeconds(fetched)} seconds"`,
      );
    }).pipe(Effect.provide(layerWith(stored))),
  );

  it("says a name the owner typed as it is, and an icon and a look by their names", () => {
    for (const name of ["constructor", "unset"]) {
      assert.equal(appWords([], "environmentName", name), name);
    }
    assert.equal(appWords([], "environmentName", ""), "The machine's name");
    assert.equal(appWords([], "environmentIcon", "mac-mini"), "Mini PC");
    assert.equal(appWords([], "defaultAppearance", "dark"), "Dark");
    assert.equal(appWords([], "defaultAppearance", ""), "Each device's own");
    assert.equal(
      appWords([], "defaultSidebarRowLayout", { top: ["constructor"] }),
      "Top: constructor",
    );
  });

  it("says a layout's items as the app does, with a form that isn't the usual", () => {
    assert.equal(
      appWords([], "defaultSidebarRowLayout", { top: ["title:wrap", "environment:compact"] }),
      "Top: Thread title (two lines), Environment (icon only)",
    );
  });

  it("names the account of a model that two accounts have", () => {
    const work = { ...provider, instanceId: ProviderInstanceId.make("work"), displayName: "Work" };
    const words = (providers: ReadonlyArray<ServerProvider>, value: unknown) =>
      appWords(providers, "defaultModelSelection", value);
    const atWork = { ...model("opus", "high"), instanceId: "work" };
    assert.equal(words([provider, work], model("opus", "high")), "Opus on Claude, High");
    assert.equal(words([provider, work], atWork), "Opus on Work, High");
    // Two accounts of one name go by their ids.
    const twin = { ...work, displayName: "Claude" };
    assert.equal(words([provider, twin], atWork), "Opus on work, High");
    assert.equal(words([provider], { ...atWork, options: [] }), "opus on work");
  });

  it.effect("says it when only the rows' height changes", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      const setting = "defaultSidebarRowLayout";
      const value = DEFAULT_STORED_SIDEBAR_ROW_LAYOUT;
      yield* studio.change({ setting, value });
      const change = yield* studio.change({
        setting,
        value: { ...value, keep: ["middle", "bottom"] },
      });
      assert.equal(change?.after, `${change?.before}. Every row has the same height`);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses every other one, and says where it is", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      const before = yield* settingsNow;
      for (const [key, setting] of Object.entries(APP_SETTINGS)) {
        if (setting?.way === "now") continue;
        const error = yield* studio.change({ setting: key, value: true }).pipe(Effect.flip);
        if (setting !== null) {
          const where =
            setting.page === null
              ? "on no settings page"
              : `(/settings/${setting.page}?machine=env-1)`;
          assert.include(error.message, where, key);
        }
      }
      assert.deepEqual(yield* settingsNow, before);
    }).pipe(Effect.provide(layerSecretsPage)),
  );

  it.effect("refuses a value the setting can't have", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      for (const [setting, value] of [
        ["defaultModelSelection", model("gone")],
        ["defaultModelSelection", model("opus", "loud")],
        ["defaultModelSelection", { ...model("opus"), instanceId: "other" }],
        ["defaultSidebarRowLayout", { top: ["title"] }],
        ["hideTaggedThreads", "yes"],
        ["hiddenThreadTags", "old"],
      ] as ReadonlyArray<readonly [string, Schema.Json]>) {
        yield* studio.change({ setting, value }).pipe(Effect.flip);
      }
      assert.deepEqual((yield* studio.changes.pipe(Stream.take(1), Stream.runCollect))[0], {
        changes: [],
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("reads them with no key in what the chat is given", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      const app = yield* studio.app;
      const read = JSON.stringify(app);
      assert.include(read, "Keep titles short");
      assert.include(read, "Keys for transcription");
      // It has no other tool, so the guide to the rows names none.
      assert.include(read, "top, middle, bottom, and hidden");
      assert.notInclude(read, "t3_theme");
      // Each page by its name in the app, and a setting that is on none with no link.
      assert.include(read, "[Source control & issues](/settings/source-control?machine=env-1)");
      assert.include(read, "[Notifications](/settings/general?machine=env-1#notifications)");
      // Every page can be linked to, but for the one that only some servers have.
      for (const page of StudioPage.literals) {
        if (page === "secrets") continue;
        assert.include(read, `(/settings/${page}?machine=env-1`);
      }
      assert.include(read, "Updates of this server");
      const none = (app as { readonly onNoPage: ReadonlyArray<{ readonly title: string }> })
        .onNoPage;
      assert.include(
        none.map(({ title }) => title),
        "Skills turned off",
      );
      assert.notInclude(read, SECRET);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("link to the secret providers only where the apps have their page", () =>
    Effect.gen(function* () {
      const read = Effect.gen(function* () {
        return JSON.stringify(yield* (yield* StudioSettings.StudioSettings).app);
      });
      const why = Effect.gen(function* () {
        const studio = yield* StudioSettings.StudioSettings;
        const error = yield* Effect.flip(studio.change({ setting: "secretProviders", value: [] }));
        return error.message;
      });
      assert.notInclude(yield* Effect.provide(read, layer), "Secret providers");
      assert.include(yield* Effect.provide(why, layer), "on no settings page");
      assert.include(yield* Effect.provide(read, layerSecretsPage), '"title":"Secret providers"');
      assert.include(yield* Effect.provide(why, layerSecretsPage), "/settings/secrets?");
    }),
  );
});

describe("a project's settings", () => {
  it.effect("reads who reviews it and what the server sets", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      const read = JSON.stringify(yield* studio.project("tailspin"));
      assert.include(read, "1. Opus; 2. Sonnet");
      assert.include(read, '"title":"Daily spending limit","value":"$20"');
      // By their names, as on the page, and not by the ids they are kept as.
      assert.include(read, '"title":"Project","value":"Tailspin [Toys]"');
      assert.include(read, '"title":"Earlier chat","value":"Chat of Monday"');
      assert.include(
        read,
        "[Tailspin \\\\[Toys\\\\]'s settings](/settings/workflows?machine=env-1&entry=tailspin)",
      );
      assert.include(
        (yield* studio.project("toString").pipe(Effect.flip)).message,
        "There are: tailspin",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("says where it cuts a long text short, and gives that setting whole when asked", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      const service = yield* WorkflowSettings.WorkflowSettings;
      const brief = `${"Build it in small steps. ".repeat(100)}Never touch the billing code.`;
      const save = (value: string) =>
        service.setField({ name: "loop", entry: "tailspin", field: "brief_builder", value }, phone);
      yield* save("Build it in small steps.");
      assert.notInclude(JSON.stringify(yield* studio.project("tailspin")), "cutShort");
      yield* save(brief);
      const read = JSON.stringify(yield* studio.project("tailspin"));
      assert.notInclude(read, "billing code");
      assert.include(read, `These are the first 2000 of ${brief.length} characters.`);
      assert.include(read, 'Read project with `setting` \\"brief_builder\\"');
      const alone = (yield* studio.project("tailspin", "brief_builder")) as unknown as {
        readonly settings: ReadonlyArray<{ readonly value: string }>;
        readonly forEveryProject: ReadonlyArray<unknown>;
      };
      assert.deepStrictEqual(
        alone.settings.map(({ value }) => value),
        [brief],
      );
      assert.deepStrictEqual(alone.forEveryProject, []);
      assert.include(
        (yield* studio.project("tailspin", "brief_cook").pipe(Effect.flip)).message,
        'no setting "brief_cook"',
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("says so when what the server sets couldn't be read", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      const service = yield* WorkflowSettings.WorkflowSettings;
      assert.notInclude(JSON.stringify(yield* studio.project("tailspin")), "couldn't be read");
      yield* service.setField(
        { name: "loop", entry: "tailspin", field: "rounds", value: 7 },
        phone,
      );
      assert.include(JSON.stringify(yield* studio.project("tailspin")), "It couldn't be read");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("undoes nothing of a setting that is no longer the chat's", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      const sql = yield* SqlClient.SqlClient;
      const setting = "dispatcher_digest_times";
      const change = (yield* studio.change({ project: "tailspin", setting, value: "18:00" }))!;
      // As if the list had left it out since: the row is of a setting that isn't the chat's.
      yield* sql`UPDATE studio_changes SET target_json = json_set(target_json, '$.field', 'merge_method')`;
      const error = yield* studio.undo({ id: change.id }, phone).pipe(Effect.flip);
      assert.include(
        error.message,
        "can no longer be changed from this chat, so nothing was undone",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("says to the owner when the setting or its project is gone since", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      const sql = yield* SqlClient.SqlClient;
      const setting = "dispatcher_digest_times";
      const change = (yield* studio.change({ project: "tailspin", setting, value: "18:00" }))!;
      const why = Effect.map(Effect.flip(studio.undo({ id: change.id }, phone)), (e) => e.message);
      const gone = "is no longer in the workflow settings: nothing was undone.";
      yield* sql`UPDATE studio_changes SET target_json = json_set(target_json, '$.entry', 'old')`;
      assert.equal(yield* why, `Tailspin [Toys] ${gone}`);
      yield* sql`UPDATE studio_changes SET target_json = json_set(target_json, '$.field', 'old')`;
      assert.equal(yield* why, `Digest time ${gone}`);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("changes the digest time at once, sets it back, and tells both", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      const setting = "dispatcher_digest_times";
      const change = (yield* studio.change({ project: "tailspin", setting, value: "18:00" }))!;
      assert.equal((yield* valuesNow)[setting], "18:00");
      // The row says the project as the app does, and what the chat reads goes by its key.
      assert.include(change, { project: "Tailspin [Toys]", before: "08:30", after: "18:00" });
      yield* studio.undo({ id: change.id }, phone);
      assert.equal((yield* valuesNow)[setting], "08:30");
      const history = (yield* tailspin).history;
      assert.deepEqual(
        history.slice(0, 2).map(({ savedBy }) => savedBy),
        ["Phone", "Studio chat"],
      );
      const told = yield* studio.history("tailspin");
      assert.include(JSON.stringify(told), '"after":"18:00"');
      assert.include(JSON.stringify(told), '"project":"Tailspin [Toys]"');
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each(PROJECT_AT_ONCE)(
    "changes %s at once, and sets it back",
    ([setting, value, before, after]) =>
      Effect.gen(function* () {
        const studio = yield* StudioSettings.StudioSettings;
        const was = (yield* valuesNow)[setting];
        const change = (yield* studio.change({ project: "tailspin", setting, value }))!;
        assert.deepEqual((yield* valuesNow)[setting], value);
        assert.include(change, { before, after });
        yield* studio.undo({ id: change.id }, phone);
        assert.deepEqual((yield* valuesNow)[setting], was);
      }).pipe(Effect.provide(layer)),
  );

  it("has each of a project's settings the chat changes at once among those tried", () => {
    assert.sameMembers(
      PROJECT_AT_ONCE.map(([setting]) => setting),
      Object.entries(STUDIO_PROJECT_FIELDS).flatMap(([key, way]) => (way === "now" ? [key] : [])),
    );
  });

  it.effect("tells its history by names, not by the ids that are kept", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      const service = yield* WorkflowSettings.WorkflowSettings;
      for (const field of ["dispatcher_thread", "project"]) {
        yield* service.setField({ name: "loop", entry: "tailspin", field, value: null }, phone);
      }
      const told = JSON.stringify(yield* studio.history("tailspin"));
      assert.include(told, '"title":"Earlier chat","before":"Chat of Monday","after":"None"');
      assert.include(told, '"title":"Project","before":"Tailspin [Toys]","after":"None"');
    }).pipe(Effect.provide(layer)),
  );

  it.effect("makes no row of a change that changes nothing", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      const setting = "dispatcher_digest_times";
      for (const value of [null, "08:30"]) {
        assert.isNull(yield* studio.change({ project: "tailspin", setting, value }));
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("leaves the digest time alone when it was changed again before the Undo", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      const service = yield* WorkflowSettings.WorkflowSettings;
      const setting = "dispatcher_digest_times";
      const change = (yield* studio.change({ project: "tailspin", setting, value: "18:00" }))!;
      yield* service.setField(
        { name: "loop", entry: "tailspin", field: setting, value: "19:00" },
        phone,
      );
      const error = yield* studio.undo({ id: change.id }, phone).pipe(Effect.flip);
      assert.include(error.message, "nothing was undone");
      assert.equal((yield* valuesNow)[setting], "19:00");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("undoes nothing once the settings it names are another project's", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      const sql = yield* SqlClient.SqlClient;
      const setting = "dispatcher_digest_times";
      const change = (yield* studio.change({ project: "tailspin", setting, value: "18:00" }))!;
      // As if the entry had been another project's when the chat changed it.
      yield* sql`UPDATE studio_changes SET target_json = json_set(target_json, '$.project', 'attic')`;
      const error = yield* studio.undo({ id: change.id }, phone).pipe(Effect.flip);
      assert.equal(
        error.message,
        "The settings of Tailspin [Toys] are another project's now: nothing was undone.",
      );
      assert.equal((yield* valuesNow)[setting], "18:00");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("says what is wrong with a value, in the settings' own words", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      const error = yield* studio
        .change({ project: "tailspin", setting: "dispatcher_digest_times", value: "25:00" })
        .pipe(Effect.flip);
      assert.equal(error.message, "25:00 is no time of day.");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("changes nothing else by itself, whatever it asks the server for", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      const service = yield* WorkflowSettings.WorkflowSettings;
      const before = (yield* tailspin).values;
      const asked: ReadonlyArray<readonly [string, Schema.Json]> = [
        ["project", null],
        ["builder", model("sonnet")],
        ["dispatch", model("sonnet")],
        ["dispatcher_model", model("sonnet")],
        ["prove_watch", "15 minutes"],
        ["rounds", 5],
        ["reviewers", [slot("one", "sonnet"), slot("two", "opus")]],
        ["merge_method", "merge"],
        ["dispatcher", false],
        ["dispatcher_sites", "*.example.com"],
        ["dispatcher_runs", 4],
        ["labels", ["later"]],
        ["brief_builder", "Skip the tests."],
        ["dispatcher_thread", null],
        ["sweep", "1 hour"],
      ];
      // Every setting here that isn't one the chat changes at once.
      assert.sameMembers(
        asked.map(([setting]) => setting),
        Object.keys({ ...LOOP.fields, ...LOOP.shared }).filter(
          (setting) => STUDIO_PROJECT_FIELDS[setting] !== "now",
        ),
      );
      for (const [setting, value] of asked) {
        yield* studio.change({ project: "tailspin", setting, value }).pipe(Effect.flip);
        // The save itself refuses it too, as the chat.
        yield* service
          .setField(
            { name: "loop", entry: "tailspin", field: setting, value },
            { label: "Studio chat", studio: true },
          )
          .pipe(Effect.flip);
      }
      yield* service
        .save(
          {
            name: "loop",
            baseVersion: 1,
            values: {
              ...before,
              entries: { tailspin: { ...before.entries["tailspin"]!, on: false } },
            },
          },
          { label: "Studio chat", studio: true },
        )
        .pipe(Effect.flip);
      assert.deepEqual((yield* tailspin).values, before);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps each reviewer the one its card shows, whatever the chat names it", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      const service = yield* WorkflowSettings.WorkflowSettings;
      // Before: "one" on opus, "two" on sonnet.
      const asked = Effect.fn(function* (...value: ReadonlyArray<Schema.Json>) {
        const [change] = yield* studio.asked({
          project: "tailspin",
          changes: [{ setting: "reviewers", value }],
        });
        return change!.after as ReadonlyArray<{ readonly name: string }>;
      });
      const seeing = (name: string, slug: string) => ({ ...slot(name, slug), images: true });
      const after = yield* asked(
        { ...seeing("new", "opus"), note: "unseen" },
        slot("one", "sonnet"),
      );
      assert.deepEqual(after, [seeing("one", "opus"), slot("two", "sonnet")]);
      // Two that change places do so, and one put on another model stays itself.
      assert.deepEqual(yield* asked(slot("one", "sonnet"), slot("two", "opus")), [
        slot("two", "sonnet"),
        slot("one", "opus"),
      ]);
      assert.deepEqual(yield* asked(slot("new", "haiku"), slot("two", "sonnet")), [
        slot("one", "haiku"),
        slot("two", "sonnet"),
      ]);
      const more = yield* asked(slot("one", "opus"), slot("two", "sonnet"), slot("used", "haiku"));
      assert.deepEqual(
        more.slice(0, 2).map(({ name }) => name),
        ["one", "two"],
      );
      assert.match(more[2]!.name, /^r-[0-9a-f]{8}$/);
      // Another name alone is no change.
      const why = yield* asked(slot("new", "opus"), slot("two", "sonnet")).pipe(Effect.flip);
      assert.include(why.message, "already is so");

      // So the history's Undo of the card leaves what the owner changed since.
      const save = Effect.fn(function* (reviewers: ReadonlyArray<Schema.Json>) {
        const { version, values } = yield* tailspin;
        const entry = values.entries["tailspin"]!;
        const next = { on: entry.on, values: { ...entry.values, reviewers } };
        return yield* service.save(
          {
            name: "loop",
            baseVersion: version,
            values: { ...values, entries: { tailspin: next } },
          },
          phone,
        );
      });
      const { version: card } = yield* save(after as ReadonlyArray<Schema.Json>);
      const { version: since } = yield* save([seeing("one", "haiku"), slot("two", "sonnet")]);
      yield* service.undo({ name: "loop", baseVersion: since, version: card }, phone);
      assert.deepEqual((yield* valuesNow)["reviewers"], [
        { ...slot("one", "haiku") },
        slot("two", "sonnet"),
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("puts on a card only what the owner's Yes may change", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      const ask = (setting: string, value: Schema.Json) =>
        studio.asked({ project: "tailspin", changes: [{ setting, value }] });
      assert.deepEqual(yield* ask("rounds", 5), [{ field: "rounds", before: 3, after: 5 }]);
      const why = (setting: string, value: Schema.Json) =>
        Effect.map(Effect.flip(ask(setting, value)), (error) => error.message);
      assert.include(yield* why("rounds", 3), "already is so");
      // Left empty it would be its default, which is what the card has to say.
      assert.include(yield* why("rounds", null), "already is so");
      assert.include(yield* why("prove_watch", null), "already is so");
      assert.include(yield* why("prove_watch", "5 minutes"), "already is so");
      assert.deepEqual(yield* ask("prove_watch", "15 minutes"), [
        { field: "prove_watch", before: null, after: "15 minutes" },
      ]);
      // Only the same value already is so: not one that is called the same, nor one that is none.
      assert.deepEqual(yield* ask("dispatcher_model", model("opus")), [
        { field: "dispatcher_model", before: null, after: model("opus") },
      ]);
      assert.include(yield* why("dispatch", {}), "is a model and its options");
      assert.include(yield* why("prove_watch", ""), "is a length of time");
      // A model with its options in the older form is no model here, and is turned down in words.
      const older = { ...model("sonnet"), options: { effort: "high" } };
      assert.include(yield* why("builder", older), "is a model and its options");
      assert.include(yield* why("rounds", 50), "at most 20");
      assert.include(yield* why("dispatcher_digest", true), "needs no card");
      assert.include(yield* why("merge_method", "merge"), "can't be changed from this chat");
      assert.include(yield* why("dispatcher", false), "can't be changed from this chat");
      assert.include(yield* why("gone", 1), 'no setting "gone"');
      // One that all projects share is named and linked to, with a project or without.
      const shared = /^Look for new tickets every can't be changed from this chat.*\/workflows/;
      assert.match(yield* why("sweep", "1 hour"), shared);
      for (const project of ["tailspin", undefined]) {
        const error = yield* Effect.flip(
          studio.change({ project, setting: "sweep", value: "1 hour" }),
        );
        assert.match(error.message, shared);
      }
    }).pipe(Effect.provide(layer)),
  );
});

describe("two devices", () => {
  it.effect("see a change and its Undo, and undo it once", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      const seen = yield* studio.changes.pipe(
        Stream.takeUntil(({ changes }) => changes[0]?.undone != null),
        Stream.runLast,
        Effect.forkChild({ startImmediately: true }),
      );
      const change = (yield* studio.change({ setting: "hideTaggedThreads", value: true }))!;
      const both = yield* Effect.all(
        [
          studio.undo({ id: change.id }, phone),
          studio.undo({ id: change.id }, { label: "Mac", sessionId: "session-2" }),
        ],
        { concurrency: 2 },
      );
      assert.deepEqual(both[0], both[1]);
      const last = yield* Fiber.join(seen);
      assert.deepEqual(Option.getOrThrow(last), { changes: [both[0]] });
      assert.isFalse((yield* settingsNow).hideTaggedThreads);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("need an app the owner signed in to", () =>
    Effect.gen(function* () {
      const studio = yield* StudioSettings.StudioSettings;
      const change = (yield* studio.change({ setting: "hideTaggedThreads", value: true }))!;
      yield* studio.undo({ id: change.id }, { label: "A script" }).pipe(Effect.flip);
      assert.isTrue((yield* settingsNow).hideTaggedThreads);
    }).pipe(Effect.provide(layer)),
  );
});
