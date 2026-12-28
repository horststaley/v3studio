/**
 * Backups of V3 Studio's own tickets, as one JSON file: every prefix with its counter, states and
 * labels, and every ticket with its labels, comments and history. An import keeps keys, writers
 * and dates, skips a key already in use, and raises each counter past every key it holds. The
 * files tickets show are in the `ticket-files` folder beside it.
 */
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { TicketImportFileReason } from "@t3tools/contracts/ticketImport";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";

import * as ServerConfig from "../config.ts";
import * as BuiltInIssueTracker from "./BuiltInIssueTracker.ts";
import { noteGivenOut, raiseCounters } from "./givenOutKeys.ts";
import { copyTicketFiles, TICKET_FILES } from "./ticketFiles.ts";

const FORMAT = "v3studio-tickets";
const KEEP_DAILY = 30;
const DAILY_FILE = /^tickets-\d{4}-\d{2}-\d{2}\.json$/;
const CHECK_EVERY = Duration.hours(1);

const Text = Schema.String;
const Prefix = Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9]*$/));
const KeyNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const Writer = Schema.Struct({
  kind: Schema.String.check(Schema.isPattern(/\S/)),
  name: Schema.String,
  ref: Schema.NullOr(Schema.String),
});

export const TicketBackup = Schema.Struct({
  format: Schema.Literal(FORMAT),
  version: Schema.Literal(1),
  exportedAt: Text,
  scopes: Schema.Array(
    Schema.Struct({
      prefix: Prefix,
      /** The number the next new ticket gets. */
      nextNumber: KeyNumber,
      createdAt: Text,
      states: Schema.Array(
        Schema.Struct({
          name: Schema.String.check(Schema.isPattern(/\S/)),
          category: Schema.Literals(["open", "closed"]),
          closeReason: Schema.NullOr(Text),
        }),
      ),
      labels: Schema.Array(Schema.Struct({ name: Text, color: Schema.NullOr(Text) })),
    }),
  ),
  issues: Schema.Array(
    Schema.Struct({
      prefix: Prefix,
      number: KeyNumber,
      title: Text,
      body: Text,
      state: Text,
      createdBy: Writer,
      createdAt: Text,
      updatedAt: Text,
      closedAt: Schema.NullOr(Text),
      /**
       * The project it belongs to, null for none. A file from before tickets had one leaves it
       * out, and the ticket gets the project its prefix is bound to, as kept tickets did.
       */
      projectId: Schema.optionalKey(Schema.NullOr(ProjectId)),
      labels: Schema.Array(Text),
      comments: Schema.Array(Schema.Struct({ body: Text, by: Writer, createdAt: Text })),
      history: Schema.Array(
        Schema.Struct({ kind: Text, detail: Schema.NullOr(Text), by: Writer, createdAt: Text }),
      ),
      /** Where it was before it came over from another tracker, absent for a ticket made here. */
      source: Schema.optionalKey(
        Schema.Struct({
          id: Text,
          workspace: Text,
          /** Every key it had there. */
          keys: Schema.Array(Text),
          /** What it held there, as a hash. */
          content: Text,
          /** Its files that couldn't be copied: the text still shows where they were. */
          unread: Schema.Array(Schema.Struct({ name: Text, reason: TicketImportFileReason })),
        }),
      ),
    }),
  ),
});
export type TicketBackup = typeof TicketBackup.Type;
export type BackupTicket = TicketBackup["issues"][number];
/** A file of a ticket's text that couldn't be copied. */
export type UnreadFile = NonNullable<BackupTicket["source"]>["unread"][number];

