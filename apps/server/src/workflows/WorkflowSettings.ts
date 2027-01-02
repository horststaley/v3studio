// Where workflow settings are kept and changed: every version in a table of the server's own, the
// declarations the loaded files made, and the service a client saves through. A save is checked
// whole before it is kept, so a failed one leaves the last good version in force.
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { IssueScopeRef } from "@t3tools/contracts/issue";
import type { VcsRemote } from "@t3tools/contracts/vcs";
import {
  WorkflowSettingsChoices,
  type WorkflowSettingsEntry,
  WorkflowSettingsError,
  type WorkflowSettingsFolderChoicesInput,
  type WorkflowSettingsGroup,
  type WorkflowSettingsList,
  WorkflowSettingsOutside,
  type WorkflowSettingsProblem,
  type WorkflowSettingsProjectChoicesInput,
  type WorkflowSettingsSaveInput,
  type WorkflowSettingsSaveResult,
  type WorkflowSettingsUndoInput,
  type WorkflowSettingsValues,
  WorkflowSettingsValues as WorkflowSettingsValuesSchema,
  type WorkflowSettingsVersion,
} from "@t3tools/contracts/workflowSettings";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";
import { definition as gitHub } from "@t3tools/source-control-github/shared/definition";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import type { IssueService } from "../issue/IssueService.ts";
import { workflowWay } from "../studio/settingsList.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { prefixUpperBound } from "./WorkflowStore.ts";
import {
  changes,
  compared,
  type Declared,
  entriesFromFiles,
  entryOf,
  filled,
  type ModelName,
  noReads,
  type OutsideReads,
  problems,
  problemText,
  same,
  type SaveSettings,
  type SettingsSource,
  type Stored,
  undone,
  waitingIn,
} from "./settings.ts";

const decodeStored = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeOutside = Schema.decodeUnknownEffect(WorkflowSettingsOutside);
// The page waits this long for what is set outside the app before showing why it couldn't.
const OUTSIDE_WAIT = "10 seconds";
const decodeChoices = Schema.decodeUnknownEffect(WorkflowSettingsChoices);
/** Listing hundreds of an outside service's projects takes a call for each hundred. */
const CHOICES_WAIT = "1 minute";
const outsideFailure = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** A version as the table keeps it. */
export interface SettingsRow extends Stored {
  readonly savedAt: string;
  readonly savedBy: string;
  readonly note: string | null;
}

/** Who saves: the device as its sign-in names it, and its session when it is a signed-in app. */
export interface SavedBy {
  readonly label: string;
  readonly sessionId?: string | undefined;
  /** The Studio chat, which signs in to nothing: only what `workflowWay` lets it change at once. */
  readonly studio?: true;
}

/** One field of one entry, and what it becomes; undefined leaves it unset. */
export interface FieldChange {
  /** The settings' name, as in `T3.settings`. */
  readonly name: string;
  readonly entry: string;
  readonly field: string;
  readonly value: Schema.Json | undefined;
  /** Change it only while it still holds this. */
  readonly was?: { readonly value: Schema.Json | undefined };
}

export interface SettingsStore {
  /** The newest version of each settings' values. */
  readonly latest: Effect.Effect<ReadonlyMap<string, Stored>>;
  /** Up to `limit` versions, newest first. */
  readonly versions: (name: string, limit: number) => Effect.Effect<ReadonlyArray<SettingsRow>>;
  readonly version: (name: string, version: number) => Effect.Effect<SettingsRow | undefined>;
  /** Keeps `values` as the version after `expected`; "stale" when another came first. */
  readonly insert: (
    name: string,
    expected: number,
    values: WorkflowSettingsValues,
    by: SavedBy,
    note: string | null,
  ) => Effect.Effect<number | "stale">;
}

const ValuesJson = Schema.fromJsonString(WorkflowSettingsValuesSchema);
const decodeValues = Schema.decodeUnknownSync(ValuesJson);
const encodeValues = Schema.encodeEffect(ValuesJson);

interface Row {
  readonly version: number;
  readonly values_json: string;
  readonly saved_at: string;
  readonly saved_by: string;
  readonly note: string | null;
}
const rowOf = (row: Row): SettingsRow => ({
  version: row.version,
  values: decodeValues(row.values_json),
  savedAt: row.saved_at,
  savedBy: row.saved_by,
  note: row.note,
});

