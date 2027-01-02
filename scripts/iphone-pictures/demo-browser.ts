import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeSqlite from "node:sqlite";

import { ScenarioError } from "../scenarios/shell.ts";

/** The container's user can't start Chrome's own sandbox. */
export const BROWSER_ENV = { T3CODE_SERVER_BROWSER_SANDBOX: "0" };

/**
 * Has garden's dispatcher open a page of a site it may reach in the browser of its chat, and marks
 * that dispatcher as looked after for as long as the scope is open, as the loop's watcher does.
 */
export const startBrowser = Effect.fn("startBrowser")(function* (
  dbPath: string,
  start: (
    workflow: string,
    input: unknown,
    key: string,
  ) => Effect.Effect<unknown, ScenarioError, ChildProcessSpawner.ChildProcessSpawner>,
  garden: string,
) {
  const look = Effect.flatMap(Clock.currentTimeMillis, (looked) =>
    Effect.try({
      try: () => {
        const db = new NodeSqlite.DatabaseSync(dbPath, { timeout: 30_000 });
        try {
          db.prepare(
            `INSERT OR REPLACE INTO workflow_store (key, value_json, updated_at)
             VALUES ('loop/dispatcher/garden/watched/', json_object('project', ?, 'looked', ?), ?)`,
          ).run(garden, looked, "2026-01-01T00:00:00.000Z");
        } finally {
          db.close();
        }
      },
      catch: (cause) =>
        new ScenarioError({ message: `Nobody looks after the dispatcher: ${String(cause)}` }),
    }),
  );
  yield* look;
  yield* look.pipe(Effect.ignore, Effect.repeat(Schedule.spaced("1 minute")), Effect.forkScoped);
  yield* start("demo-browser", { kind: "garden", project: garden }, "browser");
});