export class TicketBackupError extends Schema.TaggedError<TicketBackupError>()(
  "TicketBackupError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

const sqlFailed = (cause: unknown) =>
  new TicketBackupError({ detail: "The ticket database could not be read or written.", cause });

const decodeBackup = Schema.decodeUnknownEffect(Schema.fromJsonString(TicketBackup));
const encodeBackup = Schema.encodeEffect(fromJsonStringPretty(TicketBackup));

/** The file's text, read back into a backup, or why it is not one. */
export const parseTicketBackup = (text: string) =>
  decodeBackup(text).pipe(
    Effect.mapError(
      (cause) =>
        new TicketBackupError({
          detail: `This is not a V3 Studio ticket backup: ${cause.message}`,
          cause,
        }),
    ),
  );

export const formatTicketBackup = (backup: TicketBackup) =>
  encodeBackup(backup).pipe(
    Effect.map((text) => `${text}\n`),
    Effect.mapError(
      (cause) => new TicketBackupError({ detail: "The backup could not be written.", cause }),
    ),
  );

interface WriterRow {
  readonly actor_kind: string;
  readonly actor_name: string;
  readonly actor_ref: string | null;
}
const writer = (row: WriterRow) => ({
  kind: row.actor_kind,
  name: row.actor_name,
  ref: row.actor_ref,
});
const byTicket = <R extends { readonly prefix: string; readonly number: number }>(
  rows: ReadonlyArray<R>,
) => {
  const groups = Map.groupBy(rows, (row) => `${row.prefix}-${row.number}`);
  return (prefix: string, number: number) => groups.get(`${prefix}-${number}`) ?? [];
};

/** Every prefix and ticket, read in one transaction so the file is one moment's copy. */
export const exportTickets = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* BuiltInIssueTracker.setup;
  const exportedAt = DateTime.formatIso(yield* DateTime.now);
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const scopes = yield* sql<{
        readonly prefix: string;
        readonly next_number: number;
        readonly created_at: string;
      }>`SELECT prefix, next_number, created_at FROM builtin_issue_scopes ORDER BY prefix`;
      const states = yield* sql<{
        readonly prefix: string;
        readonly name: string;
        readonly category: "open" | "closed";
        readonly close_reason: string | null;
      }>`
        SELECT prefix, name, category, close_reason FROM builtin_issue_states
        ORDER BY prefix, position, name
      `;
      const labels = yield* sql<{
        readonly prefix: string;
        readonly name: string;
        readonly color: string | null;
      }>`SELECT prefix, name, color FROM builtin_issue_labels ORDER BY prefix, name`;
      const issues = yield* sql<
        WriterRow & {
          readonly prefix: string;
          readonly number: number;
          readonly title: string;
          readonly body: string;
          readonly state: string;
          readonly created_at: string;
          readonly updated_at: string;
          readonly closed_at: string | null;
          readonly project_id: ProjectId | null;
        }
      >`SELECT * FROM builtin_issues ORDER BY prefix, number`;
      const links = byTicket(
        yield* sql<{ readonly prefix: string; readonly number: number; readonly label: string }>`
          SELECT prefix, number, label FROM builtin_issue_label_links ORDER BY prefix, number, label
        `,
      );
      const comments = byTicket(
        yield* sql<
          WriterRow & {
            readonly prefix: string;
            readonly number: number;
            readonly body: string;
            readonly created_at: string;
          }
        >`SELECT * FROM builtin_issue_comments ORDER BY id`,
      );
      const history = byTicket(
        yield* sql<
          WriterRow & {
            readonly prefix: string;
            readonly number: number;
            readonly kind: string;
            readonly detail: string | null;
            readonly created_at: string;
          }
        >`SELECT * FROM builtin_issue_history ORDER BY id`,
      );
      const sources = byTicket(
        yield* sql<{
          readonly prefix: string;
          readonly number: number;
          readonly source_id: string;
          readonly workspace: string;
          readonly keys_json: string;
          readonly content: string;
          readonly unread_json: string;
        }>`SELECT * FROM builtin_issue_sources`,
      );
      const statesOf = Map.groupBy(states, (state) => state.prefix);
      const labelsOf = Map.groupBy(labels, (label) => label.prefix);
      return {
        format: FORMAT,
        version: 1,
        exportedAt,
        scopes: scopes.map((scope) => ({
          prefix: scope.prefix,
          nextNumber: scope.next_number,
          createdAt: scope.created_at,
          states: (statesOf.get(scope.prefix) ?? []).map((state) => ({
            name: state.name,
            category: state.category,
            closeReason: state.close_reason,
          })),
          labels: (labelsOf.get(scope.prefix) ?? []).map((label) => ({
            name: label.name,
            color: label.color,
          })),
        })),
        issues: issues.map((issue) => ({
          prefix: issue.prefix,
          number: issue.number,
          title: issue.title,
          body: issue.body,
          state: issue.state,
          createdBy: writer(issue),
          createdAt: issue.created_at,
          updatedAt: issue.updated_at,
          closedAt: issue.closed_at,
          projectId: issue.project_id,
          labels: links(issue.prefix, issue.number).map((link) => link.label),
          comments: comments(issue.prefix, issue.number).map((comment) => ({
            body: comment.body,
            by: writer(comment),
            createdAt: comment.created_at,
          })),
          history: history(issue.prefix, issue.number).map((change) => ({
            kind: change.kind,
            detail: change.detail,
            by: writer(change),
            createdAt: change.created_at,
          })),
          ...Object.fromEntries(
            sources(issue.prefix, issue.number).map((source) => [
              "source",
              {
                id: source.source_id,
                workspace: source.workspace,
                keys: JSON.parse(source.keys_json) as ReadonlyArray<string>,
                content: source.content,
                unread: JSON.parse(source.unread_json) as ReadonlyArray<UnreadFile>,
              },
            ]),
          ),
        })),
      } satisfies TicketBackup;
    }),
  );
}).pipe(Effect.mapError(sqlFailed), Effect.withSpan("BuiltInIssueBackup.exportTickets"));

