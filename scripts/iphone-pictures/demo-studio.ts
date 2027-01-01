import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as NodeSqlite from "node:sqlite";

import { ScenarioError } from "../scenarios/shell.ts";
import { clock, type MinutesAgo } from "./demo-dispatcher.ts";

export const STUDIO_CHAT = "studio-chat";
const CHANGE = "studio-change-tags";
const TITLE = "Hide threads with certain tags";
const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** The Studio chat, which the server reads on its next start, as it does the demo threads. */
export const addStudio = (
  db: NodeSqlite.DatabaseSync,
  project: string,
  minutesAgo: MinutesAgo,
  environmentId: string,
) => {
  const turn = `${STUDIO_CHAT}-turn`;
  db.prepare(
    `INSERT INTO projection_threads (
       thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
       latest_turn_id, latest_user_message_at, created_at, updated_at
     ) VALUES (?, ?, 'Studio', ?, 'full-access', 'default', ?, ?, ?, ?)`,
  ).run(
    STUDIO_CHAT,
    project,
    '{"instanceId":"claudeAgent","model":"claude-opus-5-6"}',
    turn,
    minutesAgo(1470),
    minutesAgo(1480),
    minutesAgo(1469),
  );
  const message = db.prepare(
    `INSERT INTO projection_thread_messages (
       message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
  );
  for (const [index, [role, text, minutes]] of (
    [
      ["user", "Who reviews Garden?", 1475],
      [
        "assistant",
        `Two reviewers, one after the other: Kimi K3.1 Pro, then DeepSeek V4.1 Flash. You can read them in [Reviewers](/settings/workflows?machine=${environmentId}&entry=garden).`,
        1474,
      ],
      [
        "user",
        "Hide threads with the tag backlog. And three rounds are enough for Garden, with three days for my answers.",
        1470,
      ],
      [
        "assistant",
        "Threads with that tag are hidden now. The change for Garden waits for your Yes on the card.",
        1469,
      ],
    ] as const
  ).entries()) {
    const at = minutesAgo(minutes);
    message.run(`${STUDIO_CHAT}-${index}`, STUDIO_CHAT, turn, role, text, at, at);
  }
};

/** Gives that chat its role, which a thread from that table has none of, and a change it made. */
export const giveStudio = (dbPath: string, environmentId: string) =>
  Effect.flatMap(clock, (minutesAgo) =>
    Effect.try({
      try: () => {
        const db = new NodeSqlite.DatabaseSync(dbPath, { timeout: 30_000 });
        try {
          // All or nothing: the server may still be reading the chat, and then this is tried again.
          db.exec("BEGIN IMMEDIATE");
          const at = minutesAgo(1469);
          const { changes } = db
            .prepare(
              `UPDATE orchestration_v2_projection_threads SET payload_json = json_set(
                 payload_json, '$.workflowRun', json(?)
               ) WHERE thread_id = ?`,
            )
            .run(
              json({
                environmentId,
                runId: "demo-studio",
                workflow: "loop-studio",
                step: "chat",
                role: "studio",
              }),
              STUDIO_CHAT,
            );
          if (changes !== 1) throw new Error("it isn't there");
          db.prepare(
            `INSERT OR REPLACE INTO workflow_store (key, value_json, updated_at)
             VALUES ('engine/studio/thread', ?, ?)`,
          ).run(json(STUDIO_CHAT), at);
          db.prepare(
            `INSERT INTO studio_changes (
               id, target_json, title, before_json, after_json, before_text, after_text,
               changed_at
             ) VALUES (?, '{"kind":"app","key":"hideTaggedThreads"}', ?, 'false', 'true',
               'Off', 'On', ?)`,
          ).run(CHANGE, TITLE, at);
          // Between the owner's last message and the answer to it.
          const { ordinal, run } = db
            .prepare(
              `SELECT ordinal, run_id AS run FROM orchestration_v2_projection_turn_items
               WHERE thread_id = ? ORDER BY ordinal DESC LIMIT 1`,
            )
            .get(STUDIO_CHAT) as { ordinal: number; run: string | null };
          db.prepare(
            `UPDATE orchestration_v2_projection_turn_items
             SET ordinal = ordinal + 1, payload_json = json_set(payload_json, '$.ordinal', ordinal + 1)
             WHERE thread_id = ? AND ordinal = ?`,
          ).run(STUDIO_CHAT, ordinal);
          const call = {
            id: `${CHANGE}-call`,
            threadId: STUDIO_CHAT,
            runId: run,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: null,
            startedAt: at,
            completedAt: at,
            updatedAt: at,
            type: "dynamic_tool",
            toolName: "mcp__t3-code__t3_studio",
            input: { action: "change", setting: "hideTaggedThreads", value: true },
            output: { text: "Changed.", studioChangeId: CHANGE },
          };
          db.prepare(
            `INSERT INTO orchestration_v2_projection_turn_items (
               turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(call.id, STUDIO_CHAT, run, ordinal, call.type, call.status, at, json(call));
          db.exec("COMMIT");
        } finally {
          db.close();
        }
      },
      catch: (cause) => new ScenarioError({ message: `The Studio chat isn't whole: ${cause}` }),
    }),
  ).pipe(Effect.retry({ times: 30, schedule: Schedule.spaced("1 second") }));