/** The store in the server's database. */
export const makeStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The fork's own table, kept outside upstream's numbered migrations so a sync never clashes.
  yield* sql`
    CREATE TABLE IF NOT EXISTS workflow_settings_versions (
      name TEXT NOT NULL,
      version INTEGER NOT NULL,
      values_json TEXT NOT NULL,
      saved_at TEXT NOT NULL,
      saved_by TEXT NOT NULL,
      saved_by_session TEXT,
      note TEXT,
      PRIMARY KEY (name, version)
    )
  `.pipe(Effect.orDie);
  return {
    latest: sql<{ readonly name: string; readonly version: number; readonly values_json: string }>`
      SELECT name, version, values_json FROM workflow_settings_versions AS outer_row
      WHERE version = (
        SELECT MAX(version) FROM workflow_settings_versions WHERE name = outer_row.name
      )
    `.pipe(
      Effect.map(
        (rows) =>
          new Map(
            rows.map((row) => [
              row.name,
              { version: row.version, values: decodeValues(row.values_json) },
            ]),
          ),
      ),
      Effect.orDie,
    ),
    versions: (name, limit) =>
      sql<Row>`
        SELECT version, values_json, saved_at, saved_by, note FROM workflow_settings_versions
        WHERE name = ${name} ORDER BY version DESC LIMIT ${limit}
      `.pipe(
        Effect.map((rows) => rows.map(rowOf)),
        Effect.orDie,
      ),
    version: (name, version) =>
      sql<Row>`
        SELECT version, values_json, saved_at, saved_by, note FROM workflow_settings_versions
        WHERE name = ${name} AND version = ${version}
      `.pipe(
        Effect.map((rows) => (rows[0] === undefined ? undefined : rowOf(rows[0]))),
        Effect.orDie,
      ),
    insert: Effect.fn("WorkflowSettings.insert")(
      function* (name, expected, values, by, note) {
        const [top] = yield* sql<{ readonly version: number | null }>`
          SELECT MAX(version) AS version FROM workflow_settings_versions WHERE name = ${name}
        `;
        if ((top?.version ?? 0) !== expected) return "stale" as const;
        const at = DateTime.formatIso(yield* DateTime.now);
        const json = yield* encodeValues(values);
        yield* sql`
          INSERT INTO workflow_settings_versions
            (name, version, values_json, saved_at, saved_by, saved_by_session, note)
          VALUES (${name}, ${expected + 1}, ${json}, ${at}, ${by.label},
            ${by.sessionId ?? null}, ${note})
        `;
        return expected + 1;
      },
      sql.withTransaction,
      Effect.orDie,
    ),
  } satisfies SettingsStore;
});

const COMPLETED_PAGE = 500;
/** The server's records as a declaration's `outside` reads them, with `shell` giving threads. */
export const makeReads = Effect.fn("WorkflowSettings.makeReads")(function* (
  shell: ThreadManagement.ThreadManagementService["Service"]["getThreadShell"],
) {
  const sql = yield* SqlClient.SqlClient;
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  return {
    completed: (workflow, keyPrefix, such) =>
      run(
        Effect.gen(function* () {
          // By key, a page at a time, so each page starts where the last one ended.
          for (let after: string | undefined; ;) {
            // A range, not LIKE, which would read `%` and `_` in a key as patterns.
            const rows = yield* sql<{
              readonly idempotency_key: string;
              readonly input_json: string | null;
              readonly result_json: string | null;
            }>`
              SELECT idempotency_key, input_json, result_json FROM workflow_runs
              WHERE workflow = ${workflow}
                AND ${after === undefined ? sql`idempotency_key >= ${keyPrefix}` : sql`idempotency_key > ${after}`}
                AND idempotency_key < ${prefixUpperBound(keyPrefix) ?? "\u{10ffff}"}
                AND status = 'completed'
              ORDER BY idempotency_key
              LIMIT ${COMPLETED_PAGE}
            `;
            const found = rows.some((row) =>
              such({
                input: row.input_json === null ? undefined : decodeStored(row.input_json),
                result: row.result_json === null ? undefined : decodeStored(row.result_json),
              }),
            );
            if (found || rows.length < COMPLETED_PAGE) return found;
            after = rows.at(-1)?.idempotency_key;
          }
        }),
      ),
    stored: (key) =>
      run(
        Effect.map(
          sql<{ readonly value_json: string }>`
            SELECT value_json FROM workflow_store WHERE key = ${key}
          `,
          ([row]) => (row === undefined ? undefined : decodeStored(row.value_json)),
        ),
      ),
    thread: (threadId) =>
      run(
        Effect.map(shell(ThreadId.make(threadId)), (found) =>
          found === null || found.deletedAt !== null
            ? undefined
            : {
                title: found.title,
                usedAt: DateTime.formatIso(
                  found.latestRunRequestedAt ?? found.latestUserMessageAt ?? found.createdAt,
                ),
              },
        ),
      ),
  } satisfies OutsideReads;
});