/** Each prefix in the file must name every state its tickets are in, once. */
const checkBackup = (backup: TicketBackup) => {
  const scopes = new Map(backup.scopes.map((scope) => [scope.prefix, scope]));
  if (scopes.size !== backup.scopes.length) return "A prefix is listed twice.";
  const keys = new Set<string>();
  for (const issue of backup.issues) {
    const key = `${issue.prefix}-${issue.number}`;
    if (keys.has(key)) return `${key} is listed twice.`;
    keys.add(key);
    const scope = scopes.get(issue.prefix);
    if (scope === undefined) return `${key}'s prefix ${issue.prefix} is not in the file.`;
    if (!scope.states.some((state) => state.name === issue.state))
      return `${key} is in state "${issue.state}", which prefix ${issue.prefix} doesn't list.`;
  }
  return null;
};

export interface TicketImport {
  readonly imported: ReadonlyArray<string>;
  /** Keys already in use here, so their tickets were left as they are. */
  readonly skipped: ReadonlyArray<string>;
}

/** The state's name under `prefix`, added when it has none like it. */
export const stateIn = Effect.fn("BuiltInIssueBackup.stateIn")(function* (
  prefix: string,
  { name, category, closeReason }: TicketBackup["scopes"][number]["states"][number],
) {
  const sql = yield* SqlClient.SqlClient;
  const known = yield* sql<{
    readonly name: string;
    readonly category: string;
    readonly close_reason: string | null;
  }>`
    SELECT name, category, close_reason FROM builtin_issue_states WHERE prefix = ${prefix}
  `;
  // Open there and closed here would close the ticket, and canceled there and completed here would
  // call it done, so such a state gets a name of its own. Only Linear's can differ so.
  for (let nth = 0; ; nth++) {
    const wanted = nth === 0 ? name : `${name} (Linear${nth === 1 ? "" : ` ${nth}`})`;
    const found = known.find((state) => state.name.toLowerCase() === wanted.toLowerCase());
    if (found?.category === category && found.close_reason === closeReason) return found.name;
    if (found !== undefined) continue;
    yield* sql`
      INSERT INTO builtin_issue_states (prefix, name, category, close_reason, position)
      VALUES (${prefix}, ${wanted}, ${category}, ${closeReason},
        (SELECT COUNT(*) FROM builtin_issue_states WHERE prefix = ${prefix}))
    `;
    return wanted;
  }
});

/**
 * Writes one ticket whole: its row, labels, comments and history. Answers false and writes nothing
 * when its key is in use, unless it is to `replace` that ticket, or when it is here under another
 * key it had in Linear. For use within a transaction.
 */
