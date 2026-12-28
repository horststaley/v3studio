import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const setupSources = Effect.fn("setupSources")(function* (sql: SqlClient.SqlClient) {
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
  `;
  // The Linear workspace a project's references from before it uses this tracker are read in, when
  // tickets came over to it.
  yield* sql`
    CREATE TABLE IF NOT EXISTS builtin_issue_workspaces (
      project_id TEXT PRIMARY KEY,
      workspace TEXT NOT NULL
    )
  `;
}, Effect.orDie);

/** One of the keys runs keep a ticket under, and the Linear workspace it is read in, if any. */
export type RunKey = readonly [ticket: string, key: string, workspace: string | null];

/**
 * Every key runs keep each of these tickets under, as `issueReference` writes them. A run goes on
 * with the tracker it began with, so one names a ticket in Linear and another the same one here.
 * A key with a workspace isn't for a run whose project is noted to have used another.
 */
export const runKeysOf = (
  sql: SqlClient.SqlClient,
  tickets: ReadonlyArray<readonly [key: string, projectId: string | null]>,
) =>
  sql<{ readonly ticket: string; readonly key: string; readonly workspace: string | null }>`
    WITH asked AS (
      SELECT value ->> 0 AS ticket, value ->> 1 AS project_id
      FROM json_each(${JSON.stringify(tickets)})
    ), pairs AS (
      SELECT o.workspace,
        json_array('v3studio', 'v3studio', LOWER(o.prefix), o.prefix || '-' || o.number) AS here,
        json_array('linear', 'linear.app',
          LOWER(SUBSTR(old.value, 1, INSTR(old.value, '-') - 1)), old.value) AS there
      FROM builtin_issue_sources o, json_each(o.keys_json) old
    )
    SELECT ticket, ticket AS key, NULL AS workspace FROM asked
    UNION
    SELECT a.ticket, p.there, p.workspace FROM asked a JOIN pairs p ON p.here = a.ticket
    UNION
    SELECT a.ticket, p.here, NULL FROM asked a JOIN pairs p ON p.there = a.ticket
    WHERE NOT EXISTS (
      SELECT 1 FROM builtin_issue_workspaces w
      WHERE w.project_id = a.project_id AND w.workspace <> p.workspace
    )
  `.pipe(
    Effect.map((rows) => rows.map((row): RunKey => [row.ticket, row.key, row.workspace])),
    Effect.orDie,
  );
