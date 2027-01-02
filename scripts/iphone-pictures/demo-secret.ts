import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as NodeSqlite from "node:sqlite";

import { ScenarioError } from "../scenarios/shell.ts";
import { clock } from "./demo-dispatcher.ts";
import { connect } from "./demo-linear.ts";

const THREAD = "seed-order";
const MODEL = { instanceId: "claudeAgent", model: "claude-opus-5-6" };

/** Logins that agents ask the owner to save: for a new account, and for one that is there already. */
const TO_SAVE = [
  {
    thread: "bulb-order",
    title: "Order the tulip bulbs",
    text: "Please order the tulip bulbs, from the shop with the red ones.",
    reason: "The bulb shop takes orders only from an account, and there is none yet.",
    login: {
      name: "Bulb shop",
      sites: ["bulbs.example.com"],
      userName: "ana@example.com",
      needs: ["password", "setupKey"],
      signIn: { tab: "tab-1", site: "bulbs.example.com" },
    },
  },
  {
    thread: "shop-password",
    title: "Renew the shop's password",
    text: "The garden shop wants a new password. Please see to it.",
    reason: "The shop asks for a new password at the next sign-in.",
    login: {
      name: "Garden shop",
      sites: ["shop.example.com"],
      userName: "ana@example.com",
      needs: ["password"],
    },
  },
];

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
        JSON.stringify(MODEL),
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

/** A thread in which an agent needs a login. */
export const addSeedOrder = (dbPath: string, project: string) =>
  addThread(dbPath, project, {
    id: THREAD,
    title: "Order the spring seeds",
    text: "Please order the seeds for spring.",
  });

/** Its private card, with a field of each kind. A server that starts closes the cards it finds. */
export const askForLogin = (dbPath: string) =>
  Effect.flatMap(clock, (minutesAgo) =>
    change(dbPath, (db) => {
      const at = minutesAgo(1499);
      const card = {
        id: `${THREAD}-card`,
        threadId: THREAD,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 100,
        status: "waiting",
        title: "Sign in to the seed shop",
        startedAt: at,
        completedAt: null,
        updatedAt: at,
        type: "secret_request",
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
        secretStatus: "pending",
      };
      db.prepare(
        `INSERT INTO orchestration_v2_projection_turn_items (
           turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(card.id, THREAD, card.ordinal, card.type, card.status, at, JSON.stringify(card));
    }),
  );

/** Minutes: older than every other thread, whose rows an open Duo's list must have room for. */
const BELOW = 1520;

/** The threads of `TO_SAVE`. */
export const addLoginThreads = (dbPath: string, project: string) =>
  Effect.forEach(TO_SAVE, ({ thread: id, title, text }, index) =>
    addThread(dbPath, project, { id, title, text, minutes: BELOW + index }),
  );

/**
 * Their cards, each in a turn that waits for it as an agent's does, so "Needs you" lists them too.
 * They come last there: below the questions that `askedLast` puts a day ahead.
 */
export const askToSave = (dbPath: string) =>
  Effect.flatMap(clock, (minutesAgo) =>
    change(dbPath, (db) => {
      const at = minutesAgo(-2 * 24 * 60);
      const turn = db.prepare(
        `INSERT INTO orchestration_v2_projection_runs (
           run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const item = db.prepare(
        `INSERT INTO orchestration_v2_projection_turn_items (
           turn_item_id, thread_id, run_id, node_id, ordinal, type, status, updated_at, payload_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const [index, { thread: threadId, reason, login }] of TO_SAVE.entries()) {
        // A thread stands in Chats where its last turn began.
        const began = minutesAgo(BELOW + index);
        const run = {
          id: `${threadId}-run`,
          threadId,
          ordinal: 1,
          providerInstanceId: MODEL.instanceId,
          modelSelection: MODEL,
          providerThreadId: null,
          userMessageId: `${threadId}-0`,
          rootNodeId: `${threadId}-node`,
          activeAttemptId: null,
          status: "running",
          requestedAt: began,
          startedAt: began,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        };
        const { id, ordinal, providerInstanceId: provider, rootNodeId, status } = run;
        turn.run(id, threadId, ordinal, provider, provider, status, began, JSON.stringify(run));
        const card = {
          id: `${threadId}-card`,
          threadId,
          runId: id,
          nodeId: rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 100,
          status: "waiting",
          title: login.name,
          startedAt: at,
          completedAt: null,
          updatedAt: at,
          type: "secret_request",
          label: login.name,
          reason,
          login,
          secretStatus: "pending",
        };
        item.run(
          card.id,
          threadId,
          id,
          rootNodeId,
          card.ordinal,
          card.type,
          card.status,
          at,
          JSON.stringify(card),
        );
      }
    }),
  );

/** Declines them as the owner would, so that no thread waits. Those declined before stay so. */
export const declineToSave = Effect.fn("declineToSave")(function* (baseDir: string, port: number) {
  const client = yield* connect(baseDir, port);
  yield* Effect.forEach(TO_SAVE, ({ thread }) =>
    client["secrets.answerRequest"]({
      threadId: ThreadId.make(thread),
      turnItemId: TurnItemId.make(`${thread}-card`),
      answer: { type: "decline" },
    }).pipe(
      Effect.catchIf(
        (error) => error._tag === "SecretRequestError" && error.reason === "already_answered",
        () => Effect.void,
      ),
    ),
  );
}, Effect.scoped);
