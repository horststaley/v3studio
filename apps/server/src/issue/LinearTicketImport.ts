/**
 * Brings a Linear project's tickets over to V3 Studio's own tracker, for the page in Settings.
 * Looking reads everything into tables of its own, a page at a time; bringing over writes exactly
 * that, a ticket at a time. Either goes on where it stopped. Linear is only read.
 */
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as SqlClient from "effect/sql/SqlClient";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueTrackerProjectBinding,
  MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES,
  issueTrackerBindingScopes,
  type IssueTrackerAccountId,
} from "@t3tools/contracts/issue";
import {
  TicketImportError,
  type TicketImport,
  type TicketImportActInput,
  type TicketImportFileReason,
  type TicketImportLeftReason,
  type TicketImportSource,
  type TicketImportSources,
} from "@t3tools/contracts/ticketImport";
import { WorkflowReferenceKind } from "@t3tools/contracts/workflow";
import type {
  LinearFileError,
  LinearImport,
  LinearTicket,
} from "@t3tools/issue-tracker-linear/server/import";
import { IssueTrackerError } from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";
import type { TicketFile } from "@t3tools/shared/ticketFiles";

import { resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { type BackupTicket, stateIn, type UnreadFile, writeTicket } from "./BuiltInIssueBackup.ts";
import * as BuiltInIssueTracker from "./BuiltInIssueTracker.ts";
import { trackerDetail } from "./IssueService.ts";
import { LINEAR_KEY, noteFirstFree, noteGivenOut, raiseCounters } from "./givenOutKeys.ts";
import * as IssueTrackerConnections from "./IssueTrackerConnections.ts";
import { besideOf, contentOf, filesOf, withFiles } from "./linearTicketText.ts";
import { MAX_TICKET_FILE_BYTES, storeTicketFile } from "./ticketFiles.ts";

const { LINEAR } = BuiltInIssueTracker;
const FILE_TIMEOUT = Duration.minutes(5);
/** How long a person waits on Linear before the move is given up. */
const MOVE_TIMEOUT = Duration.seconds(30);
type Step = TicketImport["step"];
type Standing = "fresh" | "changed" | "unchanged" | "trash" | TicketImportLeftReason;

interface JobRow {
  readonly project_id: ProjectId;
  readonly source_id: string;
  readonly source_name: string;
  readonly account_id: IssueTrackerAccountId | null;
  readonly workspace: string;
  readonly step: Step;
  readonly cursor: string | null;
  readonly read_all: number;
  readonly first_numbers: string;
  readonly readers: string;
  readonly problem: string | null;
  readonly moved_from: string | null;
}

/** The account that last read each workspace, null for the one connected first. */
type Readers = Readonly<Record<string, IssueTrackerAccountId | null>>;

/** What stands in the project here once brought over, now or before. */
const IS_HERE: ReadonlySet<Standing> = new Set([
  ...(["fresh", "changed", "unchanged"] as const),
  ...(["changed-here", "changed-in-both"] as const),
]);

/** A ticket as it was read, without its text, and how its key and its Linear id stand here. */
interface ReadRow {
  readonly source_id: string;
  readonly key: string;
  readonly prefix: string | null;
  readonly number: number | null;
  readonly title: string;
  readonly state: string;
  readonly content: string;
  readonly trashed: number;
  readonly cut_short: number;
  readonly comments: number;
  readonly files: number;
  readonly lost_json: string;
  readonly outcome: Standing | null;
  readonly unread_json: string;
  readonly own_prefix: string | null;
  readonly own_number: number | null;
  readonly own_content: string | null;
  /** The files it came over without. */
  readonly own_unread: string | null;
  /** The project here it is in: this one, another, or none that is still there. */
  readonly own_place: "here" | "another" | "none";
  readonly touched: number;
  readonly taken: number;
}

const encodeBinding = Schema.encodeEffect(
  Schema.fromJsonString(Schema.NullOr(IssueTrackerProjectBinding)),
);
const decodeBinding = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.NullOr(IssueTrackerProjectBinding)),
);

// What this service wrote itself, so it is read back as it was.
const toJson = (value: unknown) => JSON.stringify(value);
const fromJson = <A>(text: string) => JSON.parse(text) as A;

const isImportError = Schema.is(TicketImportError);
const isTrackerError = Schema.is(IssueTrackerError);
const refused = (detail: string, cause?: unknown) =>
  new TicketImportError({ detail, ...(cause === undefined ? {} : { cause }) });
const unsaved = (cause: unknown) =>
  refused("The server could not read or save its own copy. Try again.", cause);

const toImportError = (cause: unknown) => {
  if (isImportError(cause)) return cause;
  if (isTrackerError(cause)) return refused(trackerDetail(cause), cause);
  if (cause instanceof Error && "detail" in cause && typeof cause.detail === "string") {
    return refused(cause.detail.trim() || "The request failed.", cause);
  }
  return unsaved(cause);
};

/** How a ticket read from Linear stands here: whether bringing it over would write it. */
function standingOf(row: ReadRow): Standing {
  if (row.trashed === 1) return "trash";
  if (row.own_prefix !== null) {
    if (row.touched === 1)
      return row.own_content === row.content ? "changed-here" : "changed-in-both";
    if (row.own_place === "another") return "in-another-project";
    // Files that couldn't be copied are tried again.
    const whole = row.own_content === row.content && row.own_unread === "[]";
    return row.own_place === "here" && whole ? "unchanged" : "changed";
  }
  if (row.prefix === null) return "unusable-key";
  return row.taken === 1 ? "number-taken" : "fresh";
}