/** The settings clients read and change, over the declarations the loaded files made. */
export class WorkflowSettings extends Context.Service<
  WorkflowSettings,
  {
    readonly list: Effect.Effect<WorkflowSettingsList>;
    /** `nameOf` gives a refusal the names that the app shows for models. */
    readonly save: (
      input: WorkflowSettingsSaveInput,
      by: SavedBy,
      nameOf?: ModelName,
    ) => Effect.Effect<WorkflowSettingsSaveResult, WorkflowSettingsError>;
    readonly undo: (
      input: WorkflowSettingsUndoInput,
      by: SavedBy,
      nameOf?: ModelName,
    ) => Effect.Effect<WorkflowSettingsSaveResult, WorkflowSettingsError>;
    /**
     * Sets one field and leaves the rest as it is now, for the Studio chat and the Undo of what it
     * changed. Nothing is saved when the field already holds the value, or no longer holds `was`.
     */
    readonly setField: (
      change: FieldChange,
      by: SavedBy,
      nameOf?: ModelName,
    ) => Effect.Effect<
      {
        readonly changed: boolean;
        readonly before: Schema.Json | undefined;
        readonly after: Schema.Json | undefined;
      },
      WorkflowSettingsError
    >;
    /** What is wrong with these fields of an entry, said for the owner; undefined for nothing. */
    readonly problemWith: (
      name: string,
      entry: string,
      fields: WorkflowSettingsEntry["values"],
      nameOf?: ModelName,
    ) => Effect.Effect<string | undefined>;
    /** What the workflow lists for a field with `folders`. */
    readonly folderChoices: (
      input: WorkflowSettingsFolderChoicesInput,
    ) => Effect.Effect<WorkflowSettingsChoices>;
  }
>()("t3/workflows/WorkflowSettings") {}

const HISTORY_SHOWN = 50;

const TOOK_OVER = "Took over ";
/**
 * Whether a version is what `adopt` made of the one before it. That was the files' doing, not a
 * change to undo, and the files may no longer say what they gave then.
 */
const tookOver = (row: SettingsRow) => row.note?.startsWith(TOOK_OVER) === true;

/**
 * A version that came from the workflow's files, as the history says it: the files' name there is
 * the one the declaration gives them now, also in a version kept when it gave them another.
 */
const fromFiles = (row: SettingsRow, from: string | undefined) => {
  const end = ` from ${row.savedBy}`;
  const did = row.note?.endsWith(end) ? row.note.slice(0, -end.length) : "";
  if (from === undefined || !/^(Imported$|Taken over$|Took over |Brought in )/.test(did)) {
    return { savedBy: row.savedBy, note: row.note };
  }
  return { savedBy: from, note: `${did === "Imported" ? "Taken over" : did} from ${from}` };
};

const refusal = (message: string, found: ReadonlyArray<WorkflowSettingsProblem> = []) =>
  new WorkflowSettingsError({ message, problems: found });

/**
 * The declarations of the files that loaded and the values saved now, which each load reads as
 * its `SettingsSource`. One per runtime: its files' code reads values through it while it runs.
 */