export const writeTicket = Effect.fn("BuiltInIssueBackup.writeTicket")(function* (
  issue: BackupTicket,
  replace = false,
) {
  const sql = yield* SqlClient.SqlClient;
  const ticket = sql`prefix = ${issue.prefix} AND number = ${issue.number}`;
  if (replace) {
    yield* sql`DELETE FROM builtin_issues WHERE ${ticket}`;
    yield* sql`DELETE FROM builtin_issue_label_links WHERE ${ticket}`;
    yield* sql`DELETE FROM builtin_issue_comments WHERE ${ticket}`;
    yield* sql`DELETE FROM builtin_issue_history WHERE ${ticket}`;
    yield* sql`DELETE FROM builtin_issue_sources WHERE ${ticket}`;
  }
  if (issue.source !== undefined) {
    const here = yield* sql`
      SELECT 1 FROM builtin_issue_sources WHERE source_id = ${issue.source.id}
    `;
    if (here.length > 0) return false;
  }
  const inserted = yield* sql<{ readonly number: number }>`
    INSERT INTO builtin_issues
      (prefix, number, title, body, state, actor_kind, actor_name, actor_ref,
       created_at, updated_at, closed_at, project_id)
    VALUES (${issue.prefix}, ${issue.number}, ${issue.title}, ${issue.body}, ${issue.state},
      ${issue.createdBy.kind}, ${issue.createdBy.name}, ${issue.createdBy.ref},
      ${issue.createdAt}, ${issue.updatedAt}, ${issue.closedAt}, ${issue.projectId ?? null})
    ON CONFLICT (prefix, number) DO NOTHING
    RETURNING number
  `;
  if (inserted.length === 0) return false;
  for (const label of new Set(issue.labels)) {
    yield* sql`
      INSERT INTO builtin_issue_labels (prefix, name, color)
      VALUES (${issue.prefix}, ${label}, NULL)
      ON CONFLICT (prefix, name) DO NOTHING
    `;
    yield* sql`
      INSERT INTO builtin_issue_label_links (prefix, number, label)
      VALUES (${issue.prefix}, ${issue.number}, ${label})
    `;
  }
  for (const comment of issue.comments) {
    yield* sql`
      INSERT INTO builtin_issue_comments
        (prefix, number, body, actor_kind, actor_name, actor_ref, created_at)
      VALUES (${issue.prefix}, ${issue.number}, ${comment.body}, ${comment.by.kind},
        ${comment.by.name}, ${comment.by.ref}, ${comment.createdAt})
    `;
  }
  for (const change of issue.history) {
    yield* sql`
      INSERT INTO builtin_issue_history
        (prefix, number, kind, detail, actor_kind, actor_name, actor_ref, created_at)
      VALUES (${issue.prefix}, ${issue.number}, ${change.kind}, ${change.detail},
        ${change.by.kind}, ${change.by.name}, ${change.by.ref}, ${change.createdAt})
    `;
  }
  if (issue.source !== undefined) {
    yield* sql`
      INSERT INTO builtin_issue_sources
        (prefix, number, source_id, workspace, keys_json, content, unread_json)
      VALUES (${issue.prefix}, ${issue.number}, ${issue.source.id}, ${issue.source.workspace},
        ${BuiltInIssueTracker.jsonList(issue.source.keys)}, ${issue.source.content},
        ${BuiltInIssueTracker.jsonList(issue.source.unread)})
    `;
  }
  return true;
});

/** Every text of a backup's tickets that may show a file. */
export const ticketTexts = (tickets: ReadonlyArray<Pick<BackupTicket, "body" | "comments">>) =>
  tickets.flatMap((ticket) => [ticket.body, ...ticket.comments.map((comment) => comment.body)]);