export class LinearTicketImport extends Context.Service<
  LinearTicketImport,
  {
    /** The Linear projects every connected account reads. */
    readonly sources: Effect.Effect<TicketImportSources, TicketImportError>;
    /** Where a project's import stands, or null before anyone looked. The last one, without a project. */
    readonly status: (
      projectId: ProjectId | undefined,
    ) => Effect.Effect<TicketImport | null, TicketImportError>;
    readonly act: (
      input: TicketImportActInput,
    ) => Effect.Effect<TicketImport | null, TicketImportError>;
    /** Waits until nothing goes on in the background, or it rests for Linear's limit. */
    readonly drain: Effect.Effect<void>;
  }
>()("t3/issue/LinearTicketImport") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const http = yield* HttpClient.HttpClient;
  const host = yield* IssueTrackerHost.IssueTrackerHost;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
  const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
  const projects = yield* ProjectService.ProjectService;
  const scope = yield* Effect.scope;

  yield* BuiltInIssueTracker.setup;
  yield* sql`
    CREATE TABLE IF NOT EXISTS ticket_imports (
      project_id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      source_name TEXT NOT NULL,
      account_id TEXT,
      workspace TEXT NOT NULL,
      step TEXT NOT NULL,
      cursor TEXT,
      read_all INTEGER NOT NULL,
      -- The number each prefix's next new ticket gets at least, past all Linear gave out.
      first_numbers TEXT NOT NULL,
      -- The account that last read each workspace, over every look for this project.
      readers TEXT NOT NULL DEFAULT '{}',
      problem TEXT,
      started_at TEXT NOT NULL,
      -- The binding the project had before it moved to V3 Studio, "null" for none; NULL unmoved.
      moved_from TEXT
    )
  `.pipe(Effect.orDie);
  yield* sql`
    CREATE TABLE IF NOT EXISTS ticket_import_tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      key TEXT NOT NULL,
      prefix TEXT,
      number INTEGER,
      title TEXT NOT NULL,
      state TEXT NOT NULL,
      content TEXT NOT NULL,
      trashed INTEGER NOT NULL,
      cut_short INTEGER NOT NULL,
      comments INTEGER NOT NULL,
      files INTEGER NOT NULL,
      lost_json TEXT NOT NULL,
      ticket_json TEXT NOT NULL,
      -- What became of it, once it has been dealt with, and its files that could not be read.
      outcome TEXT,
      unread_json TEXT NOT NULL DEFAULT '[]',
      UNIQUE (project_id, source_id)
    )
  `.pipe(Effect.orDie);
  // A file is copied once, however many tickets show it and however often they come over.
  yield* sql`
    CREATE TABLE IF NOT EXISTS ticket_import_files (
      address TEXT PRIMARY KEY,
      attachment_id TEXT NOT NULL,
      file_name TEXT NOT NULL
    )
  `.pipe(Effect.orDie);

  // One at a time: they would share Linear's hourly limit, and the owner's other tools need some.
  let active: {
    readonly projectId: ProjectId;
    fiber?: Fiber.Fiber<void>;
    restsUntil: number | null;
  } | null = null;
  const lock = yield* Semaphore.make(1);
  const still = yield* Latch.make(true);

  /** Linear, read as one account. The package is only loaded once somebody wants it. */
  const reader = (
    accountId: IssueTrackerAccountId | null,
    onRest: (until: number | null) => Effect.Effect<void> = () => Effect.void,
  ) =>
    Effect.promise(() => import("@t3tools/issue-tracker-linear/server/import")).pipe(
      Effect.flatMap((module) => module.make({ onRest })),
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.provideService(IssueTrackerHost.IssueTrackerHost, host),
      Effect.provideService(IssueTrackerHost.IssueTrackerAccount, accountId),
    );
  const as =
    (accountId: IssueTrackerAccountId | null) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.provideService(effect, IssueTrackerHost.IssueTrackerAccount, accountId);
  const isConnected = (accountId: IssueTrackerAccountId | null) =>
    host.credentials.get(LINEAR).pipe(as(accountId), Effect.map(Option.isSome));

  const readJob = (projectId: ProjectId) =>
    sql<JobRow>`SELECT * FROM ticket_imports WHERE project_id = ${projectId}`.pipe(
      Effect.map((rows) => rows[0]),
    );

  const readRows = (projectId: ProjectId, which = sql``) =>
    sql<ReadRow>`
      SELECT t.source_id, t.key, t.prefix, t.number, t.title, t.state, t.content, t.trashed,
        t.cut_short, t.comments, t.files, t.lost_json, t.outcome, t.unread_json,
        o.prefix AS own_prefix, o.number AS own_number, o.content AS own_content,
        o.unread_json AS own_unread,
        CASE
          WHEN own.project_id = t.project_id THEN 'here'
          WHEN own.project_id IN (
            SELECT project_id FROM projection_projects WHERE deleted_at IS NULL
          ) THEN 'another'
          ELSE 'none'
        END AS own_place,
        EXISTS (
          SELECT 1 FROM builtin_issue_history h
          WHERE h.prefix = o.prefix AND h.number = o.number
            AND h.actor_kind NOT IN (${BuiltInIssueTracker.LINEAR_WRITERS[0]}, ${BuiltInIssueTracker.LINEAR_WRITERS[1]})
        ) AS touched,
        EXISTS (
          SELECT 1 FROM builtin_issues i WHERE i.prefix = t.prefix AND i.number = t.number
        ) AS taken
      FROM ticket_import_tickets t
      LEFT JOIN builtin_issue_sources o ON o.source_id = t.source_id
      LEFT JOIN builtin_issues own ON own.prefix = o.prefix AND own.number = o.number
      WHERE t.project_id = ${projectId} ${which}
      ORDER BY t.id
    `;

  const keepPage = Effect.fn("LinearTicketImport.keepPage")(function* (
    { project_id: projectId, workspace, account_id: accountId, readers }: JobRow,
    linear: LinearImport,
    page: Effect.Success<ReturnType<LinearImport["page"]>>,
  ) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        for (const read of page.tickets) {
          const ticket = { ...read, comments: [...read.comments, ...besideOf(read)] };
          const key = LINEAR_KEY.exec(ticket.key);
          const files = filesOf(
            [ticket.body, ...ticket.comments.map((comment) => comment.body)],
            linear.isLinearFile,
          );
          yield* sql`
            INSERT INTO ticket_import_tickets (project_id, source_id, key, prefix, number, title,
              state, content, trashed, cut_short, comments, files, lost_json, ticket_json)
            VALUES (${projectId}, ${ticket.id}, ${ticket.key}, ${key?.[1] ?? null},
              ${key === null ? null : Number(key[2])}, ${ticket.title}, ${ticket.state.name},
              ${contentOf(read)}, ${ticket.trashed ? 1 : 0}, ${ticket.cutShort ? 1 : 0},
              ${read.comments.length}, ${files.size}, ${toJson(ticket.lost)},
              ${toJson(ticket.trashed ? { formerKeys: ticket.formerKeys } : ticket)})
            ON CONFLICT (project_id, source_id) DO NOTHING
          `;
          // One that is here is found by a key it got in Linear since, also when it is left as it is.
          yield* sql`
            UPDATE builtin_issue_sources SET keys_json = (
              SELECT json_group_array(value) FROM (
                SELECT value FROM json_each(keys_json)
                UNION SELECT value FROM json_each(${toJson([ticket.key, ...ticket.formerKeys])})
              )
            )
            WHERE source_id = ${ticket.id}
          `;
        }
        yield* noteGivenOut(
          sql,
          workspace,
          page.tickets.flatMap(({ key, formerKeys }) => [key, ...formerKeys]),
        );
        yield* sql`
          UPDATE ticket_imports SET cursor = ${page.next}, read_all = ${page.next === null ? 1 : 0},
            readers = ${toJson({ ...fromJson<Readers>(readers), [workspace]: accountId })}
          WHERE project_id = ${projectId}
        `;
      }),
    );
  });

  const look = Effect.fn("LinearTicketImport.look")(function* (job: JobRow, linear: LinearImport) {
    // Another workspace's key finds nothing, which would read as the end of the project.
    if ((yield* linear.workspace) !== job.workspace) {
      return yield* refused(
        `The Linear workspace ${job.workspace} isn't connected any more. Connect it, then go on.`,
      );
    }
    let cursor = job.cursor;
    for (let more = job.read_all === 0; more; more = cursor !== null) {
      const page = yield* linear.page(job.source_id, cursor);
      yield* keepPage(job, linear, page);
      cursor = page.next;
    }
    const prefixes = yield* sql<{ readonly prefix: string }>`
      SELECT DISTINCT prefix FROM ticket_import_tickets
      WHERE project_id = ${job.project_id} AND prefix IS NOT NULL ORDER BY prefix
    `;
    // Under their keys from before they changed teams Linear goes on giving out numbers too, also
    // when the ticket is in the trash. Such a prefix gets no counter here, but a restore may bring one.
    const former = yield* sql<{ readonly prefix: string; readonly counts: number }>`
      SELECT DISTINCT substr(old.value, 1, instr(old.value, '-') - 1) AS prefix,
        EXISTS (
          SELECT 1 FROM builtin_issue_scopes s
          WHERE s.prefix = substr(old.value, 1, instr(old.value, '-') - 1)
        ) AS counts
      FROM ticket_import_tickets t, json_each(t.ticket_json, '$.formerKeys') old
      WHERE t.project_id = ${job.project_id}
    `;
    const known = new Map(
      (yield* sql<{ readonly prefix: string; readonly highest: number }>`
        SELECT prefix, MAX(highest) AS highest FROM ticket_import_numbers GROUP BY prefix
      `).map(({ prefix, highest }) => [prefix, highest]),
    );
    const shown = new Set(
      [...prefixes, ...former.filter(({ counts }) => counts === 1)].map(({ prefix }) => prefix),
    );
    const firstNumbers: Record<string, number> = {};
    for (const prefix of shown.union(new Set(former.map((one) => one.prefix)))) {
      const first = yield* linear.firstFreeNumber(prefix, known.get(prefix));
      // Now, not when its tickets come over: one may be made here before that, or they never come.
      yield* noteFirstFree(sql, job.workspace, prefix, first);
      if (shown.has(prefix)) firstNumbers[prefix] = first;
    }
    const used = yield* usedWorkspace(job.project_id, new Map([[job.account_id, job.workspace]]));
    // A project that uses V3 Studio left Linear before: its account's key may be another
    // workspace's since.
    const left = (yield* bindingOf(job.project_id))?.tracker === BuiltInIssueTracker.KIND;
    if (used !== null && !(left && (yield* notedWorkspace(job.project_id)) !== null)) {
      yield* noteWorkspace(job.project_id, used);
    }
    yield* sql`
      UPDATE ticket_imports SET step = 'looked', first_numbers = ${toJson(firstNumbers)}
      WHERE project_id = ${job.project_id}
    `;
  });

  /** Copies one file here unless it was before, or says why it could not be. */
  const keepFile = Effect.fn("LinearTicketImport.keepFile")(function* (
    linear: LinearImport,
    address: string,
    name: string,
  ) {
    const [kept] = yield* sql<{ readonly attachment_id: string; readonly file_name: string }>`
      SELECT attachment_id, file_name FROM ticket_import_files WHERE address = ${address}
    `;
    if (
      kept !== undefined &&
      resolveAttachmentPathById({ attachmentsDir, attachmentId: kept.attachment_id }) !== null
    ) {
      return { file: { attachmentId: kept.attachment_id, fileName: kept.file_name } };
    }
    const failed = (reason: TicketImportFileReason) => Effect.succeed({ reason });
    const fetched = yield* Effect.gen(function* () {
      const response = yield* linear.file(address);
      if (Number(response.headers["content-length"] ?? 0) > MAX_TICKET_FILE_BYTES) {
        return { reason: "too-large" as const };
      }
      const file: TicketFile = yield* storeTicketFile({
        attachmentsDir,
        address,
        name,
        mimeType: (response.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase(),
        bytes: response.stream,
      });
      return { file };
    }).pipe(
      Effect.timeout(FILE_TIMEOUT),
      Effect.retry({
        while: (error) =>
          error._tag === "HttpClientError" ||
          (error._tag === "LinearFileError" && error.reason === "unreachable"),
        times: 2,
        schedule: Schedule.exponential("1 second"),
      }),
      Effect.catchTags({
        LinearFileError: (error: LinearFileError) => failed(error.reason),
        HttpClientError: () => failed("unreachable"),
        TimeoutError: () => failed("unreachable"),
        TicketFileTooLarge: () => failed("too-large"),
        PlatformError: (cause) =>
          Effect.logWarning("A ticket's file could not be saved", { cause }).pipe(
            Effect.andThen(failed("not-saved")),
          ),
      }),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    if ("file" in fetched) {
      yield* sql`
        INSERT INTO ticket_import_files (address, attachment_id, file_name)
        VALUES (${address}, ${fetched.file.attachmentId}, ${fetched.file.fileName})
        ON CONFLICT (address) DO UPDATE
        SET attachment_id = excluded.attachment_id, file_name = excluded.file_name
      `;
    }
    return fetched;
  });

  /** One of this project that is left as it is may lack files, which are named again. */
  const settle = (
    job: JobRow,
    row: ReadRow,
    outcome: Standing,
    unread = (row.own_place === "here" ? row.own_unread : null) ?? "[]",
  ) =>
    sql`
      UPDATE ticket_import_tickets
      SET outcome = ${outcome}, unread_json = ${unread}, ticket_json = ''
      WHERE project_id = ${job.project_id} AND source_id = ${row.source_id}
    `;

  const bringOne = Effect.fn("LinearTicketImport.bringOne")(function* (
    job: JobRow,
    linear: LinearImport,
    row: ReadRow,
  ) {
    const standing = standingOf(row);
    if (standing !== "fresh" && standing !== "changed") {
      return yield* settle(job, row, standing);
    }
    const [stored] = yield* sql<{ readonly ticket_json: string }>`
      SELECT ticket_json FROM ticket_import_tickets
      WHERE project_id = ${job.project_id} AND source_id = ${row.source_id}
    `;
    const ticket = fromJson<LinearTicket>(stored!.ticket_json);
    const wanted = filesOf(
      [ticket.body, ...ticket.comments.map((comment) => comment.body)],
      linear.isLinearFile,
    );
    const kept = new Map<string, TicketFile>();
    const unread: UnreadFile[] = [];
    for (const [address, name] of wanted) {
      const answer = yield* keepFile(linear, address, name);
      if ("file" in answer) kept.set(address, answer.file);
      else unread.push({ name, reason: answer.reason });
    }
    const text = (body: string) => withFiles(body, kept);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        // Someone may have worked on it, or taken its key, while its files were read.
        const [now] = yield* readRows(job.project_id, sql`AND t.source_id = ${row.source_id}`);
        const at = standingOf(now!);
        if (at !== "fresh" && at !== "changed") return yield* settle(job, now!, at);
        // One that changed teams in Linear since keeps the key it came over with.
        const prefix = now!.own_prefix ?? now!.prefix!;
        const number = now!.own_number ?? now!.number!;
        for (const label of ticket.labels) {
          yield* sql`
            INSERT INTO builtin_issue_labels (prefix, name, color)
            VALUES (${prefix}, ${label.name}, ${label.color})
            ON CONFLICT (prefix, name) DO UPDATE SET color = excluded.color
          `;
        }
        yield* writeTicket(
          {
            prefix,
            number,
            title: ticket.title.trim() || ticket.key,
            body: text(ticket.body),
            state: yield* stateIn(prefix, ticket.state),
            createdBy: ticket.by,
            createdAt: ticket.createdAt,
            updatedAt: ticket.updatedAt,
            closedAt: ticket.closedAt,
            projectId: job.project_id,
            labels: ticket.labels.map((label) => label.name),
            comments: ticket.comments.map((comment) => ({ ...comment, body: text(comment.body) })),
            history: ticket.history,
            source: {
              id: ticket.id,
              workspace: job.workspace,
              keys: [...new Set([`${prefix}-${number}`, ticket.key, ...ticket.formerKeys])],
              content: row.content,
              unread,
            },
          } satisfies BackupTicket,
          at === "changed",
        );
        yield* settle(job, row, at, toJson(unread));
      }),
    );
  });

  const bring = Effect.fn("LinearTicketImport.bring")(function* (
    job: JobRow,
    linear: LinearImport,
  ) {
    for (const [prefix, first] of Object.entries(
      fromJson<Record<string, number>>(job.first_numbers),
    )) {
      yield* BuiltInIssueTracker.addScope(prefix, first).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
    }
    yield* raiseCounters(sql);
    for (;;) {
      const [next] = yield* readRows(
        job.project_id,
        sql`AND t.id = (
          SELECT MIN(id) FROM ticket_import_tickets
          WHERE project_id = ${job.project_id} AND outcome IS NULL
        )`,
      );
      if (next === undefined) break;
      yield* bringOne(job, linear, next).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    }
    yield* sql`UPDATE ticket_imports SET step = 'brought' WHERE project_id = ${job.project_id}`;
  });

  /**
   * Runs going that finish with Linear: about one of the project's tickets there, or invoked by a
   * run that was, ended or not. What a counted run invoked is part of it.
   */
  const goingRuns = Effect.fn("LinearTicketImport.goingRuns")(function* (projectId: ProjectId) {
    const [row] = yield* sql<{ readonly going: number }>`
      WITH RECURSIVE above (going, run_id, parent_run_id) AS (
        SELECT run_id, run_id, parent_run_id FROM workflow_runs WHERE ended_at IS NULL
        UNION
        SELECT a.going, r.run_id, r.parent_run_id
        FROM above a JOIN workflow_runs r ON r.run_id = a.parent_run_id
      ), held AS (
        SELECT DISTINCT a.going FROM above a
        JOIN workflow_runs r ON r.run_id = a.run_id
        LEFT JOIN workflow_run_references ref ON ref.run_id = r.run_id
          AND ref.origin = 'trigger' AND ref.kind = ${WorkflowReferenceKind.issue}
        WHERE (r.subject_kind = ${WorkflowReferenceKind.issue}
            AND json_extract(r.subject_json, '$.address.projectId') = ${projectId}
            AND json_extract(r.subject_json, '$.address.tracker') = ${LINEAR})
          OR (json_extract(ref.address_json, '$.projectId') = ${projectId}
            AND json_extract(ref.address_json, '$.tracker') = ${LINEAR})
      )
      SELECT COUNT(*) AS going FROM held h JOIN workflow_runs r ON r.run_id = h.going
      WHERE r.parent_run_id IS NULL OR r.parent_run_id NOT IN (SELECT going FROM held)
    `;
    return row?.going ?? 0;
  });

  const bindingOf = (projectId: ProjectId) =>
    bindings.list(projectId).pipe(Effect.map((bound) => bound.get(projectId)));

  const trackerName = (binding: IssueTrackerProjectBinding | null) =>
    binding === null ? "" : binding.tracker === LINEAR ? "Linear" : binding.tracker;

  const status = Effect.fn("LinearTicketImport.status")(function* (asked: ProjectId | undefined) {
    const [last] = yield* sql<{ readonly project_id: ProjectId }>`
      SELECT project_id FROM ticket_imports ORDER BY started_at DESC LIMIT 1
    `;
    const projectId = asked ?? last?.project_id;
    const job = projectId === undefined ? undefined : yield* readJob(projectId);
    if (projectId === undefined || job === undefined) return null;
    const rows = yield* readRows(projectId);
    const moved = (yield* bindingOf(projectId))?.tracker === BuiltInIssueTracker.KIND;
    const running = active?.projectId === projectId ? active : null;
    const standings = rows.map((row) => row.outcome ?? standingOf(row));
    const count = (...wanted: ReadonlyArray<Standing>) =>
      standings.filter((standing) => wanted.includes(standing)).length;
    const named = (row: ReadRow) => ({ key: row.key, title: row.title });
    const coming = rows.filter((_, at) => standings[at] === "fresh" || standings[at] === "changed");
    const total = (of: (row: ReadRow) => number) => coming.reduce((sum, row) => sum + of(row), 0);
    const lost = coming.map((row) => fromJson<LinearTicket["lost"]>(row.lost_json));
    const without = (kind: Exclude<keyof LinearTicket["lost"], "reactions">) =>
      lost.filter((one) => one[kind]).length;
    const states = Map.groupBy(coming, (row) => row.state);
    const firstNumbers = fromJson<Record<string, number>>(job.first_numbers);
    const counters = new Map(
      (yield* sql<{ readonly prefix: string; readonly next_number: number }>`
        SELECT prefix, next_number FROM builtin_issue_scopes
      `).map((scope) => [scope.prefix, scope.next_number]),
    );
    return {
      projectId,
      source: job.source_name,
      sourceId: job.source_id,
      step: job.step,
      running: running !== null,
      problem: running === null ? job.problem : null,
      restsUntil:
        running?.restsUntil == null
          ? null
          : DateTime.formatIso(DateTime.makeUnsafe(running.restsUntil)),
      read: rows.length,
      handled: rows.filter((row) => row.outcome !== null).length,
      preview:
        job.step === "looking" || job.step === "brought"
          ? null
          : {
              fresh: count("fresh"),
              changed: count("changed"),
              unchanged: count("unchanged"),
              changedHere: count("changed-here", "changed-in-both"),
              blocked: count("number-taken", "unusable-key"),
              elsewhere: count("in-another-project"),
              states: [...states]
                .map(([name, members]) => ({ name, count: members.length }))
                .toSorted((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
              comments: total((row) => row.comments),
              files: total((row) => row.files),
              lost: {
                trash: count("trash"),
                assignees: without("assignee"),
                dueDates: without("dueDate"),
                priorities: without("priority"),
                estimates: without("estimate"),
                cycles: without("cycle"),
                reactions: lost.reduce((sum, one) => sum + one.reactions, 0),
              },
              nextKeys: Object.entries(firstNumbers).map(
                ([prefix, first]) => `${prefix}-${Math.max(first, counters.get(prefix) ?? 0)}`,
              ),
            },
      result:
        job.step !== "brought"
          ? null
          : {
              fresh: count("fresh"),
              changed: count("changed"),
              unchanged: count("unchanged"),
              trash: count("trash"),
              left: rows.flatMap((row, at) => {
                const reason = standings[at]!;
                return reason === "changed-here" ||
                  reason === "changed-in-both" ||
                  reason === "number-taken" ||
                  reason === "unusable-key" ||
                  reason === "in-another-project"
                  ? [{ ...named(row), reason }]
                  : [];
              }),
              files: rows.flatMap((row) =>
                fromJson<ReadonlyArray<UnreadFile>>(row.unread_json).map((file) => ({
                  key: row.key,
                  ...file,
                })),
              ),
              // One with nothing new too, as what Linear holds beyond its limit shows no change, and
              // one that is in Linear's trash since.
              cutShort: rows
                .filter(
                  (row, at) =>
                    row.cut_short === 1 &&
                    (IS_HERE.has(standings[at]!) || row.own_place === "here"),
                )
                .map(named),
            },
      runsGoing: yield* goingRuns(projectId),
      moved,
      goBackTo:
        moved && job.moved_from !== null ? trackerName(yield* decodeBinding(job.moved_from)) : null,
    } satisfies TicketImport;
  }, Effect.mapError(toImportError));

  /** Works on in the background, so closing the page doesn't stop it. */
  const start = Effect.fn("LinearTicketImport.start")(function* (job: JobRow) {
    const run: NonNullable<typeof active> = { projectId: job.project_id, restsUntil: null };
    yield* sql`UPDATE ticket_imports SET problem = NULL WHERE project_id = ${job.project_id}`;
    const work = Effect.gen(function* () {
      const linear = yield* reader(job.account_id, (until) =>
        Effect.andThen(
          Effect.sync(() => {
            run.restsUntil = until;
          }),
          until === null ? still.close : still.open,
        ),
      );
      if (job.step === "looking") yield* look(job, linear);
      else yield* bring(job, linear);
    }).pipe(
      as(job.account_id),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.void;
        const error = Cause.squash(cause);
        const problem = isTrackerError(error)
          ? trackerDetail(error)
          : isImportError(error)
            ? error.detail
            : "Something went wrong on the server.";
        return Effect.logWarning("Bringing tickets over from Linear stopped", { cause }).pipe(
          Effect.andThen(
            sql`UPDATE ticket_imports SET problem = ${problem} WHERE project_id = ${job.project_id}`,
          ),
          Effect.ignore({ log: true }),
        );
      }),
      Effect.ensuring(
        Effect.andThen(
          Effect.sync(() => {
            active = null;
          }),
          still.open,
        ),
      ),
    );
    active = run;
    yield* still.close;
    run.fiber = yield* Effect.forkIn(work, scope);
  });

  const requireIdle = Effect.suspend(() =>
    active === null
      ? Effect.void
      : Effect.fail(refused("Tickets are being brought over already. Wait for that, or stop it.")),
  );
  const requireJob = Effect.fn("LinearTicketImport.requireJob")(function* (
    projectId: ProjectId,
    ...steps: ReadonlyArray<Step>
  ) {
    yield* requireIdle;
    const job = yield* readJob(projectId);
    if (job === undefined || !steps.includes(job.step)) {
      return yield* refused("This has moved on since. Look at the page again.");
    }
    return job;
  });

  const sourcesOf = (accountId: IssueTrackerAccountId | null) =>
    reader(accountId).pipe(
      Effect.flatMap((linear) => linear.projects),
      as(accountId),
      Effect.map(({ workspace, projects: found }) =>
        found.map((project): TicketImportSource => ({
          ...project,
          workspace,
          ...(accountId === null ? {} : { accountId }),
        })),
      ),
    );

  const begin = Effect.fn("LinearTicketImport.begin")(function* (
    projectId: ProjectId,
    sourceId: string,
    accountId: IssueTrackerAccountId | null,
  ) {
    yield* requireIdle;
    if (Option.isNone(yield* projects.getShell(projectId))) {
      return yield* refused("This project was not found.");
    }
    const source = (yield* sourcesOf(accountId)).find((one) => one.id === sourceId);
    if (source === undefined) return yield* refused("Linear no longer has this project.");
    const startedAt = DateTime.formatIso(yield* DateTime.now);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`DELETE FROM ticket_import_tickets WHERE project_id = ${projectId}`;
        yield* sql`
          INSERT INTO ticket_imports (project_id, source_id, source_name, account_id, workspace,
            step, cursor, read_all, first_numbers, problem, started_at, moved_from)
          VALUES (${projectId}, ${source.id}, ${source.name}, ${accountId}, ${source.workspace},
            'looking', NULL, 0, '{}', NULL, ${startedAt}, NULL)
          ON CONFLICT (project_id) DO UPDATE SET source_id = excluded.source_id,
            source_name = excluded.source_name, account_id = excluded.account_id,
            workspace = excluded.workspace, step = excluded.step, cursor = NULL, read_all = 0,
            first_numbers = '{}', problem = NULL, started_at = excluded.started_at
        `;
      }),
    );
    yield* start(yield* requireJob(projectId, "looking"));
  });

  /** The workspace an account's key reaches now, or null when it has none. */
  const workspaceOf = Effect.fn("LinearTicketImport.workspaceOf")(function* (
    accountId: IssueTrackerAccountId | null,
  ) {
    if (!(yield* isConnected(accountId))) return null;
    return yield* reader(accountId).pipe(
      Effect.flatMap((linear) => linear.workspace),
      as(accountId),
      Effect.timeoutOrElse({
        duration: MOVE_TIMEOUT,
        orElse: () => Effect.fail(refused("Linear took too long to answer. Try again later.")),
      }),
    );
  });

  /**
   * The workspace that the project's references to Linear are read in, by the account it has there or
   * had last, or null when that one can't be asked. Of an account in `known` it was just asked, and
   * its key may have been replaced since.
   */
  const usedWorkspace = Effect.fn("LinearTicketImport.usedWorkspace")(function* (
    projectId: ProjectId,
    known: ReadonlyMap<IssueTrackerAccountId | null, string>,
  ) {
    const binding = yield* bindingOf(projectId);
    const accountId =
      (binding?.tracker === LINEAR
        ? binding.accountId
        : (yield* bindings.pastAccounts(projectId, LINEAR))[0]) ?? null;
    return (
      known.get(accountId) ?? (yield* workspaceOf(accountId).pipe(Effect.orElseSucceed(() => null)))
    );
  });
  /** Without a note, they follow to any ticket here with their key. */
  const notedWorkspace = (projectId: ProjectId) =>
    sql<{ readonly workspace: string }>`
      SELECT workspace FROM builtin_issue_workspaces WHERE project_id = ${projectId}
    `.pipe(Effect.map((rows) => rows[0]?.workspace ?? null));
  const noteWorkspace = (projectId: ProjectId, workspace: string) => sql`
    INSERT INTO builtin_issue_workspaces (project_id, workspace)
    VALUES (${projectId}, ${workspace})
    ON CONFLICT (project_id) DO UPDATE SET workspace = excluded.workspace
  `;

  const move = Effect.fn("LinearTicketImport.move")(function* (projectId: ProjectId) {
    const job = yield* requireJob(projectId, "brought");
    const before = (yield* bindingOf(projectId)) ?? null;
    if (before?.tracker === BuiltInIssueTracker.KIND) return;
    const used = (yield* sql<{ readonly prefix: string }>`
      SELECT i.prefix FROM builtin_issues i
      JOIN builtin_issue_sources o ON o.prefix = i.prefix AND o.number = i.number
      WHERE i.project_id = ${projectId}
      GROUP BY i.prefix ORDER BY COUNT(*) DESC, i.prefix
    `).map(({ prefix }) => prefix);
    const readers = fromJson<Readers>(job.readers);
    // Linear may have given out many numbers since each was read: under every prefix with a counter
    // here that its workspaces used, also in an earlier look or by a ticket that didn't come over.
    const from = yield* sql<{ readonly prefix: string; readonly workspace: string }>`
      SELECT n.prefix, n.workspace FROM ticket_import_numbers n
      JOIN builtin_issue_scopes s ON s.prefix = n.prefix
      WHERE n.workspace IN (SELECT value FROM json_each(${toJson(Object.keys(readers))}))
        OR n.workspace IN (
          SELECT o.workspace FROM builtin_issues i
          JOIN builtin_issue_sources o ON o.prefix = i.prefix AND o.number = i.number
          WHERE i.project_id = ${projectId}
        )
      ORDER BY n.prefix, n.workspace
    `;
    const unread = (workspace: string) =>
      refused(
        `The Linear workspace ${workspace} isn't connected, so the numbers it gave out since can't be read. Connect it and look at its project again, or pick V3 Studio in the project's tracker settings.`,
      );
    const known = new Map<IssueTrackerAccountId | null, string>();
    for (const { prefix, workspace } of from) {
      const accountId = readers[workspace];
      if (accountId === undefined || !(yield* isConnected(accountId))) {
        return yield* unread(workspace);
      }
      const linear = yield* reader(accountId);
      const first = yield* Effect.gen(function* () {
        if ((yield* linear.workspace) !== workspace) return yield* unread(workspace);
        return yield* linear.firstFreeNumber(prefix);
      }).pipe(
        as(accountId),
        Effect.timeoutOrElse({
          duration: MOVE_TIMEOUT,
          orElse: () =>
            Effect.fail(
              refused("Linear took too long to say which numbers it gave out. Try again later."),
            ),
        }),
      );
      yield* noteFirstFree(sql, workspace, prefix, first);
      known.set(accountId, workspace);
    }
    // New tickets keep starting with what they started with, when its tickets came over.
    const led = before === null ? [] : issueTrackerBindingScopes(before);
    const [first, ...rest] = [
      ...led.filter((prefix) => used.includes(prefix)),
      ...used.filter((prefix) => !led.includes(prefix)),
    ];
    if (first === undefined) return yield* refused("None of this project's tickets came over.");
    const movedFrom = yield* encodeBinding(before);
    const [noted, reached] = [
      yield* notedWorkspace(projectId),
      yield* usedWorkspace(projectId, known),
    ];
    if (noted !== null && reached !== null && noted !== reached) {
      return yield* refused(
        `The project's Linear account reaches the workspace ${reached} now, and reached ${noted} when its tickets were read. Connect ${noted} there again, or look at the Linear project again to go on with ${reached}.`,
      );
    }
    if (reached !== null) yield* noteWorkspace(projectId, reached);
    yield* sql`UPDATE ticket_imports SET moved_from = ${movedFrom} WHERE project_id = ${projectId}`;
    yield* connections.bindProject({
      projectId,
      binding: {
        tracker: BuiltInIssueTracker.KIND,
        scope: first,
        ...(rest.length === 0
          ? {}
          : { additionalScopes: rest.slice(0, MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES) }),
      },
    });
  });

  const goBack = Effect.fn("LinearTicketImport.goBack")(function* (projectId: ProjectId) {
    const job = yield* readJob(projectId);
    const binding = yield* bindingOf(projectId);
    if (
      job === undefined ||
      job.moved_from === null ||
      binding?.tracker !== BuiltInIssueTracker.KIND
    ) {
      return yield* refused("There is no other tracker to go back to.");
    }
    const before = yield* decodeBinding(job.moved_from);
    // Disconnecting an account forgets what was bound to it, and the next one in its place may be
    // another workspace's.
    if (
      before !== null &&
      !(yield* bindings.pastAccounts(projectId, before.tracker)).includes(before.accountId ?? null)
    ) {
      const name = trackerName(before);
      return yield* refused(
        `The ${name} account this project used was disconnected since. Connect ${name}, then pick it for the project in its tracker settings.`,
      );
    }
    // The account's key may have been replaced by one of another workspace.
    const used = yield* notedWorkspace(projectId);
    if (
      before?.tracker === LINEAR &&
      used !== null &&
      (yield* workspaceOf(before.accountId ?? null)) !== used
    ) {
      return yield* refused(
        `The Linear account this project used reaches another workspace than ${used} now. Connect ${used}, then pick it for the project in its tracker settings.`,
      );
    }
    yield* connections.bindProject({ projectId, binding: before });
    yield* sql`UPDATE ticket_imports SET moved_from = NULL WHERE project_id = ${projectId}`;
  });

  const act = Effect.fn("LinearTicketImport.act")(
    function* ({ projectId, action }: TicketImportActInput) {
      switch (action._tag) {
        case "look":
          yield* begin(projectId, action.sourceId, action.accountId ?? null);
          break;
        case "stop":
          if (active?.projectId === projectId && active.fiber !== undefined) {
            yield* Fiber.interrupt(active.fiber);
          }
          break;
        case "go-on":
          yield* start(yield* requireJob(projectId, "looking", "bringing"));
          break;
        case "bring": {
          const job = yield* requireJob(projectId, "looked");
          yield* sql`UPDATE ticket_imports SET step = 'bringing' WHERE project_id = ${projectId}`;
          yield* start({ ...job, step: "bringing" });
          break;
        }
        case "move":
          yield* move(projectId);
          break;
        case "go-back":
          yield* goBack(projectId);
          break;
      }
      return yield* status(projectId);
    },
    Effect.mapError(toImportError),
    lock.withPermits(1),
  );

  return LinearTicketImport.of({
    sources: Effect.gen(function* () {
      const accounts = [
        null,
        ...(yield* bindings.listAccounts)
          .filter((account) => account.tracker === LINEAR)
          .map((account) => account.accountId),
      ];
      const read = yield* Effect.forEach(accounts, (accountId) =>
        isConnected(accountId).pipe(
          Effect.flatMap((connected) => (connected ? sourcesOf(accountId) : Effect.succeed([]))),
          Effect.map((sources) => ({ sources, problems: [] as string[] })),
          Effect.catch((error) =>
            Effect.succeed({ sources: [], problems: [trackerDetail(error)] }),
          ),
        ),
      );
      const found = read.flatMap((one) => one.sources);
      return {
        // Two accounts of one workspace reach the same projects: the one connected first reads them.
        sources: found
          .filter((source, at) => found.findIndex((other) => other.id === source.id) === at)
          .toSorted((a, b) => a.name.localeCompare(b.name)),
        problems: read.flatMap((one) => one.problems),
      };
    }).pipe(Effect.mapError(toImportError), Effect.withSpan("LinearTicketImport.sources")),
    status,
    act,
    drain: still.await,
  });
});

export const layer = Layer.effect(LinearTicketImport, make);