export const makeRegistry = Effect.fn("WorkflowSettings.makeRegistry")(function* (
  store: SettingsStore,
) {
  const live = new Map(yield* store.latest);
  const declared = new Map<string, { readonly file: string; readonly declared: Declared }>();
  /**
   * One save at a time, from the version it reads to the one it keeps: of two cards answered at
   * once, the second would otherwise be stale, and the owner's answer not saved.
   */
  const inTurn = (yield* Semaphore.make(1)).withPermits(1);
  /** Set with the service, which every save goes through. */
  let saving: SaveSettings | undefined;
  const source: SettingsSource = {
    get: (name) => live.get(name),
    save: (...input) =>
      Effect.suspend(
        () => saving?.(...input) ?? Effect.fail(refusal("The settings aren't ready to be saved.")),
      ),
  };

  /**
   * Why `file` cannot declare these, when another file declares one of them already. What files
   * in `reloading` declared is left out: they load again now, so it may be about to go.
   */
  const clash = (
    file: string,
    made: ReadonlyArray<Declared>,
    reloading: ReadonlySet<string> = new Set(),
  ): string | undefined => {
    for (const one of made) {
      const name = one.declaration.name;
      if (made.filter((other) => other.declaration.name === name).length > 1) {
        return `It declares settings("${name}") twice.`;
      }
      const other = declared.get(name);
      if (other !== undefined && other.file !== file && !reloading.has(other.file)) {
        return `settings("${name}") are declared in ${other.file} already.`;
      }
    }
    return undefined;
  };

  /**
   * Takes `file`'s declarations, and imports what a seed holds where nothing is saved yet. Once
   * values are saved, what `adopt` makes of them and an entry the files bring in get a version of
   * their own, so a later save changes them from the values they came in with.
   */
  const accept = Effect.fn("WorkflowSettings.accept")(function* (
    file: string,
    made: ReadonlyArray<Declared>,
  ) {
    for (const [name, at] of declared) {
      if (at.file === file) declared.delete(name);
    }
    for (const one of made) {
      const name = one.declaration.name;
      declared.set(name, { file, declared: one });
      if (one.seed === undefined) continue;
      const saved = live.get(name);
      if (saved !== undefined) {
        const brought = Object.entries(entriesFromFiles(one) ?? {})
          .filter(([entry]) => entryOf(saved.values, entry) === undefined)
          .toSorted(([a], [b]) => a.localeCompare(b));
        const adopted = one.adopted(saved.values);
        const taken = [
          ...new Set(
            changes(one.declaration, saved.values, adopted).map(
              (change) =>
                [...one.declaration.shared, ...one.declaration.fields]
                  .find((field) => field.key === change.field)
                  ?.title.toLowerCase() ?? "settings",
            ),
          ),
        ];
        if (brought.length === 0 && taken.length === 0) continue;
        const values = {
          ...adopted,
          entries: { ...adopted.entries, ...Object.fromEntries(brought) },
        };
        const version = yield* store.insert(
          name,
          saved.version,
          values,
          { label: one.seed.from },
          [
            ...(taken.length === 0 ? [] : [`${TOOK_OVER}${taken.join(", ")}`]),
            ...(brought.length === 0
              ? []
              : [`Brought in ${brought.map(([entry]) => entry).join(", ")}`]),
          ].join(" and ") + ` from ${one.seed.from}`,
        );
        if (version !== "stale") live.set(name, { version, values });
        continue;
      }
      const version = yield* store.insert(
        name,
        0,
        one.seed.values,
        { label: one.seed.from },
        `Taken over from ${one.seed.from}`,
      );
      if (version !== "stale") live.set(name, { version, values: one.seed.values });
    }
  }, inTurn);

  const forget = (file: string) => {
    for (const [name, at] of declared) {
      if (at.file === file) declared.delete(name);
    }
  };

  const fileOf = (name: string) => declared.get(name)?.file;

  /**
   * The service, given how many unfinished runs a file's workflows have and how to load a file
   * again once its settings change, so the triggers it makes from them follow.
   */
  const service = (deps: {
    readonly runsUnderWay: (file: string) => Effect.Effect<number>;
    readonly changed: (file: string) => Effect.Effect<void>;
    /** Why `file` would not load with `values` as `name`'s settings; undefined when it would. */
    readonly verify: (
      file: string,
      name: string,
      values: WorkflowSettingsValues,
    ) => Effect.Effect<string | undefined>;
    /** What a declaration's `outside` can read of the server's records. */
    readonly reads?: OutsideReads;
  }) => {
    /** What a version changed from the one before it, leaving out what the files changed. */
    const changedBy = (
      one: Declared,
      before: WorkflowSettingsValues,
      after: WorkflowSettingsValues,
    ) => {
      const read = compared(one, before, after, []);
      return changes(one.declaration, read.before, read.after);
    };

    /** What the workflow says is set outside the app, or why it couldn't say. */
    const outsideOf = (one: Declared, values: WorkflowSettingsValues) => {
      const read = one.outside;
      if (read === undefined) return Effect.undefined;
      return Effect.tryPromise({
        try: async () => read(values, deps.reads ?? noReads),
        catch: outsideFailure,
      }).pipe(
        Effect.flatMap((given) => decodeOutside(given)),
        Effect.timeout(OUTSIDE_WAIT),
        Effect.catch((error) =>
          Effect.as(
            // The page says only what is missing: the reason can hold a path, or code.
            Effect.logWarning("What is set on the server couldn't be read for the settings page", {
              settings: one.declaration.name,
              reason: outsideFailure(error),
            }),
            {
              title: "Set on the server",
              change: "",
              problem:
                "What is set on the server, such as a spending limit, couldn't be read just now. The server's log says why.",
              shared: [],
              entries: {},
            } satisfies WorkflowSettingsOutside,
          ),
        ),
      );
    };

    const folderChoices = Effect.fn("WorkflowSettings.folderChoices")(function* ({
      settings: name,
      ...asked
    }: WorkflowSettingsFolderChoicesInput): Effect.fn.Return<WorkflowSettingsChoices> {
      const none = (problem: string) => ({ choices: [], problem });
      const one = declared.get(name)?.declared;
      const field = one?.declaration.fields.find(({ key }) => key === asked.field);
      const read = one?.choices;
      if (one === undefined || field?.folders === undefined || read === undefined) {
        return none("These settings no longer have this field. Open them again.");
      }
      const { shared, entries } = one.handle.now();
      return yield* Effect.tryPromise({
        try: async () => read(asked, { shared, entries }),
        catch: outsideFailure,
      }).pipe(
        Effect.flatMap((given) => decodeChoices(given)),
        Effect.timeout(CHOICES_WAIT),
        Effect.catch((error) =>
          Effect.as(
            Effect.logWarning("What a folder's picker offers couldn't be read", {
              settings: name,
              field: asked.field,
              reason: outsideFailure(error),
            }),
            none("The list couldn't be read just now. The server's log says why."),
          ),
        ),
      );
    });

    const group = Effect.fn("WorkflowSettings.group")(function* (
      file: string,
      one: Declared,
    ): Effect.fn.Return<WorkflowSettingsGroup> {
      const name = one.declaration.name;
      const rows = yield* store.versions(name, HISTORY_SHOWN + 1);
      const history: Array<WorkflowSettingsVersion> = rows
        .slice(0, HISTORY_SHOWN)
        .map((row, at) => {
          const before = rows[at + 1];
          return {
            version: row.version,
            savedAt: row.savedAt,
            ...fromFiles(row, one.filesName),
            changes:
              before === undefined || tookOver(row)
                ? []
                : changedBy(one, before.values, row.values),
          };
        });
      const now = one.handle.now();
      const values = { shared: now.shared, entries: now.entries };
      const waiting = waitingIn(one, values);
      const outside = yield* outsideOf(one, values);
      return {
        declaration: one.declaration,
        version: now.version,
        values,
        history,
        runsUnderWay: yield* deps.runsUnderWay(file),
        ...(outside === undefined ? {} : { outside }),
        ...(entriesFromFiles(one) === undefined || one.seed === undefined
          ? {}
          : { waiting: { from: one.seed.from, entries: [...waiting].toSorted() } }),
      };
    });

    const keep = Effect.fn("WorkflowSettings.keep")(function* (
      name: string,
      baseVersion: number,
      given: WorkflowSettingsValues,
      by: SavedBy,
      note: string | null,
      nameOf?: ModelName,
    ) {
      if (by.sessionId === undefined && by.studio !== true) {
        return yield* refusal(
          "Only a signed-in app can change workflow settings: not an MCP client, a thread, a workflow run or a token issued from the command line.",
        );
      }
      const at = declared.get(name);
      if (at === undefined)
        return yield* refusal(`No loaded workflow declares settings("${name}").`);
      const { declaration, seed, handle } = at.declared;
      const now = handle.now();
      if (now.version !== baseVersion) {
        return yield* refusal(
          "These settings were changed on another device since you opened them. Look at them again, then save.",
        );
      }
      const values = filled(declaration, given);
      if (by.sessionId === undefined) {
        // Whatever its agent asked, and whatever else this save would change beside it.
        const more = changes(
          declaration,
          { shared: now.shared, entries: now.entries },
          values,
        ).some(
          ({ entry, field }) =>
            entry === null ||
            workflowWay(name, declaration.fields.find(({ key }) => key === field) ?? null) !==
              "now",
        );
        if (more) return yield* refusal("The Studio chat can't change this by itself.");
      }
      // Until the app can ask for the owner's confirmation, a confirm field stays as
      // the files give it, or where they give nothing, as it is now (which `now` reads with the
      // files' values over the saved ones). An entry added or removed counts too: it sets or drops
      // what its confirm fields hold.
      const current = { shared: now.shared, entries: now.entries };
      const fromFiles = (entry: string) =>
        (seed === undefined ? undefined : entryOf(seed.values, entry)) ?? entryOf(current, entry);
      const unconfirmed = [
        ...declaration.shared
          .filter(
            (field) => field.confirm && !same(values.shared[field.key], current.shared[field.key]),
          )
          .map((field) => ({ entry: null, field: field.key })),
        ...[...new Set([...Object.keys(values.entries), ...Object.keys(current.entries)])]
          .toSorted()
          .flatMap((entry) =>
            declaration.fields
              .filter(
                (field) =>
                  field.confirm &&
                  !same(
                    entryOf(values, entry)?.values[field.key],
                    fromFiles(entry)?.values[field.key],
                  ),
              )
              .map((field) => ({ entry, field: field.key })),
          ),
      ].map((place) => ({
        ...place,
        message:
          "A change here loosens a check, so it needs your confirmation, which the app can't ask for yet. For now, change it in the workflow's files on the server.",
      }));
      // Where entries have confirm fields, the files list their entries (`now` reads them so):
      // one they list, taken out here, would come back. One added here waits, off, until they
      // list it and give its confirm fields.
      const fromSeed = entriesFromFiles(at.declared);
      const waiting = waitingIn(at.declared, values);
      const unlisted =
        fromSeed === undefined
          ? []
          : [
              ...Object.keys(fromSeed)
                .filter((entry) => entryOf(values, entry) === undefined)
                .map((entry) => ({
                  entry,
                  field: null,
                  message: `The workflow's files on the server list ${entry}: take it out there first.`,
                })),
              ...[...waiting]
                .filter((entry) => entryOf(values, entry)?.on === true)
                .map((entry) => ({
                  entry,
                  field: null,
                  message: `${entry} stays off until the workflow's files on the server list it.`,
                })),
            ].toSorted((a, b) => a.entry.localeCompare(b.entry));
      const found = [
        ...unlisted,
        ...unconfirmed,
        ...problems(at.declared, values, waiting, { nameOf, from: current }),
      ];
      if (found.length > 0) {
        // With one entry there is no other to tell it from.
        const several = Object.keys(values.entries).length > 1;
        return yield* refusal(
          found.map((problem) => (several ? problemText(problem) : problem.message)).join("; "),
          found,
        );
      }
      if (same(values, current)) return { version: now.version };
      // An entry the files took out while it was on is hidden, not gone: its saved values go on
      // into the new version, so they come back with it. One shown here and left out is taken out.
      const hidden =
        fromSeed === undefined
          ? {}
          : Object.fromEntries(
              Object.entries(live.get(name)?.values.entries ?? {}).filter(
                ([entry]) =>
                  entryOf(values, entry) === undefined && entryOf(current, entry) === undefined,
              ),
            );
      const kept = { ...values, entries: { ...hidden, ...values.entries } };
      const unloadable = yield* deps.verify(at.file, name, kept);
      if (unloadable !== undefined) {
        return yield* refusal(`${at.file} would not load with these settings: ${unloadable}`, [
          { entry: null, field: null, message: unloadable },
        ]);
      }
      const version = yield* store.insert(name, baseVersion, kept, by, note);
      if (version === "stale") {
        return yield* refusal(
          "These settings were changed on another device since you opened them. Look at them again, then save.",
        );
      }
      live.set(name, { version, values: kept });
      yield* deps.changed(at.file);
      return { version };
    });

    // `keep` refuses an answer with no signed-in app's session, as it does any such save.
    saving = Effect.fn("WorkflowSettings.saveAnswer")(function* (name, change, by, note) {
      const now = declared.get(name)?.declared.handle.now();
      if (now === undefined)
        return yield* refusal(`No loaded workflow declares settings("${name}").`);
      return yield* keep(
        name,
        now.version,
        change(now),
        {
          label: by.answeredBy ?? "a card's answer",
          sessionId: by.answeredBySession === "" ? undefined : by.answeredBySession,
        },
        note,
      );
    }, inTurn);

    return WorkflowSettings.of({
      list: Effect.gen(function* () {
        const groups = yield* Effect.forEach(
          [...declared.values()].toSorted((a, b) =>
            a.declared.declaration.title.localeCompare(b.declared.declaration.title),
          ),
          ({ file, declared: one }) => group(file, one),
        );
        return { groups };
      }),
      folderChoices,
      save: Effect.fn("WorkflowSettings.save")(function* (input, by, nameOf) {
        return yield* keep(input.name, input.baseVersion, input.values, by, null, nameOf);
      }, inTurn),
      setField: Effect.fn("WorkflowSettings.setField")(function* (change, by, nameOf) {
        const at = declared.get(change.name);
        if (at === undefined) {
          return yield* refusal(`No loaded workflow declares settings("${change.name}").`);
        }
        const now = at.declared.handle.now();
        const entry = entryOf(now, change.entry);
        if (entry === undefined) return yield* refusal(`There is no ${change.entry} any more.`);
        if (!at.declared.declaration.fields.some(({ key }) => key === change.field)) {
          return yield* refusal(`${change.entry} has no setting "${change.field}".`);
        }
        const before = entry.values[change.field];
        if (
          same(before, change.value) ||
          (change.was !== undefined && !same(before, change.was.value))
        ) {
          return { changed: false, before, after: before };
        }
        const { [change.field]: _was, ...others } = entry.values;
        const values =
          change.value === undefined ? others : { ...others, [change.field]: change.value };
        yield* keep(
          change.name,
          now.version,
          {
            shared: now.shared,
            entries: { ...now.entries, [change.entry]: { on: entry.on, values } },
          },
          by,
          null,
          nameOf,
        );
        // Read back, as a field left unset can take its default.
        const after = entryOf(at.declared.handle.now(), change.entry)?.values[change.field];
        return { changed: !same(before, after), before, after };
      }, inTurn),
      problemWith: Effect.fn("WorkflowSettings.problemWith")((name, entry, fields, nameOf) =>
        Effect.sync(() => {
          const one = declared.get(name)?.declared;
          const now = one?.handle.now();
          const was = now === undefined ? undefined : entryOf(now, entry);
          if (one === undefined || now === undefined || was === undefined) {
            return `There is no ${entry} any more.`;
          }
          const from = { shared: now.shared, entries: now.entries };
          const values = filled(one.declaration, {
            shared: now.shared,
            entries: {
              ...now.entries,
              [entry]: { on: was.on, values: { ...was.values, ...fields } },
            },
          });
          const found = problems(one, values, waitingIn(one, values), { nameOf, from });
          return found.length === 0 ? undefined : found.map(({ message }) => message).join("; ");
        }),
      ),
      undo: Effect.fn("WorkflowSettings.undo")(function* (input, by, nameOf) {
        const at = declared.get(input.name);
        if (at === undefined) {
          return yield* refusal(`No loaded workflow declares settings("${input.name}").`);
        }
        const after = yield* store.version(input.name, input.version);
        const before = yield* store.version(input.name, input.version - 1);
        if (after === undefined || before === undefined) {
          return yield* refusal(
            input.version === 1
              ? "The first version is where the history starts: there is nothing before it to go back to."
              : `There is no version ${input.version} to undo.`,
          );
        }
        if (tookOver(after)) {
          return yield* refusal(
            `Version ${input.version} only took over what the files on the server said, so there is nothing to undo.`,
          );
        }
        const now = at.declared.handle.now();
        const later = yield* Effect.forEach(
          Array.from(
            { length: Math.max(0, now.version - input.version) },
            (_, offset) => input.version + 1 + offset,
          ),
          (version) => store.version(input.name, version),
        );
        // What the files did between versions (an entry they brought in or took out, a confirm
        // field) is not taken for the version's change.
        const read = compared(
          at.declared,
          before.values,
          after.values,
          later.flatMap((row) => (row === undefined ? [] : [row.values])),
        );
        const back = undone(
          at.declared.declaration,
          read.before,
          read.after,
          { shared: now.shared, entries: now.entries },
          read.later,
        );
        if (back.missing.length > 0) {
          return yield* refusal(
            `Version ${input.version} changed ${back.missing.join(", ")}, which ${back.missing.length === 1 ? "is" : "are"} no longer there.`,
          );
        }
        return yield* keep(
          input.name,
          input.baseVersion,
          back.values,
          by,
          `Undid version ${input.version}`,
          nameOf,
        );
      }, inTurn),
    });
  };

  return { source, clash, accept, forget, fileOf, service };
});
export type SettingsRegistry = Effect.Success<ReturnType<typeof makeRegistry>>;

