import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as NodeSqlite from "node:sqlite";

import { SHOWCASE_THREADS } from "../mobile-showcase-environment.ts";
import { ScenarioError } from "../scenarios/shell.ts";

const CHATS = [
  { id: SHOWCASE_THREADS[0].id, earlier: 0, asked: true },
  // Its news answers nothing that the owner asked.
  { id: "garden-dispatcher", earlier: 1, asked: false },
] as const;
/** The chats with an answer to read. */
export const ANSWERED_CHATS = CHATS.map(({ id }) => id);

interface Said {
  readonly itemId: string;
  readonly text: string;
  readonly at: string;
  readonly askItemId: string | null;
}

const note = (db: NodeSqlite.DatabaseSync, visitedAt: string) => {
  const answers = db.prepare(
    `SELECT turn_item_id AS itemId, json_extract(payload_json, '$.text') AS text,
       json_extract(payload_json, '$.completedAt') AS at,
       (SELECT asked.turn_item_id FROM orchestration_v2_projection_turn_items asked
        WHERE asked.thread_id = said.thread_id AND asked.type = 'user_message'
          AND asked.ordinal < said.ordinal ORDER BY asked.ordinal DESC LIMIT 1) AS askItemId
     FROM orchestration_v2_projection_turn_items said
     WHERE thread_id = ? AND type = 'assistant_message' ORDER BY ordinal DESC`,
  );
  const write = db.prepare(
    `UPDATE orchestration_v2_projection_threads SET payload_json = json_set(
       payload_json, '$.unreadAnswer', json(?), '$.lastVisitedAt', ?
     ) WHERE thread_id = ?`,
  );
  for (const { id, earlier, asked } of CHATS) {
    const [last, ...before] = answers.all(id) as unknown as ReadonlyArray<Said>;
    if (last === undefined) throw new Error(`there is no answer in ${id}`);
    const answer = {
      // What the server took over from the older tables names no run.
      runId: `demo:${id}`,
      itemId: last.itemId,
      askItemId: asked ? last.askItemId : null,
      text: last.text
        .replaceAll(/\*\*|^- /gm, "")
        .replaceAll(/\s+/g, " ")
        .slice(0, 240),
      completedAt: last.at,
      earlier: before.slice(0, earlier).map(({ at }) => at),
    };
    write.run(JSON.stringify(answer), visitedAt, id);
  }
};

/**
 * Makes the last answer in those chats unread, also after the walk read it, or read. No agent runs here,
 * and a server counts nothing as unread that it finds on its first start. It tells the phones with the
 * next change to a chat.
 */
export const setAnswers = (dbPath: string, state: "unread" | "read") =>
  Effect.try({
    try: () => {
      const db = new NodeSqlite.DatabaseSync(dbPath, { timeout: 30_000 });
      try {
        note(db, `${state === "unread" ? 2026 : 2100}-01-01T00:00:00.000Z`);
      } finally {
        db.close();
      }
    },
    catch: (cause) =>
      new ScenarioError({ message: `The demo has no unread answers: ${String(cause)}` }),
  }).pipe(Effect.retry({ times: 30, schedule: Schedule.spaced("1 second") }));
