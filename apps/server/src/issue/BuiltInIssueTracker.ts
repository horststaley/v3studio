/**
 * V3 Studio's own issue tracker, kept in the server's database. A scope is a key prefix (`GEN`) with
 * its own states, labels and counter; projects may share one, so each issue names its project.
 * Each write and its history row are one transaction. A counter only rises and no issue row is
 * ever deleted, so a key is never given out twice.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueTrackerKind,
  type IssueActor,
  type IssueCapabilities,
  type IssueComment,
  type IssueEvent,
  type IssueEventKind,
  type IssueLabel,
  type IssueLinkedPullRequest,
  type IssueState,
  type IssueViewerPermissions,
  type StandaloneIssueTrackerDescriptor,
} from "@t3tools/contracts/issue";
import {
  IssueTrackerError,
  type IssueProjectFilter,
  type ProjectIssuesApi,
  type StandaloneIssueTrackerApi,
  type TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";
import { IssueWriterRef } from "@t3tools/source-control-core/server/IssueTrackerHost";

import { setupGivenOut } from "./givenOutKeys.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

export const KIND = IssueTrackerKind.make("v3studio");
export const HOST = "v3studio";

/** The one tracker whose tickets can come over here. */
export const LINEAR = IssueTrackerKind.make("linear");
/** Who wrote what came over from Linear: a person there, or one of its apps. */
export const LINEAR_WRITERS = ["linear", "linear-app"] as const;

/** A list for `json_each`, which takes any number of values as one parameter. */
export const jsonList = (values: ReadonlyArray<unknown>): string => JSON.stringify(values);
const URL_PREFIX = "v3studio://tickets/";
/** The first prefix, numbered past the keys Linear still gives out under it. */
const FIRST_SCOPE = { prefix: "GEN", firstNumber: 1000 } as const;
/** Who the app's own sessions are, which is what "opened by me" compares against. */
const OWNER_LOGIN = "owner";
const COMMENTS_PAGE = 100;

const DESCRIPTOR: StandaloneIssueTrackerDescriptor = {
  tracker: KIND,
  displayName: "V3 Studio",
  host: HOST,
  scopeNoun: "prefix",
  scopeNounPlural: "prefixes",
  builtIn: true,
  credential: { label: "None", helpUrl: null },
};

const DEFAULT_STATES: ReadonlyArray<IssueState> = [
  { category: "open", name: "Backlog" },
  { category: "open", name: "Todo" },
  { category: "open", name: "In Progress" },
  { category: "open", name: "In Review" },
  { category: "closed", name: "Done", closeReason: "completed" },
  { category: "closed", name: "Canceled", closeReason: "canceled" },
];

/** One owner's tracker: nobody to assign, nothing to react with, no templates. */
const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: false,
  reactions: false,
  templates: false,
  linkedPullRequests: true,
  events: true,
  search: true,
  projects: true,
};

const EVERYTHING: IssueViewerPermissions = {
  setState: true,
  comment: true,
  edit: true,
  labels: true,
  assignees: false,
};