/** A store that keeps versions in memory, for a runtime with no database behind it. */
export const memoryStore = (): SettingsStore => {
  const rows = new Map<string, Array<SettingsRow>>();
  return {
    latest: Effect.sync(
      () =>
        new Map(
          [...rows].flatMap(([name, kept]) => {
            const top = kept.at(-1);
            return top === undefined ? [] : [[name, { version: top.version, values: top.values }]];
          }),
        ),
    ),
    versions: (name, limit) =>
      Effect.sync(() => (rows.get(name) ?? []).toReversed().slice(0, limit)),
    version: (name, version) =>
      Effect.sync(() => rows.get(name)?.find((row) => row.version === version)),
    insert: Effect.fn("WorkflowSettings.insert")(function* (name, expected, values, by, note) {
      const kept = rows.get(name) ?? [];
      if ((kept.at(-1)?.version ?? 0) !== expected) return "stale" as const;
      kept.push({
        version: expected + 1,
        values,
        savedAt: DateTime.formatIso(yield* DateTime.now),
        savedBy: by.label,
        note,
      });
      rows.set(name, kept);
      return expected + 1;
    }),
  };
};

/**
 * The GitHub repositories `remotes` name, as `owner/name` in lower case, the primary remote's
 * first. A remote is GitHub's when the GitHub source control definition recognises its host; one
 * through an SSH alias it can't place names none.
 */
