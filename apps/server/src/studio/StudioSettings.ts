// What the Studio chat does with settings: reads them, changes the few the server's list lets it
// change at once, and keeps each change with both values, so that the owner can undo it from any
// device. `settingsList.ts` is the list, and every action here goes by it.
import { ModelSelection as ModelSelectionSchema } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import { isProviderAvailable } from "@t3tools/contracts/server";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import {
  type StudioChange,
  type StudioChanges,
  StudioError,
  type StudioPage,
  type StudioUndoInput,
} from "@t3tools/contracts/studio";
import type {
  WorkflowSettingsEntry,
  WorkflowSettingsField,
  WorkflowSettingsGroup,
} from "@t3tools/contracts/workflowSettings";
import {
  SETTINGS_PAGE_NAMES,
  settingsPageHref,
  type SettingsPageLink,
} from "@t3tools/shared/settingsPageLinks";
import {
  normalizeServerBackgroundActivitySettings,
  resolveServerBackgroundActivitySettings,
} from "@t3tools/shared/backgroundActivitySettings";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { type SettingsNames, settingsNames } from "@t3tools/shared/workflowSettingsNames";
import {
  DEFAULT_STORED_SIDEBAR_ROW_LAYOUT,
  SIDEBAR_ROW_LAYOUT_FORM,
  sidebarRowLayoutProblem,
} from "@t3tools/shared/sidebarRowLayout";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { redactServerSettingsForClient, ServerSettingsService } from "../serverSettings.ts";
import { type ModelName, same } from "../workflows/settings.ts";
import * as WorkflowSettings from "../workflows/WorkflowSettings.ts";
import {
  workflowTitle,
  BY_PROJECT,
  APP_SETTINGS,
  appSetting,
  DEVICE_SETTINGS,
  LOOP_SETTINGS,
  OTHER_PAGES,
  type StudioWay,
  workflowWay,
} from "./settingsList.ts";
import {
  appWords,
  byProjectWords,
  fieldWords,
  modelProblem,
  sameMeaning,
  withOwnNames,
} from "./settingsWords.ts";

/** As many rows as a client is given: a chat's older ones still show what its agent said. */
const CHANGES_SHOWN = 300;
/** How much of each brief or other long text comes with a project; one asked for alone comes whole. */
const TEXT_SHOWN = 2_000;
/** Who made a change, in the project's history. */
const STUDIO = { label: "Studio chat", studio: true } as const;

const fail = (message: string) => new StudioError({ message });
/** A new reviewer's. Random, as the settings page has it: an Undo may bring back one from before. */
const newName = () => `r-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`;

const Value = Schema.NullOr(Schema.Json);
/** What a change was made to. */
const Target = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("app"), key: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("project"),
    entry: Schema.String,
    /** The project the entry was for then, and what the app called it. */
    project: Value,
    called: Schema.String,
    field: Schema.String,
  }),
]);
type Target = typeof Target.Type;
const Row = Schema.Struct({
  id: Schema.String,
  target: Schema.fromJsonString(Target),
  title: Schema.String,
  before: Schema.fromJsonString(Value),
  after: Schema.fromJsonString(Value),
  beforeText: Schema.String,
  afterText: Schema.String,
  changedAt: Schema.String,
  undoneAt: Schema.NullOr(Schema.String),
  undoneBy: Schema.NullOr(Schema.String),
});
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const decodeModel = Schema.decodeUnknownEffect(ModelSelectionSchema);

const toChange = (row: typeof Row.Type): StudioChange => ({
  id: row.id as StudioChange["id"],
  title: row.title,
  ...(row.target.kind === "project" ? { project: row.target.called } : {}),
  before: row.beforeText,
  after: row.afterText,
  changedAt: row.changedAt,
  undone: row.undoneAt === null ? null : { at: row.undoneAt, by: row.undoneBy ?? "" },
});

