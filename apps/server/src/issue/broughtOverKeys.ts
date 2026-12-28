import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/**
 * Where a ticket that came over from another tracker was: its id and every key it had there, and
 * what it held, so that bringing it over again finds it and sees what changed.
 */
export const setupSources = (sql: SqlClient.SqlClient) => sql`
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

/**
 * Every key runs keep each of these tickets under, as `issueReference` writes them. A run goes on
 * with the tracker it began with, so one names a ticket in Linear and another the same one here.
 */
export const runKeysOf = (sql: SqlClient.SqlClient, tickets: ReadonlyArray<string>) =>
  sql<{ readonly ticket: string; readonly key: string }>`
    WITH asked AS (SELECT value AS ticket FROM json_each(${JSON.stringify(tickets)})),
    pairs AS (
      SELECT json_array('v3studio', 'v3studio', LOWER(o.prefix), o.prefix || '-' || o.number) AS here,
        json_array('linear', 'linear.app',
          LOWER(SUBSTR(old.value, 1, INSTR(old.value, '-') - 1)), old.value) AS there
      FROM builtin_issue_sources o, json_each(o.keys_json) old
    )
    SELECT ticket, ticket AS key FROM asked
    UNION SELECT here, there FROM pairs WHERE here IN (SELECT ticket FROM asked)
    UNION SELECT there, here FROM pairs WHERE there IN (SELECT ticket FROM asked)
  `.pipe(
    Effect.map((rows) => rows.map(({ ticket, key }) => [ticket, key] as const)),
    Effect.orDie,
  );
