/**
 * The keys Linear gave out, so that no counter here gives one out again: by every ticket read here,
 * brought over or not, and by what Linear said of its projects that weren't read.
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const LINEAR_KEY = /^([A-Z][A-Z0-9]*)-([1-9][0-9]{0,14})$/;

/** The highest number known under each prefix, also one that has no counter here yet. */
export const setupGivenOut = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS ticket_import_numbers (
    prefix TEXT PRIMARY KEY,
    highest INTEGER NOT NULL
  )
`;

const noteHighest = Effect.fn("givenOutKeys.noteHighest")(function* (
  sql: SqlClient.SqlClient,
  highest: ReadonlyMap<string, number>,
) {
  for (const [prefix, number] of highest) {
    yield* sql`
      INSERT INTO ticket_import_numbers (prefix, highest) VALUES (${prefix}, ${number})
      ON CONFLICT (prefix) DO UPDATE SET highest = MAX(highest, excluded.highest)
    `;
  }
  // The next thousand with 500 to spare, as `firstFreeNumber` counts. Never lower than it was.
  yield* sql`
    UPDATE builtin_issue_scopes SET next_number = MAX(next_number, COALESCE((
      SELECT (n.highest + 1499) / 1000 * 1000 FROM ticket_import_numbers n
      WHERE n.prefix = builtin_issue_scopes.prefix
    ), 0))
  `;
});

/** Counts keys as given out, and keeps every counter here past all that were. */
export const noteGivenOut = (sql: SqlClient.SqlClient, keys: ReadonlyArray<string>) => {
  const highest = new Map<string, number>();
  for (const key of keys) {
    const [, prefix, number] = LINEAR_KEY.exec(key) ?? [];
    if (prefix === undefined) continue;
    highest.set(prefix, Math.max(highest.get(prefix) ?? 0, Number(number)));
  }
  return noteHighest(sql, highest);
};

/** The same for all up to where Linear's `firstFreeNumber` leaves its 500 to spare. */
export const noteFirstFree = (sql: SqlClient.SqlClient, prefix: string, first: number) =>
  noteHighest(sql, new Map([[prefix, first - 500]]));

/** The same for every key a ticket that is here had in Linear, as after a restore. */
export const noteBroughtOver = (sql: SqlClient.SqlClient) =>
  sql<{ readonly key: string }>`
    SELECT old.value AS key FROM builtin_issue_sources o, json_each(o.keys_json) old
  `.pipe(
    Effect.flatMap((rows) =>
      noteGivenOut(
        sql,
        rows.map(({ key }) => key),
      ),
    ),
  );