/** One field of a project that the chat asks the owner about, as its card's run is given it. */
export interface AskedField {
  readonly field: string;
  /** Null for a field with no value. */
  readonly before: Schema.Json;
  readonly after: Schema.Json;
}

export class StudioSettings extends Context.Service<
  StudioSettings,
  {
    /** Every app setting by its page, those each device keeps, other pages, and the projects. */
    readonly app: Effect.Effect<Schema.Json, StudioError>;
    /** A project's workflow settings as they are now, or the one named `setting`, a long text whole. */
    readonly project: (
      project: string,
      setting?: string,
    ) => Effect.Effect<Schema.Json, StudioError>;
    /** What changed: the projects' histories, or one's, and what the Studio chat changed. */
    readonly history: (project?: string) => Effect.Effect<Schema.Json, StudioError>;
    /** The accounts that are on, with their models and each one's options. */
    readonly models: Effect.Effect<Schema.Json>;
    /** Changes one setting at once; null when it already is so. */
    readonly change: (input: {
      readonly setting: string;
      readonly project?: string | undefined;
      readonly value: Schema.Json;
    }) => Effect.Effect<StudioChange | null, StudioError>;
    /** Checks what the chat wants to ask the owner about a project, with what it is now. */
    readonly asked: (input: {
      readonly project: string;
      readonly changes: ReadonlyArray<{ readonly setting: string; readonly value: Schema.Json }>;
    }) => Effect.Effect<ReadonlyArray<AskedField>, StudioError>;
    /** Sets a change back, unless the setting was changed again since. */
    readonly undo: (
      input: StudioUndoInput,
      by: WorkflowSettings.SavedBy,
    ) => Effect.Effect<StudioChange, StudioError>;
    readonly changes: Stream.Stream<StudioChanges, StudioError>;
  }
>()("t3/studio/StudioSettings") {}