export const githubRepos = (remotes: ReadonlyArray<VcsRemote>): ReadonlyArray<string> => [
  ...new Set(
    remotes
      .toSorted((a, b) => Number(b.isPrimary) - Number(a.isPrimary))
      .flatMap((remote) => {
        const host = parseGitRemoteHost(remote.url);
        const repository = parseGitRemoteRepository(remote.url);
        if (host === null || repository === null || gitHub.recognizeRemote(host) === null) {
          return [];
        }
        return repository.path.split("/").length === 2 ? [repository.path] : [];
      }),
  ),
];

/** The repositories a project's git remotes name on GitHub, read from its checkout. */
export const projectRepos = Effect.fn("WorkflowSettings.projectRepos")(function* <E1, E2>(
  deps: {
    readonly workspaceRoot: (projectId: ProjectId) => Effect.Effect<Option.Option<string>, E1>;
    readonly remotes: (cwd: string) => Effect.Effect<ReadonlyArray<VcsRemote>, E2>;
  },
  project: string,
): Effect.fn.Return<WorkflowSettingsChoices> {
  const root = yield* deps
    .workspaceRoot(ProjectId.make(project))
    .pipe(Effect.orElseSucceed(() => Option.none<string>()));
  if (Option.isNone(root)) {
    return {
      choices: [],
      problem: "The project isn't on this server, so its remotes can't be read.",
    };
  }
  return yield* deps.remotes(root.value).pipe(
    Effect.map((remotes) => {
      const repos = githubRepos(remotes);
      return repos.length === 0
        ? {
            choices: [],
            problem: "The project's checkout has no GitHub remote, so type the repository.",
            typed: true,
          }
        : { choices: repos.map((repo) => ({ value: repo, label: repo })), problem: null };
    }),
    Effect.catch((error) =>
      Effect.succeed({
        choices: [],
        problem: `The project's remotes could not be read: ${error instanceof Error ? error.message : String(error)}`,
      }),
    ),
  );
});

