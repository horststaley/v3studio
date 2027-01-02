import * as Effect from "effect/Effect";
import * as NodeSqlite from "node:sqlite";

import { ScenarioError } from "../scenarios/shell.ts";
import { clock } from "./demo-dispatcher.ts";

const paragraphs = (first: string, count: number, each: (part: number) => string) =>
  [first, ...Array.from({ length: count }, (_, index) => each(index + 1))].join("\n\n");

/**
 * So long on every phone that the app folds it. Its "Show full message" is the one button in the middle
 * of that chat: a step that presses it has read up part of the way, and not to the top.
 */
const BOOT_REQUEST = paragraphs(
  "Design a clearer boot timeline that remains useful over serial and never hides kernel detail.",
  20,
  (stage) => `Stage ${stage} has a line of its own.`,
);
const BOOT_ANSWER = paragraphs(
  "First light in the boot log.",
  24,
  (part) =>
    `Part ${part}: the kernel names each step in one short line, and the next line waits until the last one is true.`,
);
/** What was said before that request, each with how many minutes ago. */
const BOOT_BEFORE = [
  ["user", "Which steps does the boot log show today?", 60],
  [
    "assistant",
    paragraphs(
      "It shows these, in this order.",
      16,
      (step) => `Step ${step}: a driver says what it found, and how long it took to find it.`,
    ),
    59,
  ],
] as const;
const ORDERS_ANSWER = paragraphs(
  "Here is every open order, oldest first.",
  24,
  (part) =>
    `Order ${part}: two packets of beans and one of peas, packed and waiting for a label since Monday.`,
);

/** Makes two chats longer than a screen, one of them with an open question. The server reads them on its next start. */
export const lengthenChats = (dbPath: string) =>
  Effect.flatMap(clock, (minutesAgo) =>
    Effect.try({
      try: () => {
        const db = new NodeSqlite.DatabaseSync(dbPath, { timeout: 30_000 });
        try {
          const rewrite = db.prepare(
            "UPDATE projection_thread_messages SET text = ? WHERE message_id = ?",
          );
          for (const [id, text] of [
            ["beautiful-boot-request", BOOT_REQUEST],
            ["beautiful-boot-answer", BOOT_ANSWER],
          ] as const) {
            if (rewrite.run(text, id).changes !== 1) throw new Error(`there is no ${id}`);
          }
          const say = db.prepare(
            `INSERT INTO projection_thread_messages (
               message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
          );
          for (const [role, text, minutes] of BOOT_BEFORE) {
            const at = minutesAgo(minutes);
            say.run(`boot-${role}`, "beautiful-boot", "beautiful-boot-turn", role, text, at, at);
          }
          const at = minutesAgo(1509);
          say.run("orders-1", "orders", "orders-turn", "assistant", ORDERS_ANSWER, at, at);
        } finally {
          db.close();
        }
      },
      catch: (cause) => new ScenarioError({ message: `The demo has no long chats: ${cause}` }),
    }),
  );