/** Restores a backup in one transaction: all of it lands, or none of it. */
export const importTickets = Effect.fn("BuiltInIssueBackup.importTickets")(function* (
  backup: TicketBackup,
) {
  const problem = checkBackup(backup);
  if (problem !== null) return yield* new TicketBackupError({ detail: problem });
  const sql = yield* SqlClient.SqlClient;
  yield* BuiltInIssueTracker.setup.pipe(Effect.mapError(sqlFailed));
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const states = new Map<string, string>();
        for (const scope of backup.scopes) {
          yield* sql`
            INSERT INTO builtin_issue_scopes (prefix, next_number, created_at)
            VALUES (${scope.prefix}, ${scope.nextNumber}, ${scope.createdAt})
            ON CONFLICT (prefix) DO NOTHING
          `;
          // A state or label this server lacks is added after its own, which stay as they are.
          for (const state of scope.states) {
            states.set(`${scope.prefix} ${state.name}`, yield* stateIn(scope.prefix, state));
          }
          for (const label of scope.labels) {
            yield* sql`
              INSERT INTO builtin_issue_labels (prefix, name, color)
              VALUES (${scope.prefix}, ${label.name}, ${label.color})
              ON CONFLICT (prefix, name) DO NOTHING
            `;
          }
        }
        const imported: string[] = [];
        const skipped: string[] = [];
        const unnamed: string[] = [];
        for (const issue of backup.issues) {
          const key = `${issue.prefix}-${issue.number}`;
          const state = states.get(`${issue.prefix} ${issue.state}`) ?? issue.state;
          if (!(yield* writeTicket({ ...issue, state }))) {
            skipped.push(key);
            continue;
          }
          imported.push(key);
          if (issue.projectId === undefined) unnamed.push(key);
        }
        if (unnamed.length > 0) yield* BuiltInIssueTracker.placeByPrefix(unnamed);
        // Past every key the file holds and every key here, and never lower than it was.
        for (const scope of backup.scopes) {
          yield* sql`
            UPDATE builtin_issue_scopes SET next_number = MAX(
              next_number,
              ${scope.nextNumber},
              (SELECT COALESCE(MAX(number), 0) + 1 FROM builtin_issues WHERE prefix = ${scope.prefix})
            )
            WHERE prefix = ${scope.prefix}
          `;
        }
        // Past Linear's too: by what this server read of it, and by the tickets skipped here.
        const sources = backup.issues.flatMap(({ source }) => source ?? []);
        for (const [workspace, read] of Map.groupBy(sources, (source) => source.workspace)) {
          yield* noteGivenOut(
            sql,
            workspace,
            read.flatMap(({ keys }) => keys),
          );
        }
        yield* raiseCounters(sql);
        return { imported, skipped } satisfies TicketImport;
      }),
    )
    .pipe(Effect.mapError(sqlFailed));
});

/** `backups/tickets` beside the server's database. */
export const backupDirectory = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  return path.join(stateDir, "backups", "tickets");
});

/**
 * Writes today's file unless it is there, then keeps the newest 30 daily files. The write is
 * atomic, so a half-written file is never kept.
 */
export const writeDailyBackup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* backupDirectory;
  const today = DateTime.formatIsoDateUtc(yield* DateTime.now);
  const target = path.join(directory, `tickets-${today}.json`);
  const fileFailed = (cause: unknown) =>
    new TicketBackupError({
      detail: `The ticket backup in ${directory} could not be written.`,
      cause,
    });
  if (yield* fs.exists(target).pipe(Effect.mapError(fileFailed))) return null;
  const backup = yield* exportTickets;
  const text = yield* formatTicketBackup(backup);
  yield* Effect.gen(function* () {
    // Before the day's file, so that one is never there without the files it names.
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const { missing } = yield* copyTicketFiles(
      ticketTexts(backup.issues),
      attachmentsDir,
      path.join(directory, TICKET_FILES),
    );
    if (missing.length > 0) {
      yield* Effect.logWarning("Files of V3 Studio tickets are gone and were not backed up", {
        missing,
      });
    }
    yield* writeFileStringAtomically({ filePath: target, contents: text });
    // The file just written stays, even when the clock was set back past the others.
    const daily = (yield* fs.readDirectory(directory)).filter(
      (name) => DAILY_FILE.test(name) && name !== path.basename(target),
    );
    for (const name of daily.toSorted().slice(0, -(KEEP_DAILY - 1))) {
      yield* fs.remove(path.join(directory, name));
    }
  }).pipe(Effect.mapError(fileFailed));
  return target;
}).pipe(Effect.withSpan("BuiltInIssueBackup.writeDailyBackup"));

/** The server's daily backup: checked hourly, so a day is not missed across a restart. */
export const layer = Layer.effectDiscard(
  writeDailyBackup.pipe(
    Effect.tap((written) =>
      written === null ? Effect.void : Effect.logInfo("Backed up V3 Studio tickets", { written }),
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not back up V3 Studio tickets", { cause }),
    ),
    Effect.andThen(Effect.sleep(CHECK_EVERY)),
    Effect.forever,
    Effect.forkScoped,
  ),
);
