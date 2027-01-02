import * as Effect from "effect/Effect";
import * as NodeSqlite from "node:sqlite";

import { ScenarioError } from "../scenarios/shell.ts";
import { clock } from "./demo-dispatcher.ts";

const THREAD = "seed-order";
const BULBS = "bulb-order";
const RENEW = "shop-password";

const change = (dbPath: string, make: (db: NodeSqlite.DatabaseSync) => void) =>
  Effect.try({
    try: () => {
      const db = new NodeSqlite.DatabaseSync(dbPath, { timeout: 30_000 });
      try {
        make(db);
      } finally {
        db.close();
      }
    },
    catch: (cause) => new ScenarioError({ message: `The seed order has no card: ${cause}` }),
  });

/** A thread with one message, which the server reads on its next start. */
export const addThread = (
  dbPath: string,
  project: string,
  {
    id,
    title,
    text,
    minutes = 1500,
  }: {
    readonly id: string;
    readonly title: string;
    readonly text: string;
    /** How long ago it was written to. */
    readonly minutes?: number;
  },
) =>
  Effect.flatMap(clock, (minutesAgo) =>
    change(dbPath, (db) => {
      db.prepare(
        `INSERT INTO projection_threads (
           thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
           latest_turn_id, latest_user_message_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'full-access', 'default', ?, ?, ?, ?)`,
      ).run(
        id,
        project,
        title,
        '{"instanceId":"claudeAgent","model":"claude-opus-5-6"}',
        `${id}-turn`,
        minutesAgo(minutes),
        minutesAgo(minutes),
        minutesAgo(minutes - 1),
      );
      db.prepare(
        `INSERT INTO projection_thread_messages (
           message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
         ) VALUES (?, ?, ?, 'user', ?, 0, ?, ?)`,
      ).run(`${id}-0`, id, `${id}-turn`, text, minutesAgo(minutes), minutesAgo(minutes));
    }),
  );

/** Threads in which an agent needs a login: to type somewhere, for a new account, and a new password. */
export const addSeedOrder = Effect.fn("addSeedOrder")(function* (dbPath: string, project: string) {
  yield* addThread(dbPath, project, {
    id: THREAD,
    title: "Order the spring seeds",
    text: "Please order the seeds for spring.",
  });
  // Below the others, whose rows an open Duo's list must have room for.
  yield* addThread(dbPath, project, {
    id: BULBS,
    title: "Order the tulip bulbs",
    text: "Please order the tulip bulbs, from the shop with the red ones.",
    minutes: 1520,
  });
  yield* addThread(dbPath, project, {
    id: RENEW,
    title: "Renew the shop's password",
    text: "The garden shop wants a new password. Please see to it.",
    minutes: 1530,
  });
});

/** Their private cards, the first with a field of each kind. A server that starts closes the cards it finds. */
export const askForLogin = (dbPath: string) =>
  Effect.flatMap(clock, (minutesAgo) =>
    change(dbPath, (db) => {
      const at = minutesAgo(1499);
      const common = {
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 100,
        status: "waiting",
        startedAt: at,
        completedAt: null,
        updatedAt: at,
        type: "secret_request",
        secretStatus: "pending",
      };
      const seeds = {
        threadId: THREAD,
        title: "Sign in to the seed shop",
        label: "Sign in to the seed shop",
        reason: "To order the seeds on your list.",
        url: "https://seeds.example.com/login",
        delivery: "file",
        fields: [
          { name: "username", label: "User name", kind: "username" },
          { name: "password", label: "Password", kind: "password" },
          { name: "code", label: "One-time code", kind: "code" },
          { name: "key", label: "API key", kind: "key", optional: true },
        ],
      };
      const bulbs = {
        threadId: BULBS,
        title: "Bulb shop",
        label: "Bulb shop",
        reason: "The bulb shop takes orders only from an account, and there is none yet.",
        fields: [],
        login: {
          name: "Bulb shop",
          sites: ["bulbs.example.com"],
          userName: "ana@example.com",
          needs: ["password", "setupKey"],
          signIn: { tab: "tab-1", site: "bulbs.example.com" },
        },
      };
      const renew = {
        threadId: RENEW,
        title: "Garden shop",
        label: "Garden shop",
        reason: "The shop asks for a new password at the next sign-in.",
        fields: [],
        login: {
          name: "Garden shop",
          sites: ["shop.example.com"],
          userName: "ana@example.com",
          needs: ["password"],
        },
      };
      const insert = db.prepare(
        `INSERT INTO orchestration_v2_projection_turn_items (
           turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const asked of [seeds, bulbs, renew]) {
        const card = { ...common, ...asked, id: `${asked.threadId}-card` };
        const { id, threadId, ordinal, type, status } = card;
        insert.run(id, threadId, ordinal, type, status, at, JSON.stringify(card));
      }
    }),
  );