const KEY = /^([A-Z][A-Z0-9]*)-([1-9][0-9]*)$/;
/** A web address in text, without the punctuation a sentence may end it with. */
export const WEB_URL = /https?:\/\/[^\s<>()"'`]+[^\s<>()"'`.,;:!?]/gi;

const issueUrl = (key: string) => `${URL_PREFIX}${key}`;

/** `v3studio://tickets/GEN-1000`, the address every built-in issue carries. */
export function parseBuiltInIssueUrl(url: URL) {
  if (url.href.slice(0, URL_PREFIX.length).toLowerCase() !== URL_PREFIX) return null;
  // A key is letters, digits and a dash, so nothing in it is escaped.
  const key = url.href.slice(URL_PREFIX.length);
  const match = KEY.exec(key);
  return match === null ? null : { host: HOST, workspace: HOST, scope: match[1]!, key };
}

const fail = (
  operation: string,
  reason: IssueTrackerError["reason"],
  detail: string,
  cause?: unknown,
) =>
  new IssueTrackerError({
    tracker: KIND,
    operation,
    reason,
    detail,
    ...(cause === undefined ? {} : { cause }),
  });

const sqlFailed = (operation: string) => (cause: unknown) =>
  fail(operation, "failed", "The issue database could not be read or written.", cause);

interface WriterColumns {
  readonly actor_kind: string;
  readonly actor_name: string;
  readonly actor_ref: string | null;
}

/** The panel shows the login, and the name beside it: which device, thread or run it was. */
function toActor(row: WriterColumns): IssueActor {
  // A person from Linear is named, as they were there; everyone else is one owner's own things.
  if (row.actor_kind === LINEAR_WRITERS[0] || row.actor_kind === LINEAR_WRITERS[1]) {
    return {
      ...(row.actor_kind === LINEAR_WRITERS[0] ? {} : { isBot: true }),
      login: row.actor_name,
      name: null,
      avatarUrl: null,
    };
  }
  return {
    ...(row.actor_kind === "owner" ? {} : { isBot: true }),
    login: row.actor_kind,
    name: row.actor_name,
    avatarUrl: null,
  };
}

interface IssueRow extends WriterColumns {
  readonly prefix: string;
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly state: string;
  readonly category: string | null;
  readonly close_reason: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly closed_at: string | null;
  readonly comment_count: number;
  readonly labels_json: string;
  readonly project_id: ProjectId | null;
  readonly brought_over: number;
}

const toState = (
  name: string,
  category: string | null,
  closeReason: string | null,
): IssueState => ({
  category: category === "closed" ? "closed" : "open",
  name,
  ...(closeReason === null ? {} : { closeReason }),
});

function toSummary(row: IssueRow): TrackerIssueSummary {
  const key = `${row.prefix}-${row.number}`;
  const labels = (JSON.parse(row.labels_json) as Array<IssueLabel | null>).flatMap((label) =>
    label === null || label.name === null ? [] : [label],
  );
  const closed = row.category === "closed";
  return {
    key,
    displayKey: key,
    title: row.title,
    url: issueUrl(key),
    author: toActor(row),
    state: toState(row.state, row.category, row.close_reason),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: closed ? row.closed_at : null,
    assignees: [],
    labels: labels.toSorted((a, b) => a.name.localeCompare(b.name)),
    commentCount: row.comment_count,
    projectId: row.project_id,
    ...(row.brought_over === 1 ? { broughtOver: true } : {}),
  };
}

interface CommentRow extends WriterColumns {
  readonly id: number;
  readonly body: string;
  readonly created_at: string;
}

const toComment = (row: CommentRow): IssueComment => ({
  id: String(row.id),
  author: toActor(row),
  body: row.body,
  createdAt: row.created_at,
  url: null,
});

/** The newest page of comments, oldest first, and the cursor to the ones before it. */
const newestPage = (rows: ReadonlyArray<CommentRow>) => {
  const shown = rows.slice(-COMMENTS_PAGE);
  return {
    comments: shown.map(toComment),
    nextCursor: rows.length > COMMENTS_PAGE && shown[0] ? String(shown[0].id) : null,
  };
};

interface HistoryRow extends WriterColumns {
  readonly id: number;
  readonly kind: string;
  readonly detail: string | null;
  readonly created_at: string;
}

const EVENT_KINDS: ReadonlySet<string> = new Set<IssueEventKind>([
  "labeled",
  "unlabeled",
  "renamed",
  "state-changed",
]);

/** Comments and body edits are kept too, but the shared vocabulary has no event for them. */
const toEvents = (rows: ReadonlyArray<HistoryRow>): IssueEvent[] =>
  rows.flatMap((row) =>
    EVENT_KINDS.has(row.kind)
      ? [
          {
            id: `h${row.id}`,
            kind: row.kind as IssueEventKind,
            actor: toActor(row),
            createdAt: row.created_at,
            detail: row.detail?.trim() || null,
          },
        ]
      : [],
  );

/** Every pull request named in the issue or its comments, once each, in the order first named. */
function linkedPullRequests(texts: ReadonlyArray<string>): IssueLinkedPullRequest[] {
  const seen = new Map<string, IssueLinkedPullRequest>();
  for (const text of texts) {
    for (const [url] of text.matchAll(WEB_URL)) {
      // Any git host's change request, as the source-control definitions read its address.
      const link = sourceControlDefinitions.parseChangeRequestUrl(url)?.link;
      if (link === undefined) continue;
      const id = `${link.host}/${link.repository}#${link.number}`;
      if (seen.has(id)) continue;
      seen.set(id, {
        repository: link.repository,
        number: link.number,
        title: `${link.repository}#${link.number}`,
        url,
        state: "open",
        isDraft: false,
        closesIssue: false,
      });
    }
  }
  return [...seen.values()];
}

/** The number of `key` within `scope`, or null when the key names no issue under that prefix. */
const keyNumber = (scope: string, key: string) => {
  const match = KEY.exec(key.trim().toUpperCase());
  return match === null || match[1] !== scope ? null : Number(match[2]);
};

const likePattern = (text: string) => `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;

const now = Effect.map(DateTime.now, DateTime.formatIso);

/**
 * Gives issues of no project the one whose binding holds their prefix, when exactly one does.
 * `keys` limits it to those issues, as an import does for a file that names no projects.
 */
export const placeByPrefix = Effect.fn("BuiltInIssueTracker.placeByPrefix")(function* (
  keys?: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  // A database that never had a binding, as a backup's tests open, has no such table.
  const tables = yield* sql`
    SELECT 1 FROM sqlite_master WHERE type = 'table'
      AND name IN ('issue_tracker_bindings', 'projection_projects')
  `;
  if (tables.length < 2) return;
  yield* sql`
    WITH bound AS (
      SELECT b.project_id, UPPER(TRIM(b.scope)) AS prefix
      FROM issue_tracker_bindings b WHERE b.tracker = ${KIND}
      UNION
      SELECT b.project_id, UPPER(TRIM(extra.value))
      FROM issue_tracker_bindings b, json_each(b.additional_scopes) extra WHERE b.tracker = ${KIND}
    ), told AS (
      SELECT prefix, MIN(project_id) AS project_id FROM bound
      WHERE project_id IN (SELECT project_id FROM projection_projects WHERE deleted_at IS NULL)
      GROUP BY prefix HAVING COUNT(*) = 1
    )
    UPDATE builtin_issues
    SET project_id = (SELECT project_id FROM told WHERE told.prefix = builtin_issues.prefix)
    WHERE project_id IS NULL AND prefix IN (SELECT prefix FROM told)
      ${
        keys === undefined
          ? sql``
          : sql`AND prefix || '-' || number IN (SELECT value FROM json_each(${jsonList(keys)}))`
      }
  `;
});

/** A prefix with its counter at `firstNumber` and the starting states, unless it exists. */
export const addScope = Effect.fn("BuiltInIssueTracker.addScope")(function* (
  prefix: string,
  firstNumber: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const at = yield* now;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const inserted = yield* sql<{ readonly prefix: string }>`
        INSERT INTO builtin_issue_scopes (prefix, next_number, created_at)
        VALUES (${prefix}, ${firstNumber}, ${at})
        ON CONFLICT (prefix) DO NOTHING
        RETURNING prefix
      `;
      if (inserted.length === 0) return;
      for (const [position, state] of DEFAULT_STATES.entries()) {
        yield* sql`
          INSERT INTO builtin_issue_states (prefix, name, category, close_reason, position)
          VALUES (${prefix}, ${state.name}, ${state.category}, ${state.closeReason ?? null}, ${position})
        `;
      }
    }),
  );
});

/** The tracker's tables, and the first prefix, made if missing. */
export const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The fork's own tables, kept outside upstream's numbered migrations so a sync never clashes.
  yield* sql`
    CREATE TABLE IF NOT EXISTS builtin_issue_scopes (
      prefix TEXT PRIMARY KEY,
      next_number INTEGER NOT NULL,
      created_at TEXT NOT NULL
    )
  `.pipe(Effect.orDie);
  yield* sql`
    CREATE TABLE IF NOT EXISTS builtin_issue_states (
      prefix TEXT NOT NULL,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      close_reason TEXT,
      position INTEGER NOT NULL,
      PRIMARY KEY (prefix, name)
    )
  `.pipe(Effect.orDie);
  yield* sql`
    CREATE TABLE IF NOT EXISTS builtin_issues (
      prefix TEXT NOT NULL,
      number INTEGER NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      state TEXT NOT NULL,
      actor_kind TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      actor_ref TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      closed_at TEXT,
      project_id TEXT,
      PRIMARY KEY (prefix, number)
    )
  `.pipe(Effect.orDie);
  const issueTable = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(builtin_issues)
  `.pipe(Effect.orDie);
  if (!issueTable.some((column) => column.name === "project_id")) {
    yield* sql
      .withTransaction(
        Effect.andThen(sql`ALTER TABLE builtin_issues ADD COLUMN project_id TEXT`, placeByPrefix()),
      )
      .pipe(Effect.orDie);
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS builtin_issues_project
    ON builtin_issues (project_id, state, updated_at DESC)
  `.pipe(Effect.orDie);
  yield* sql`
    CREATE TABLE IF NOT EXISTS builtin_issue_labels (
      prefix TEXT NOT NULL,
      name TEXT NOT NULL,
      color TEXT,
      PRIMARY KEY (prefix, name)
    )
  `.pipe(Effect.orDie);
  yield* sql`
    CREATE TABLE IF NOT EXISTS builtin_issue_label_links (
      prefix TEXT NOT NULL,
      number INTEGER NOT NULL,
      label TEXT NOT NULL,
      PRIMARY KEY (prefix, number, label)
    )
  `.pipe(Effect.orDie);
  yield* sql`
    CREATE TABLE IF NOT EXISTS builtin_issue_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      prefix TEXT NOT NULL,
      number INTEGER NOT NULL,
      body TEXT NOT NULL,
      actor_kind TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      actor_ref TEXT,
      created_at TEXT NOT NULL
    )
  `.pipe(Effect.orDie);
  yield* sql`
    CREATE INDEX IF NOT EXISTS builtin_issue_comments_issue
    ON builtin_issue_comments (prefix, number, id)
  `.pipe(Effect.orDie);
  yield* sql`
    CREATE TABLE IF NOT EXISTS builtin_issue_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      prefix TEXT NOT NULL,
      number INTEGER NOT NULL,
      kind TEXT NOT NULL,
      detail TEXT,
      actor_kind TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      actor_ref TEXT,
      created_at TEXT NOT NULL
    )
  `.pipe(Effect.orDie);
  yield* sql`
    CREATE INDEX IF NOT EXISTS builtin_issue_history_issue
    ON builtin_issue_history (prefix, number, id)
  `.pipe(Effect.orDie);

  // Where a ticket that came over from another tracker was: its id and every key it had there, and
  // what it held, so that bringing it over again finds it and sees what changed.
  yield* sql`
    CREATE TABLE IF NOT EXISTS builtin_issue_sources (
      prefix TEXT NOT NULL,
      number INTEGER NOT NULL,
      source_id TEXT NOT NULL UNIQUE,
      workspace TEXT NOT NULL,
      keys_json TEXT NOT NULL,
      content TEXT NOT NULL,
      -- The files of it that couldn't be copied, each with its name and why.
      unread_json TEXT NOT NULL,
      PRIMARY KEY (prefix, number)
    )
  `.pipe(Effect.orDie);

  // The Linear workspace a project's references from before it uses this tracker are read in, when
  // tickets came over to it.
  yield* sql`
    CREATE TABLE IF NOT EXISTS builtin_issue_workspaces (
      project_id TEXT PRIMARY KEY,
      workspace TEXT NOT NULL
    )
  `.pipe(Effect.orDie);
  yield* setupGivenOut(sql).pipe(Effect.orDie);
  yield* addScope(FIRST_SCOPE.prefix, FIRST_SCOPE.firstNumber).pipe(Effect.orDie);
});

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* setup;

  const numberOf = (operation: string, scope: string, key: string) => {
    const number = keyNumber(scope, key);
    return number === null
      ? Effect.fail(fail(operation, "not-found", `${key} is not a ${scope} issue.`))
      : Effect.succeed(number);
  };

  const states = (prefix: string) =>
    sql<{ readonly name: string; readonly category: string; readonly close_reason: string | null }>`
      SELECT name, category, close_reason FROM builtin_issue_states
      WHERE prefix = ${prefix}
      ORDER BY position, name
    `.pipe(
      Effect.map((rows) => rows.map((row) => toState(row.name, row.category, row.close_reason))),
    );

  const issueColumns = sql`
    i.prefix, i.number, i.title, i.body, i.state, i.actor_kind, i.actor_name, i.actor_ref,
    i.created_at, i.updated_at, i.closed_at, i.project_id, s.category, s.close_reason,
    (SELECT COUNT(*) FROM builtin_issue_comments c
      WHERE c.prefix = i.prefix AND c.number = i.number) AS comment_count,
    (SELECT json_group_array(json_object('name', l.label, 'color', b.color))
      FROM builtin_issue_label_links l
      LEFT JOIN builtin_issue_labels b ON b.prefix = l.prefix AND b.name = l.label
      WHERE l.prefix = i.prefix AND l.number = i.number) AS labels_json,
    EXISTS (SELECT 1 FROM builtin_issue_sources o
      WHERE o.prefix = i.prefix AND o.number = i.number) AS brought_over
  `;
  const issueFrom = sql`
    builtin_issues i
    LEFT JOIN builtin_issue_states s ON s.prefix = i.prefix AND s.name = i.state
  `;

  const inProjects = (projects: IssueProjectFilter) =>
    "in" in projects
      ? sql`i.project_id = ${projects.in}${
          projects.withoutBroughtOver === true
            ? sql` AND NOT EXISTS (SELECT 1 FROM builtin_issue_sources o
                WHERE o.prefix = i.prefix AND o.number = i.number)`
            : sql``
        }`
      : sql`(i.project_id IS NULL OR i.project_id NOT IN (
          SELECT value FROM json_each(${jsonList(projects.notIn)})
        ))`;

  /** The label and text conditions; a key names its own ticket only, not another prefix's number. */
  const matching = (input: {
    readonly query?: string | undefined;
    readonly labels?: ReadonlyArray<string> | undefined;
  }) => {
    const query = input.query?.trim() ?? "";
    const reference = /^(?:([A-Z][A-Z0-9]*)-|#)?([1-9][0-9]*)$/i.exec(query);
    const named = reference?.[1]?.toUpperCase();
    return [
      ...(input.labels ?? []).map(
        (label) => sql`EXISTS (
          SELECT 1 FROM builtin_issue_label_links l
          WHERE l.prefix = i.prefix AND l.number = i.number AND l.label = ${label}
        )`,
      ),
      ...(query === ""
        ? []
        : [
            sql`(i.title LIKE ${likePattern(query)} ESCAPE '\\' OR i.body LIKE ${likePattern(query)} ESCAPE '\\'${
              reference === null
                ? sql``
                : sql` OR (i.number = ${Number(reference[2])}${
                    named === undefined ? sql`` : sql` AND i.prefix = ${named}`
                  } OR EXISTS (
                    SELECT 1 FROM builtin_issue_sources o, json_each(o.keys_json) old
                    WHERE o.prefix = i.prefix AND o.number = i.number AND old.value = ${query.toUpperCase()}
                  ))`
            })`,
          ]),
    ];
  };

  const readIssue = (operation: string, prefix: string, number: number) =>
    sql<IssueRow>`
      SELECT ${issueColumns} FROM ${issueFrom}
      WHERE i.prefix = ${prefix} AND i.number = ${number}
    `.pipe(
      Effect.mapError(sqlFailed(operation)),
      Effect.flatMap((rows) =>
        rows[0] === undefined
          ? Effect.fail(fail(operation, "not-found", `${prefix}-${number} does not exist.`))
          : Effect.succeed(rows[0]),
      ),
    );

  /** Keeps one change in the issue's history, as the caller it was made for. */
  const remember = Effect.fn("BuiltInIssueTracker.remember")(function* (
    prefix: string,
    number: number,
    kind: string,
    detail: string | null,
  ) {
    const by = yield* IssueWriterRef;
    const at = yield* now;
    yield* sql`
        INSERT INTO builtin_issue_history
          (prefix, number, kind, detail, actor_kind, actor_name, actor_ref, created_at)
        VALUES (${prefix}, ${number}, ${kind}, ${detail}, ${by.kind}, ${by.name}, ${by.ref}, ${at})
      `;
  });

  const touch = (prefix: string, number: number) =>
    Effect.flatMap(
      now,
      (at) =>
        sql`UPDATE builtin_issues SET updated_at = ${at} WHERE prefix = ${prefix} AND number = ${number}`,
    );

  /** Sets the issue's labels to exactly `wanted`, creating any label the prefix lacks. */
  const writeLabels = Effect.fn("BuiltInIssueTracker.writeLabels")(function* (
    prefix: string,
    number: number,
    wanted: ReadonlyArray<string>,
  ) {
    const names = [...new Set(wanted.map((name) => name.trim()).filter((name) => name !== ""))];
    const current = new Set(
      (yield* sql<{ readonly label: string }>`
          SELECT label FROM builtin_issue_label_links WHERE prefix = ${prefix} AND number = ${number}
        `).map((row) => row.label),
    );
    for (const name of names) {
      if (current.has(name)) continue;
      yield* sql`
          INSERT INTO builtin_issue_labels (prefix, name, color) VALUES (${prefix}, ${name}, NULL)
          ON CONFLICT (prefix, name) DO NOTHING
        `;
      yield* sql`
          INSERT INTO builtin_issue_label_links (prefix, number, label)
          VALUES (${prefix}, ${number}, ${name})
        `;
      yield* remember(prefix, number, "labeled", name);
    }
    for (const name of current) {
      if (names.includes(name)) continue;
      yield* sql`
          DELETE FROM builtin_issue_label_links
          WHERE prefix = ${prefix} AND number = ${number} AND label = ${name}
        `;
      yield* remember(prefix, number, "unlabeled", name);
    }
  });

  /**
   * The detail carries the newest comments and each page walks back from there, as the shared
   * pager reads them: a cursor is the id of the oldest comment already shown.
   */
  const commentsPage = (prefix: string, number: number, before: number) =>
    sql<CommentRow>`
      SELECT id, body, actor_kind, actor_name, actor_ref, created_at
      FROM builtin_issue_comments
      WHERE prefix = ${prefix} AND number = ${number} AND id < ${before}
      ORDER BY id DESC
      LIMIT ${COMMENTS_PAGE + 1}
    `.pipe(Effect.map((rows) => newestPage(rows.toReversed())));

  const projectIssues: ProjectIssuesApi = {
    projectOf: Effect.fn("BuiltInIssueTracker.projectOf")(function* (input) {
      const number = yield* numberOf("projectOf", input.scope, input.key);
      return (yield* readIssue("projectOf", input.scope, number)).project_id;
    }),

    scopesOf: Effect.fn("BuiltInIssueTracker.scopesOf")(
      function* (projects) {
        const rows = yield* sql<{ readonly prefix: string }>`
          SELECT DISTINCT i.prefix FROM builtin_issues i
          WHERE ${inProjects(projects)} ORDER BY i.prefix
        `;
        return rows.map((row) => row.prefix);
      },
      Effect.mapError(sqlFailed("scopesOf")),
    ),

    broughtOver: Effect.fn("BuiltInIssueTracker.broughtOver")(
      function* (named) {
        const rows = yield* sql<{
          readonly workspace: string;
          readonly old_key: string;
          readonly prefix: string;
          readonly number: number;
          readonly project_id: ProjectId | null;
        }>`
          SELECT o.workspace, old.value AS old_key, i.prefix, i.number, i.project_id
          FROM builtin_issue_sources o, json_each(o.keys_json) old
          JOIN builtin_issues i ON i.prefix = o.prefix AND i.number = o.number
          WHERE ${sql.and([
            ...(named === undefined ? [] : [sql`old.value = ${named.key.toUpperCase()}`]),
            ...(named?.workspace === undefined
              ? [sql`1 = 1`]
              : [sql`LOWER(o.workspace) = ${named.workspace.toLowerCase()}`]),
            // A reference names no workspace: it is the one its project used.
            ...(named?.projectId === undefined
              ? []
              : [
                  sql`NOT EXISTS (
                    SELECT 1 FROM builtin_issue_workspaces w
                    WHERE w.project_id = ${named.projectId} AND w.workspace <> o.workspace
                  )`,
                ]),
          ])}
          ORDER BY i.prefix, i.number, old.key
        `;
        return rows.map((row) => ({
          workspace: row.workspace,
          oldKey: row.old_key,
          scope: row.prefix,
          key: `${row.prefix}-${row.number}`,
          projectId: row.project_id,
        }));
      },
      Effect.mapError(sqlFailed("broughtOver")),
    ),

    move: Effect.fn("BuiltInIssueTracker.move")(function* (input) {
      const number = yield* numberOf("move", input.scope, input.key);
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const row = yield* readIssue("move", input.scope, number);
            if (row.project_id === input.projectId) return;
            yield* sql`
              UPDATE builtin_issues SET project_id = ${input.projectId}
              WHERE prefix = ${input.scope} AND number = ${number}
            `;
            yield* remember(input.scope, number, "moved", input.projectTitle);
            yield* touch(input.scope, number);
          }),
        )
        .pipe(Effect.catchTags({ SqlError: (error) => Effect.fail(sqlFailed("move")(error)) }));
    }),

    countByState: Effect.fn("BuiltInIssueTracker.countByState")(
      function* (input) {
        const counts = new Map(
          (yield* sql<{ readonly state: string; readonly count: number }>`
            SELECT i.state, COUNT(*) AS count FROM builtin_issues i
            WHERE ${sql.and([inProjects(input.projects), ...matching(input)])}
            GROUP BY i.state
          `).map((row) => [row.state, row.count]),
        );
        // The states of the prefixes these tickets have; one of the same name is one group.
        const known = new Map<string, IssueState>();
        for (const row of yield* sql<{
          readonly name: string;
          readonly category: string;
          readonly close_reason: string | null;
        }>`
          SELECT name, category, close_reason FROM builtin_issue_states
          WHERE prefix IN (
            SELECT i.prefix FROM builtin_issues i WHERE ${inProjects(input.projects)}
          )
          ORDER BY category = 'closed', position, prefix, name
        `) {
          if (!known.has(row.name))
            known.set(row.name, toState(row.name, row.category, row.close_reason));
        }
        if (known.size === 0) {
          for (const { name, category, closeReason } of DEFAULT_STATES)
            known.set(name, toState(name, category, closeReason ?? null));
        }
        for (const name of counts.keys()) {
          if (!known.has(name)) known.set(name, toState(name, null, null));
        }
        return [...known.values()].map((state) => ({ state, count: counts.get(state.name) ?? 0 }));
      },
      Effect.mapError(sqlFailed("countByState")),
    ),

    listInState: Effect.fn("BuiltInIssueTracker.listInState")(
      function* (input) {
        const rows = yield* sql<IssueRow>`
          SELECT ${issueColumns} FROM ${issueFrom}
          WHERE ${sql.and([
            inProjects(input.projects),
            sql`i.state = ${input.state}`,
            ...matching(input),
          ])}
          ORDER BY i.updated_at DESC, i.prefix, i.number DESC
          LIMIT ${input.limit} OFFSET ${input.offset}
        `;
        const keys = rows.map((row) => `${row.prefix}-${row.number}`);
        const comments = yield* sql<{ readonly key: string; readonly body: string }>`
          SELECT c.prefix || '-' || c.number AS key, c.body
          FROM json_each(${jsonList(rows.map((row) => [row.prefix, row.number]))}) wanted
          JOIN builtin_issue_comments c
            ON c.prefix = wanted.value ->> 0 AND c.number = wanted.value ->> 1
          WHERE c.body LIKE '%://%'
          ORDER BY c.id
        `;
        const said = Map.groupBy(comments, (comment) => comment.key);
        return rows.map((row, index) => ({
          ...toSummary(row),
          scope: row.prefix,
          linkedPullRequests: linkedPullRequests([
            row.body,
            ...(said.get(keys[index]!) ?? []).map((comment) => comment.body),
          ]),
        }));
      },
      Effect.mapError(sqlFailed("listInState")),
    ),
  };

  const api: StandaloneIssueTrackerApi = {
    kind: KIND,
    capabilities: CAPABILITIES,
    standalone: DESCRIPTOR,
    projectIssues,
    parseIssueUrl: parseBuiltInIssueUrl,

    probeCredential: () =>
      sql<{
        readonly prefix: string;
      }>`SELECT prefix FROM builtin_issue_scopes ORDER BY prefix`.pipe(
        Effect.mapError(sqlFailed("probeCredential")),
        Effect.map((rows) => ({
          account: "V3 Studio",
          workspace: HOST,
          scopes: rows.map((row) => ({ key: row.prefix, name: row.prefix })),
        })),
      ),

    getViewer: () => Effect.succeed(OWNER_LOGIN),

    listIssues: Effect.fn("BuiltInIssueTracker.listIssues")(function* (input) {
      // Nobody is assigned or mentioned in one owner's tracker.
      if (input.involvement === "assigned" || input.involvement === "mentioned" || input.assignee) {
        return { items: [], nextCursor: null };
      }
      const offset =
        input.cursor !== undefined && /^\d+$/.test(input.cursor) ? Number(input.cursor) : 0;
      if (input.projects === undefined) {
        return yield* fail("listIssues", "failed", "This listing names no project.");
      }
      const conditions = [
        sql`i.prefix = ${input.scope}`,
        inProjects(input.projects),
        ...(input.state === "all"
          ? []
          : [
              input.state === "closed"
                ? sql`s.category = 'closed'`
                : sql`(s.category IS NULL OR s.category <> 'closed')`,
            ]),
        ...(input.involvement === "authored" ? [sql`i.actor_kind = 'owner'`] : []),
        ...matching(input),
      ];
      const order =
        input.sort === "created"
          ? sql`i.created_at DESC, i.number DESC`
          : sql`i.updated_at DESC, i.number DESC`;
      const rows = yield* sql<IssueRow>`
        SELECT ${issueColumns} FROM ${issueFrom}
        WHERE ${sql.and(conditions)}
        ORDER BY ${order}
        LIMIT ${input.limit + 1} OFFSET ${offset}
      `.pipe(Effect.mapError(sqlFailed("listIssues")));
      return {
        items: rows.slice(0, input.limit).map(toSummary),
        nextCursor: rows.length > input.limit ? String(offset + input.limit) : null,
      };
    }),

    getIssueSummaries: Effect.fn("BuiltInIssueTracker.getIssueSummaries")(function* (input) {
      const numbers = input.keys.flatMap((key) => keyNumber(input.scope, key) ?? []);
      if (numbers.length === 0) return [];
      const rows = yield* sql<IssueRow>`
        SELECT ${issueColumns} FROM ${issueFrom}
        WHERE i.prefix = ${input.scope} AND ${sql.in("i.number", numbers)}
      `.pipe(Effect.mapError(sqlFailed("getIssueSummaries")));
      return rows.map(toSummary);
    }),

    getIssue: Effect.fn("BuiltInIssueTracker.getIssue")(function* (input) {
      const number = yield* numberOf("getIssue", input.scope, input.key);
      const row = yield* readIssue("getIssue", input.scope, number);
      const [allStates, history, comments] = yield* Effect.all([
        states(input.scope),
        sql<HistoryRow>`
          SELECT id, kind, detail, actor_kind, actor_name, actor_ref, created_at
          FROM builtin_issue_history
          WHERE prefix = ${input.scope} AND number = ${number}
          ORDER BY id
        `,
        // Every comment, since any of them may name a pull request; the newest page is shown.
        sql<CommentRow>`
          SELECT id, body, actor_kind, actor_name, actor_ref, created_at
          FROM builtin_issue_comments
          WHERE prefix = ${input.scope} AND number = ${number}
          ORDER BY id
        `,
      ]).pipe(Effect.mapError(sqlFailed("getIssue")));
      const page = newestPage(comments);
      return {
        ...toSummary(row),
        body: row.body,
        viewer: OWNER_LOGIN,
        viewerPermissions: EVERYTHING,
        states: allStates,
        comments: page.comments,
        commentsCursor: page.nextCursor,
        events: toEvents(history),
        linkedPullRequests: linkedPullRequests([row.body, ...comments.map((c) => c.body)]),
      };
    }),

    getIssueLink: Effect.fn("BuiltInIssueTracker.getIssueLink")(function* (input) {
      const number = yield* numberOf("getIssueLink", input.scope, input.key);
      const row = yield* readIssue("getIssueLink", input.scope, number);
      const key = `${row.prefix}-${row.number}`;
      return { title: row.title, url: issueUrl(key), displayKey: key };
    }),

    getComments: Effect.fn("BuiltInIssueTracker.getComments")(function* (input) {
      const number = yield* numberOf("getComments", input.scope, input.key);
      const before = /^\d+$/.test(input.cursor) ? Number(input.cursor) : 0;
      return yield* commentsPage(input.scope, number, before).pipe(
        Effect.mapError(sqlFailed("getComments")),
      );
    }),

    create: Effect.fn("BuiltInIssueTracker.create")(function* (input) {
      const by = yield* IssueWriterRef;
      const number = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const at = yield* now;
            const [taken] = yield* sql<{ readonly number: number }>`
              UPDATE builtin_issue_scopes
              SET next_number = MAX(next_number, COALESCE(
                (SELECT MAX(number) FROM builtin_issues WHERE prefix = ${input.scope}), 0) + 1) + 1
              WHERE prefix = ${input.scope}
              RETURNING next_number - 1 AS number
            `;
            const [first] = yield* sql<{ readonly name: string }>`
              SELECT name FROM builtin_issue_states
              WHERE prefix = ${input.scope} AND category = 'open'
              ORDER BY position, name LIMIT 1
            `;
            if (taken === undefined) {
              return yield* fail("create", "not-found", `V3 Studio has no prefix ${input.scope}.`);
            }
            if (first === undefined) {
              return yield* fail(
                "create",
                "not-found",
                `V3 Studio has no open state for ${input.scope}.`,
              );
            }
            yield* sql`
              INSERT INTO builtin_issues (prefix, number, title, body, state, actor_kind,
                actor_name, actor_ref, created_at, updated_at, closed_at, project_id)
              VALUES (${input.scope}, ${taken.number}, ${input.title}, ${input.body},
                ${first.name}, ${by.kind}, ${by.name}, ${by.ref}, ${at}, ${at}, NULL,
                ${input.projectId ?? null})
            `;
            yield* remember(input.scope, taken.number, "created", null);
            yield* writeLabels(input.scope, taken.number, input.labels);
            return taken.number;
          }),
        )
        .pipe(Effect.catchTags({ SqlError: (error) => Effect.fail(sqlFailed("create")(error)) }));
      const key = `${input.scope}-${number}`;
      return { key, displayKey: key, url: issueUrl(key) };
    }),

    comment: Effect.fn("BuiltInIssueTracker.comment")(function* (input) {
      const number = yield* numberOf("comment", input.scope, input.key);
      yield* readIssue("comment", input.scope, number);
      const by = yield* IssueWriterRef;
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const at = yield* now;
            yield* sql`
              INSERT INTO builtin_issue_comments
                (prefix, number, body, actor_kind, actor_name, actor_ref, created_at)
              VALUES (${input.scope}, ${number}, ${input.body}, ${by.kind}, ${by.name}, ${by.ref}, ${at})
            `;
            yield* remember(input.scope, number, "commented", null);
            yield* touch(input.scope, number);
          }),
        )
        .pipe(Effect.mapError(sqlFailed("comment")));
    }),

    update: Effect.fn("BuiltInIssueTracker.update")(function* (input) {
      const number = yield* numberOf("update", input.scope, input.key);
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const row = yield* readIssue("update", input.scope, number);
            if (input.title !== undefined && input.title !== row.title) {
              yield* sql`
                UPDATE builtin_issues SET title = ${input.title}
                WHERE prefix = ${input.scope} AND number = ${number}
              `;
              yield* remember(input.scope, number, "renamed", input.title);
            }
            if (input.body !== undefined && input.body !== row.body) {
              yield* sql`
                UPDATE builtin_issues SET body = ${input.body}
                WHERE prefix = ${input.scope} AND number = ${number}
              `;
              yield* remember(input.scope, number, "edited", null);
            }
            if (input.labels !== undefined) yield* writeLabels(input.scope, number, input.labels);
            yield* touch(input.scope, number);
          }),
        )
        .pipe(Effect.catchTags({ SqlError: (error) => Effect.fail(sqlFailed("update")(error)) }));
    }),

    setState: Effect.fn("BuiltInIssueTracker.setState")(function* (input) {
      const number = yield* numberOf("setState", input.scope, input.key);
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const row = yield* readIssue("setState", input.scope, number);
            if (row.state === input.state) return;
            const wanted = (yield* states(input.scope)).find((state) => state.name === input.state);
            if (wanted === undefined) {
              return yield* fail(
                "setState",
                "failed",
                `${input.scope} has no state named "${input.state}".`,
              );
            }
            const at = yield* now;
            const closedAt =
              wanted.category === "closed"
                ? row.category === "closed"
                  ? row.closed_at
                  : at
                : null;
            yield* sql`
              UPDATE builtin_issues SET state = ${wanted.name}, closed_at = ${closedAt}, updated_at = ${at}
              WHERE prefix = ${input.scope} AND number = ${number}
            `;
            yield* remember(input.scope, number, "state-changed", wanted.name);
          }),
        )
        .pipe(Effect.catchTags({ SqlError: (error) => Effect.fail(sqlFailed("setState")(error)) }));
    }),

    listCandidates: Effect.fn("BuiltInIssueTracker.listCandidates")(
      function* (input) {
        const rows = yield* sql<{ readonly name: string; readonly color: string | null }>`
          SELECT name, color FROM builtin_issue_labels WHERE prefix = ${input.scope} ORDER BY name
        `;
        return {
          labels: rows.map((row) => ({ name: row.name, color: row.color, description: null })),
          assignees: [],
          truncated: false,
          states: yield* states(input.scope),
        };
      },
      Effect.mapError(sqlFailed("listCandidates")),
    ),
  };
  return api;
});
