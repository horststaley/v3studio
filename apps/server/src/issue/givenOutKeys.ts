/**
 * The keys Linear gave out, so that no counter here gives one out again: by every ticket read here
 * or in a restored backup, brought over or not, and by what Linear said of its other projects.
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const LINEAR_KEY = /^([A-Z][A-Z0-9]*)-([1-9][0-9]{0,14})$/;

/** The highest number known by prefix and Linear workspace, also without a counter here yet. */
export const setupGivenOut = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS ticket_import_numbers (
    prefix TEXT NOT NULL,
    workspace TEXT NOT NULL,
    highest INTEGER NOT NULL,
    PRIMARY KEY (prefix, workspace)
  )
`;

const noteHighest = Effect.fn("givenOutKeys.noteHighest")(function* (
  sql: SqlClient.SqlClient,
  workspace: string,
  highest: ReadonlyMap<string, number>,
) {
  yield* sql.withTransaction(
    Effect.gen(function* () {
      for (const [prefix, number] of highest) {
        yield* sql`
      INSERT INTO ticket_import_numbers (prefix, workspace, highest)
      VALUES (${prefix}, ${workspace}, ${number})
      ON CONFLICT (prefix, workspace) DO UPDATE SET highest = MAX(highest, excluded.highest)
    `;
      }
      yield* raiseCounters(sql);
    }),
  );
});

/** Moves every counter here to the next thousand with 500 to spare, as `firstFreeNumber` counts. */
export const raiseCounters = (sql: SqlClient.SqlClient) => sql`
  UPDATE builtin_issue_scopes SET next_number = MAX(next_number, COALESCE((
    SELECT (MAX(n.highest) + 1499) / 1000 * 1000 FROM ticket_import_numbers n
    WHERE n.prefix = builtin_issue_scopes.prefix
  ), 0))
`;

/** Counts keys as given out, and keeps every counter here past all that were. */
export const noteGivenOut = (
  sql: SqlClient.SqlClient,
  workspace: string,
  keys: ReadonlyArray<string>,
) => {
  const highest = new Map<string, number>();
  for (const key of keys) {
    const [, prefix, number] = LINEAR_KEY.exec(key) ?? [];
    if (prefix === undefined) continue;
    highest.set(prefix, Math.max(highest.get(prefix) ?? 0, Number(number)));
  }
  return noteHighest(sql, workspace, highest);
};

/** The same for all up to where Linear's `firstFreeNumber` leaves its 500 to spare. */
export const noteFirstFree = (
  sql: SqlClient.SqlClient,
  workspace: string,
  prefix: string,
  first: number,
) => noteHighest(sql, workspace, new Map([[prefix, first - 500]]));
