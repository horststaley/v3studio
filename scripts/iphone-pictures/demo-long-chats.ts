import * as Effect from "effect/Effect";
import * as NodeSqlite from "node:sqlite";

import { ScenarioError } from "../scenarios/shell.ts";
import { clock } from "./demo-dispatcher.ts";

const paragraphs = (first: string, each: (part: number) => string) =>
  [first, ...Array.from({ length: 24 }, (_, index) => each(index + 1))].join("\n\n");

/** So long that the app folds it behind "Show full message", which stands at the top of its chat. */
const BOOT_REQUEST = [
  "Design a clearer boot timeline that remains useful over serial and never hides kernel detail.",
  ...Array.from(
    { length: 10 },
    (_, index) => `${index + 1}. Stage ${index + 1} has a line of its own.`,
  ),
].join("\n");
const BOOT_ANSWER = paragraphs(
  "First light in the boot log.",
  (part) =>
    `Part ${part}: the kernel names each step in one short line, and the next line waits until the last one is true.`,
);
const ORDERS_ANSWER = paragraphs(
  "Here is every open order, oldest first.",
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
          const at = minutesAgo(1509);
          db.prepare(
            `INSERT INTO projection_thread_messages (
               message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
             ) VALUES ('orders-1', 'orders', 'orders-turn', 'assistant', ?, 0, ?, ?)`,
          ).run(ORDERS_ANSWER, at, at);
        } finally {
          db.close();
        }
      },
      catch: (cause) => new ScenarioError({ message: `The demo has no long chats: ${cause}` }),
    }),
  );