/**
 * The labels or states a project's tracker offers. Labels are the tracker's own; states are read
 * from one of the project's tickets, since most trackers give them only with a ticket, or from the
 * tracker itself when it names them without one.
 */
export const trackerChoices = Effect.fn("WorkflowSettings.trackerChoices")(function* (
  issues: IssueService["Service"],
  input: WorkflowSettingsProjectChoicesInput & {
    readonly from: "tracker-labels" | "tracker-states";
  },
  /** One of the lists the project can use; else the one it does. */
  at?: IssueScopeRef & { readonly host: string },
): Effect.fn.Return<WorkflowSettingsChoices> {
  const projectId = ProjectId.make(input.project);
  const scope = at === undefined ? issues.projectScope(projectId) : Effect.succeed(at);
  const why = (error: unknown) => ({
    choices: [],
    problem: `The project's tracker could not be read: ${error instanceof Error ? error.message : String(error)}`,
  });
  if (input.from === "tracker-labels") {
    return yield* scope.pipe(
      Effect.flatMap((scope) => issues.candidates(scope)),
      Effect.map((candidates) => ({
        choices: candidates.labels.map((label) => ({ value: label.name, label: label.name })),
        problem: candidates.truncated
          ? "The tracker has more labels than were read, so one may be missing here."
          : null,
      })),
      Effect.catch((error) => Effect.succeed(why(error))),
    );
  }
  const offer = (states: ReadonlyArray<{ readonly name: string }>) => ({
    choices: states.map((state) => ({ value: state.name, label: state.name })),
    problem: states.length === 0 ? "The tracker gives no states for this project." : null,
  });
  return yield* Effect.gen(function* () {
    const own = yield* scope;
    // A project bound to a tracker also lists its git host's issues, whose states are not the
    // ones the loop moves its tickets through; read them from the project's own tracker.
    const listed = yield* issues.list({ state: "all", projectId, host: own.host, limit: 1 });
    const first = listed.entries.find(
      (entry) => entry.tracker === own.tracker && entry.scope === own.scope,
    );
    if (first !== undefined) {
      const detail = yield* issues.detail({
        projectId: first.projectId,
        tracker: first.tracker,
        host: first.host,
        scope: first.scope,
        key: first.key,
      });
      return offer(detail.states);
    }
    // No ticket yet: a tracker that keeps its states apart from its tickets still names them.
    const states = yield* issues.candidates(own).pipe(
      Effect.map((candidates) => candidates.states),
      Effect.orElseSucceed(() => undefined),
    );
    return states === undefined
      ? {
          choices: [],
          problem: "The project has no tickets yet to read its tracker's states from.",
        }
      : offer(states);
  }).pipe(Effect.catch((error) => Effect.succeed(why(error))));
});