const ON_CARD =
  "It changes only on the owner's Yes: put it on a card with `ask`, and change nothing yourself.";

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettingsService;
  const workflowSettings = yield* WorkflowSettings.WorkflowSettings;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const projects = yield* ProjectService.ProjectService;
  // Off, as it is at first, the apps have no page of secret providers.
  const secretsPage = Option.exists(
    yield* Effect.serviceOption(FeatureFlags.FeatureFlags),
    (flags) => flags.secretProviders,
  );
  const isMissing = (page: StudioPage | null) => page === "secrets" && !secretsPage;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  // One change or Undo at a time: of two devices' Undo at once, the second finds it undone.
  const inTurn = (yield* Semaphore.make(1)).withPermits(1);
  const changed = yield* PubSub.sliding<void>(1);

  // The fork's own table, kept outside upstream's numbered migrations so a sync never clashes.
  yield* sql`
    CREATE TABLE IF NOT EXISTS studio_changes (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      target_json TEXT NOT NULL,
      title TEXT NOT NULL,
      before_json TEXT NOT NULL,
      after_json TEXT NOT NULL,
      before_text TEXT NOT NULL,
      after_text TEXT NOT NULL,
      changed_at TEXT NOT NULL,
      undone_at TEXT,
      undone_by TEXT
    )
  `.pipe(Effect.orDie);
  const columns = sql`id, target_json AS "target", title, before_json AS "before",
    after_json AS "after", before_text AS "beforeText", after_text AS "afterText",
    changed_at AS "changedAt", undone_at AS "undoneAt", undone_by AS "undoneBy"`;

  const link = (
    page: StudioPage,
    title: string,
    project?: string,
    section?: SettingsPageLink["section"],
  ) =>
    // A project's title can hold any sign, one that would end the link too.
    `[${title.replace(/[\\[\]*_`<~]/g, "\\$&")}](${settingsPageHref({
      environmentId,
      page,
      ...(project === undefined ? {} : { project }),
      ...(section === undefined ? {} : { section }),
    })})`;
  const providers = registry.getProviders;
  const nameIn =
    (known: ReadonlyArray<ServerProvider>): ModelName =>
    (chosen) =>
      known
        .find((provider) => provider.instanceId === chosen.instanceId)
        ?.models.find((model) => model.slug === chosen.model)?.name ?? chosen.model;
  const appNow = settings.getSettings.pipe(
    Effect.mapError(() => fail("The app's settings couldn't be read just now.")),
  );

  const rows =
    sql`SELECT ${columns} FROM studio_changes ORDER BY seq DESC LIMIT ${CHANGES_SHOWN}`.pipe(
      Effect.flatMap(decodeRows),
      Effect.mapError(() => fail("The chat's changes couldn't be read just now.")),
    );
  const list = Effect.map(rows, (found): StudioChanges => ({ changes: found.map(toChange) }));

  const record = Effect.fn("StudioSettings.record")(function* (input: {
    readonly target: Target;
    readonly title: string;
    readonly before: Schema.Json;
    readonly after: Schema.Json;
    readonly beforeText: string;
    readonly afterText: string;
  }) {
    const id = `studio-change:${yield* Effect.sync(SecureRandom.uuidV4Unsafe)}`;
    const at = DateTime.formatIso(yield* DateTime.now);
    const made = yield* sql`
      INSERT INTO studio_changes
        (id, target_json, title, before_json, after_json, before_text, after_text, changed_at)
      VALUES (${id}, ${yield* encodeJson(input.target)}, ${input.title},
        ${yield* encodeJson(input.before)}, ${yield* encodeJson(input.after)},
        ${input.beforeText}, ${input.afterText}, ${at})
      RETURNING ${columns}
    `.pipe(Effect.flatMap(decodeRows));
    yield* PubSub.publish(changed, undefined);
    return toChange(made[0]!);
  }, Effect.orDie);

  const anyLoop = Effect.map(workflowSettings.list, ({ groups }) =>
    groups.find(({ declaration }) => declaration.name === LOOP_SETTINGS),
  );
  const loop = Effect.gen(function* () {
    return (
      (yield* anyLoop) ??
      (yield* fail(
        "This server has no workflow settings for projects: its workflows are off, or the loop's aren't there.",
      ))
    );
  });
  const entryIn = (group: WorkflowSettingsGroup, project: string) =>
    Object.hasOwn(group.values.entries, project)
      ? Effect.succeed(group.values.entries[project]!)
      : Effect.fail(
          fail(
            `There is no project "${project}". There are: ${Object.keys(group.values.entries).join(", ") || "none"}.`,
          ),
        );
  const projectTitles = projects.listShells().pipe(
    Effect.orElseSucceed(() => []),
    Effect.map((shells) => (id: string) => shells.find((shell) => shell.id === id)?.title),
  );
  /** What the app calls a project, which the settings name by their own key, and an id in a value. */
  const namesIn = (group: WorkflowSettingsGroup) =>
    Effect.map(projectTitles, (titleOf) => settingsNames(group, group.values.entries, titleOf));
  const fieldIn = Effect.fn("StudioSettings.fieldIn")(function* (
    group: WorkflowSettingsGroup,
    key: string,
  ) {
    const field = group.declaration.fields.find((one) => one.key === key);
    if (field !== undefined) return field;
    yield* notShared(group, key);
    return yield* fail(`A project has no setting "${key}". Read the project first.`);
  });
  /** Refuses a setting that all projects share, with its place. */
  const notShared = (group: WorkflowSettingsGroup | undefined, key: string) => {
    const shared = group?.declaration.shared.find((one) => one.key === key);
    return shared === undefined
      ? Effect.void
      : Effect.fail(
          refused(
            workflowWay(LOOP_SETTINGS, null),
            workflowTitle(shared),
            link("workflows", SETTINGS_PAGE_NAMES.workflows),
          ),
        );
  };

  /** What a field holds once it is set to `value`: left empty, it takes its default. */
  const given = (field: WorkflowSettingsField, value: Schema.Json): Schema.Json =>
    value ?? field.default ?? null;

  const refused = (way: StudioWay, title: string, where: string) =>
    fail(
      way === "yes"
        ? `${title}: ${ON_CARD}`
        : `${title} can't be changed from this chat. Tell the owner where it is: ${where}.`,
    );

  /** The value an app setting would get, checked, as the settings file keeps it. */
  const appValue = Effect.fn("StudioSettings.appValue")(function* (
    key: string,
    value: Schema.Json,
    known: ReadonlyArray<ServerProvider>,
  ): Effect.fn.Return<ServerSettingsPatch, StudioError> {
    switch (key) {
      case "defaultModelSelection": {
        if (value === null) return { defaultModelSelection: null };
        const model = yield* decodeModel(value).pipe(
          Effect.mapError(() =>
            fail('A model is { "instanceId", "model", "options": [{ "id", "value" }] }, or null.'),
          ),
        );
        const problem = modelProblem(known, model);
        return problem === undefined ? { defaultModelSelection: model } : yield* fail(problem);
      }
      case "defaultSidebarRowLayout": {
        const lines =
          typeof value === "object" && value !== null && !Array.isArray(value)
            ? Object.entries(value)
            : undefined;
        if (
          lines === undefined ||
          !lines.every(
            ([, items]) =>
              Array.isArray(items) && items.every((item: unknown) => typeof item === "string"),
          )
        ) {
          return yield* fail("A layout is an object of lines, each a list of items.");
        }
        const layout = Object.fromEntries(lines) as Record<string, ReadonlyArray<string>>;
        const problem = sidebarRowLayoutProblem(layout);
        return problem === null
          ? {
              defaultSidebarRowLayout: layout,
              // Each client takes a layout once per time it is set.
              defaultSidebarRowLayoutSetAt: DateTime.formatIso(yield* DateTime.now),
            }
          : yield* fail(problem);
      }
      case "hideTaggedThreads":
        return typeof value === "boolean"
          ? { hideTaggedThreads: value }
          : yield* fail("It is true or false.");
      case "hiddenThreadTags":
        return Array.isArray(value) &&
          value.every((tag: unknown) => typeof tag === "string" && tag.trim() !== "")
          ? { hiddenThreadTags: (value as ReadonlyArray<string>).map((tag) => tag.trim()) }
          : yield* fail("It is a list of tags.");
      default:
        // On the list with no way to set it: nothing is changed.
        return yield* fail("This setting can't be changed from this chat.");
    }
  });

  const writeApp = (patch: ServerSettingsPatch, guard: (current: ServerSettings) => boolean) =>
    settings
      .updateSettings(patch, guard)
      .pipe(
        Effect.mapError((error) =>
          fail(
            error.operation === "write-managed-setting" ||
              error.operation === "use-disallowed-provider"
              ? error.message
              : "The setting couldn't be saved. The server's log says why.",
          ),
        ),
      );

  const changeApp = Effect.fn("StudioSettings.changeApp")(function* (
    key: string,
    value: Schema.Json,
  ) {
    const setting = appSetting(key);
    if (setting === undefined) {
      yield* notShared(yield* anyLoop, key);
      return yield* fail(`There is no setting "${key}" on this server. Read the settings first.`);
    }
    if (setting.way !== "now") {
      return yield* refused(
        setting.way,
        setting.title,
        setting.page === null || isMissing(setting.page)
          ? "on no settings page, but in the server's settings file"
          : link(setting.page, setting.title),
      );
    }
    const known = yield* providers;
    const patch = yield* appValue(key, value, known);
    const after = patch[key as keyof ServerSettingsPatch] as Schema.Json;
    let before: Schema.Json = null;
    let wrote = false;
    yield* writeApp(patch, (current) => {
      before = current[key as keyof ServerSettings] as Schema.Json;
      wrote = !sameMeaning(key, before, after);
      return wrote;
    });
    if (!wrote) return null;
    return yield* record({
      target: { kind: "app", key },
      title: setting.title,
      before,
      after,
      beforeText: appWords(known, key, before),
      afterText: appWords(known, key, after),
    });
  });

  const changeProject = Effect.fn("StudioSettings.changeProject")(function* (
    project: string,
    key: string,
    value: Schema.Json,
  ) {
    const group = yield* loop;
    const entry = yield* entryIn(group, project);
    const field = yield* fieldIn(group, key);
    const way = workflowWay(LOOP_SETTINGS, field);
    const called = (yield* namesIn(group)).entry(project);
    if (way !== "now") {
      return yield* refused(
        way,
        workflowTitle(field),
        link("workflows", `${called}'s settings`, project),
      );
    }
    const known = yield* providers;
    const {
      changed: wrote,
      before,
      after,
    } = yield* workflowSettings
      .setField(
        {
          name: LOOP_SETTINGS,
          entry: project,
          field: key,
          value: given(field, value) ?? undefined,
        },
        STUDIO,
        nameIn(known),
      )
      .pipe(Effect.mapError((error) => fail(error.message)));
    if (!wrote) return null;
    return yield* record({
      target: {
        kind: "project",
        entry: project,
        project: entry.values["project"] ?? null,
        called,
        field: key,
      },
      title: workflowTitle(field),
      before: before ?? null,
      after: after ?? null,
      beforeText: fieldWords(known, field, before),
      afterText: fieldWords(known, field, after),
    });
  });

  const fieldSaid = (
    known: ReadonlyArray<ServerProvider>,
    names: SettingsNames,
    field: WorkflowSettingsField,
    value: unknown,
  ) =>
    field.kind === "long-text" && typeof value === "string"
      ? value || "None"
      : (names.value(field, value) ?? fieldWords(known, field, value));

  const undo = Effect.fn("StudioSettings.undo")(
    function* ({ id }: StudioUndoInput, by: WorkflowSettings.SavedBy) {
      if (by.sessionId === undefined) {
        return yield* fail("Only an app the owner signed in to can undo a change.");
      }
      const [row] = yield* sql`SELECT ${columns} FROM studio_changes WHERE id = ${id}`.pipe(
        Effect.flatMap(decodeRows),
        Effect.mapError(() => fail("The change couldn't be read just now.")),
      );
      if (row === undefined) return yield* fail("This change is no longer kept.");
      if (row.undoneAt !== null) return toChange(row);
      const again = fail(
        `${row.title} was changed again since, so nothing was undone. It stays as it is now.`,
      );
      // The setting was taken off the list since.
      const notHere = fail(
        `${row.title} can no longer be changed from this chat, so nothing was undone.`,
      );
      const { target } = row;
      if (target.kind === "project") {
        const group = yield* loop;
        const field = group.declaration.fields.find(({ key }) => key === target.field);
        if (field === undefined || !Object.hasOwn(group.values.entries, target.entry)) {
          const gone = field === undefined ? row.title : target.called;
          return yield* fail(`${gone} is no longer in the workflow settings: nothing was undone.`);
        }
        if (!same(group.values.entries[target.entry]?.values["project"] ?? null, target.project)) {
          return yield* fail(
            `The settings of ${target.called} are another project's now: nothing was undone.`,
          );
        }
        if (workflowWay(LOOP_SETTINGS, field) !== "now") return yield* notHere;
        const known = yield* providers;
        const { changed: wrote } = yield* workflowSettings
          .setField(
            {
              name: LOOP_SETTINGS,
              entry: target.entry,
              field: target.field,
              value: row.before ?? undefined,
              was: { value: row.after ?? undefined },
            },
            { label: by.label, sessionId: by.sessionId },
            nameIn(known),
          )
          .pipe(Effect.mapError((error) => fail(error.message)));
        if (!wrote) return yield* again;
      } else {
        if (appSetting(target.key)?.way !== "now") return yield* notHere;
        let wrote = false;
        const at = DateTime.formatIso(yield* DateTime.now);
        yield* writeApp(
          {
            [target.key]: row.before,
            ...(target.key === "defaultSidebarRowLayout"
              ? { defaultSidebarRowLayoutSetAt: at }
              : {}),
          },
          (current) => {
            wrote = sameMeaning(target.key, current[target.key as keyof ServerSettings], row.after);
            return wrote;
          },
        );
        if (!wrote) return yield* again;
      }
      const at = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
      UPDATE studio_changes SET undone_at = ${at}, undone_by = ${by.label} WHERE id = ${id}
    `.pipe(Effect.orDie);
      yield* PubSub.publish(changed, undefined);
      return toChange({ ...row, undoneAt: at, undoneBy: by.label });
    },
    Effect.uninterruptible,
    inTurn,
  );

  return StudioSettings.of({
    app: Effect.gen(function* () {
      const stored = redactServerSettingsForClient(yield* appNow, { secretReferences: true });
      // As their pages read them: each can be kept in an older form, or follow from another.
      const activity = resolveServerBackgroundActivitySettings(stored);
      const current = {
        ...stored,
        worktreeCleanup: resolveWorktreeCleanup(stored, null),
        backgroundActivity: normalizeServerBackgroundActivitySettings(stored),
        automaticGitFetchInterval: activity.automaticGitFetchInterval,
        providerHealthRefreshInterval: activity.providerHealthRefreshInterval,
      };
      const known = yield* providers;
      const titleOf = yield* projectTitles;
      const { groups } = yield* workflowSettings.list;
      const pages = new Map<StudioPage | null, Array<Schema.Json>>();
      for (const [key, setting] of Object.entries(APP_SETTINGS)) {
        if (setting === null || isMissing(setting.page)) continue;
        const value = current[key as keyof ServerSettings];
        const held = pages.get(setting.page) ?? [];
        pages.set(setting.page, held);
        held.push({
          title: setting.title,
          ...(setting.hidden
            ? { value: "Not shown to this chat" }
            : {
                value: BY_PROJECT.has(key)
                  ? byProjectWords(value as object, titleOf)
                  : appWords(known, key, value),
              }),
          ...(setting.way === "now"
            ? { setting: key, changes: "at once", now: value as Schema.Json }
            : {}),
        });
      }
      return {
        pages: [...pages].flatMap(([page, held]) =>
          page === null ? [] : [{ link: link(page, SETTINGS_PAGE_NAMES[page]), settings: held }],
        ),
        onNoPage: pages.get(null) ?? [],
        onEachDevice: DEVICE_SETTINGS.map(({ title, page, section }) => ({
          title,
          link: link(
            page,
            section === undefined ? SETTINGS_PAGE_NAMES[page] : "Notifications",
            undefined,
            section,
          ),
        })),
        otherPages: OTHER_PAGES.map(({ title, page }) => ({
          title,
          link: link(page, SETTINGS_PAGE_NAMES[page]),
        })),
        projects: (yield* Effect.forEach(
          groups.filter(({ declaration }) => declaration.name === LOOP_SETTINGS),
          (group) =>
            Effect.map(namesIn(group), (names) =>
              Object.entries(group.values.entries).map(([name, entry]) => ({
                name,
                called: names.entry(name),
                on: entry.on,
              })),
            ),
        )).flat(),
        standardLayout: DEFAULT_STORED_SIDEBAR_ROW_LAYOUT,
        layoutGuide: `${SIDEBAR_ROW_LAYOUT_FORM}\n\`{}\` is the standard layout.`,
      };
    }),
    project: Effect.fn("StudioSettings.project")(function* (project, setting) {
      const group = yield* loop;
      const entry = yield* entryIn(group, project);
      const isAsked = ({ key }: WorkflowSettingsField) => setting === undefined || key === setting;
      const all = [...group.declaration.fields, ...group.declaration.shared];
      if (setting !== undefined && !all.some(isAsked)) {
        return yield* fail(`A project has no setting "${setting}". Read the project first.`);
      }
      const names = yield* namesIn(group);
      const called = names.entry(project);
      const known = yield* providers;
      const said = (
        fields: ReadonlyArray<WorkflowSettingsField>,
        values: WorkflowSettingsEntry["values"],
      ) =>
        fields.filter(isAsked).map((field): Schema.Json => {
          const way = workflowWay(
            LOOP_SETTINGS,
            fields === group.declaration.shared ? null : field,
          );
          const value = values[field.key];
          const text = fieldSaid(known, names, field, value);
          const isCut =
            setting === undefined && field.kind === "long-text" && text.length > TEXT_SHOWN;
          return {
            title: workflowTitle(field),
            value: isCut ? text.slice(0, TEXT_SHOWN) : text,
            // Else a brief would seem to end here.
            ...(isCut
              ? {
                  cutShort: `These are the first ${TEXT_SHOWN} of ${text.length} characters. Read project with \`setting\` "${field.key}" for the whole text.`,
                }
              : {}),
            ...(field.help === undefined ? {} : { help: field.help }),
            ...(field.when === undefined
              ? {}
              : {
                  onlyWith: field.when.map(
                    (key) => fields.find((one) => one.key === key)?.title ?? key,
                  ),
                }),
            ...(way === "link"
              ? {}
              : {
                  setting: field.key,
                  changes: way === "now" ? "at once" : "on the owner's Yes",
                  kind: field.kind,
                  now: value ?? null,
                  ...(field.options === undefined ? {} : { options: field.options }),
                  ...(field.models === undefined ? {} : { models: field.models }),
                  ...(field.min === undefined ? {} : { min: field.min }),
                  ...(field.max === undefined ? {} : { max: field.max }),
                  ...(field.optional ? { mayBeEmpty: true } : {}),
                }),
          };
        });
      const outside = group.outside;
      const read = {
        project,
        called,
        on: entry.on,
        link: link("workflows", `${called}'s settings`, project),
        settings: said(group.declaration.fields, entry.values),
        forEveryProject: said(group.declaration.shared, group.values.shared),
      };
      if (setting !== undefined) return read;
      return {
        ...read,
        setOnTheServer: [
          ...(outside?.shared ?? []),
          ...(outside !== undefined && Object.hasOwn(outside.entries, project)
            ? outside.entries[project]!.items
            : []),
        ].map(({ label, value }) => ({ title: label, value })),
        // Without it, a limit that couldn't be read would look like none.
        ...(outside?.problem ? { setOnTheServerProblem: outside.problem } : {}),
        runsUnderWay: group.runsUnderWay,
      };
    }),
    history: Effect.fn("StudioSettings.history")(function* (project) {
      const group = yield* anyLoop;
      if (project !== undefined) yield* entryIn(yield* loop, project);
      const known = yield* providers;
      const { declaration } = group ?? {};
      const names = group === undefined ? undefined : yield* namesIn(group);
      const made = (yield* rows).filter(
        ({ target }) =>
          project === undefined || (target.kind === "project" && target.entry === project),
      );
      return {
        now: DateTime.formatIso(yield* DateTime.now),
        projects: (group?.history ?? []).flatMap((version): ReadonlyArray<Schema.Json> => {
          const changes = version.changes.filter(
            ({ entry }) => project === undefined || entry === project,
          );
          if (changes.length === 0) return [];
          return [
            {
              at: version.savedAt,
              by: version.savedBy,
              ...(version.note === null ? {} : { note: version.note }),
              changes: changes.map(({ entry, field: key, before, after }) => {
                const field = (entry === null ? declaration?.shared : declaration?.fields)?.find(
                  (one) => one.key === key,
                );
                const words = (value: unknown) =>
                  key === null
                    ? value === undefined
                      ? "Not there"
                      : value === true
                        ? "On"
                        : "Off"
                    : field === undefined
                      ? "Not shown"
                      : field.kind === "long-text"
                        ? "Edited"
                        : (names?.value(field, value) ?? fieldWords(known, field, value));
                return {
                  ...(entry === null ? {} : { project: entry }),
                  title:
                    key === null ? "On or off" : field === undefined ? key : workflowTitle(field),
                  before: words(before),
                  after: words(after),
                };
              }),
            },
          ];
        }),
        byStudio: made
          .map(toChange)
          .map(({ title, project: of, before, after, changedAt, undone }) => ({
            at: changedAt,
            title,
            ...(of === undefined ? {} : { project: of }),
            before,
            after,
            undone: undone !== null,
          })),
        note: "The server keeps a history of the projects' settings. Of the app's own settings it knows only what the Studio chat changed.",
      };
    }),
    models: Effect.map(providers, (known) =>
      known
        .filter((provider) => provider.enabled && isProviderAvailable(provider))
        .map((provider) => ({
          instanceId: provider.instanceId,
          ...(provider.displayName === undefined ? {} : { name: provider.displayName }),
          models: provider.models.map((model) => ({
            model: model.slug,
            name: model.name,
            options: (model.capabilities?.optionDescriptors ?? []).map((option) => ({
              id: option.id,
              name: option.label,
              values:
                option.type === "select"
                  ? option.options.map(({ id, label }) => ({ value: id, name: label }))
                  : [true, false],
            })),
          })),
        })),
    ),
    change: Effect.fn("StudioSettings.change")(
      function* ({ setting, project, value }) {
        return yield* project === undefined
          ? changeApp(setting, value)
          : changeProject(project, setting, value);
      },
      // A change that was made is recorded, whoever stopped waiting for it.
      Effect.uninterruptible,
      inTurn,
    ),
    asked: Effect.fn("StudioSettings.asked")(function* ({ project, changes }) {
      const group = yield* loop;
      const entry = yield* entryIn(group, project);
      const called = (yield* namesIn(group)).entry(project);
      const known = yield* providers;
      if (new Set(changes.map(({ setting }) => setting)).size < changes.length) {
        return yield* fail("Name each setting once.");
      }
      const asked = yield* Effect.forEach(changes, ({ setting, value }) =>
        Effect.gen(function* () {
          const field = yield* fieldIn(group, setting);
          const way = workflowWay(LOOP_SETTINGS, field);
          if (way === "now") {
            return yield* fail(
              `${workflowTitle(field)} needs no card: change it at once with \`change\`.`,
            );
          }
          if (way === "link") {
            return yield* refused(
              way,
              workflowTitle(field),
              link("workflows", `${called}'s settings`, project),
            );
          }
          const before = entry.values[setting] ?? null;
          const after =
            field.kind === "model-slots"
              ? yield* Effect.sync(
                  () => withOwnNames(before, given(field, value), newName) as Schema.Json,
                )
              : given(field, value);
          // A time left empty is the one its page names, so a card would show no change to that.
          const full = (one: Schema.Json) =>
            field.kind === "span" ? (one ?? field.empty ?? null) : one;
          if (sameMeaning(setting, full(before), full(after)))
            return yield* fail(`${workflowTitle(field)} already is so.`);
          return {
            field: setting,
            before,
            after,
          } satisfies AskedField;
        }),
      );
      const problem = yield* workflowSettings.problemWith(
        LOOP_SETTINGS,
        project,
        Object.fromEntries(asked.map(({ field, after }) => [field, after])),
        nameIn(known),
      );
      return problem === undefined ? asked : yield* fail(problem);
    }),
    undo,
    changes: Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading so a change between the two is not lost.
        const subscription = yield* PubSub.subscribe(changed);
        return Stream.concat(
          Stream.fromEffect(list),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list)),
        );
      }),
    ),
  });
});

export const layer = Layer.effect(StudioSettings, make);
