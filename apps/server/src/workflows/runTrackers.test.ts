import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { runTrackersSince } from "./runTrackers.ts";

describe("runTrackersSince", () => {
  it.effect("holds a ticket's run, and what it invoked, to when it began, and no other run", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const run = (id: string, at: string, parent: string | null, subject: string | null) => sql`
        INSERT INTO workflow_runs (run_id, workflow, version, engine_tag, idempotency_key, title,
          status, started_at, updated_at, parent_run_id, subject_kind)
        VALUES (${id}, 'w', 1, 't', ${id}, ${id}, 'running', ${at}, ${at}, ${parent}, ${subject})
      `;
      yield* run("dispatcher", "2026-01-01", null, null);
      yield* run("ticket", "2026-02-01", "dispatcher", "issue");
      yield* run("review", "2026-03-01", "ticket", "pullRequest");
      yield* run("part", "2026-04-01", "review", "issue");
      yield* run("opened", "2026-05-01", null, null);
      yield* sql`
        INSERT INTO workflow_run_references (run_id, origin, kind, key, address_json, title, steps_json, noted_at)
        VALUES ('opened', 'trigger', 'issue', 'k', '{}', '', '[]', '2026-05-01'),
          ('dispatcher', 'step', 'issue', 'k', '{}', '', '[]', '2026-05-01')
      `;
      const since = (id: string) => runTrackersSince(sql, id);
      assert.isNull(yield* since("dispatcher"));
      assert.strictEqual(yield* since("ticket"), "2026-02-01");
      assert.strictEqual(yield* since("review"), "2026-02-01");
      assert.strictEqual(yield* since("part"), "2026-02-01");
      assert.strictEqual(yield* since("opened"), "2026-05-01");
      assert.isNull(yield* since("from another server"));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
