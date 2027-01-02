import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { SHOWCASE_PROJECTS, seedShowcaseEnvironment } from "../mobile-showcase-environment.ts";
import { issuePairingCredential, waitForPort } from "../mobile-showcase.ts";
import { run, ScenarioError } from "../scenarios/shell.ts";
import { ANSWERED_CHATS, setAnswers } from "./demo-answers.ts";
import { startLinear } from "./demo-linear.ts";
import { startLogins } from "./demo-logins.ts";
import { adviseOn, askedLast, encodeJson, placeLoop, serverSettings } from "./demo-loop.ts";
import { giveChat, startWork } from "./demo-dispatcher.ts";
import { lengthenChats } from "./demo-long-chats.ts";
import { addSeedOrder, addThread, askForLogin } from "./demo-secret.ts";
import { waterTicket } from "./demo-tickets.ts";

export interface Demo {
  readonly address: string;
  /** A new one-time code; its failure never says what the command printed. */
  readonly pairingCode: Effect.Effect<string, ScenarioError>;
  /**
   * Asks the question that the walk answers; each key asks it once. It takes back one that still waits,
   * as after a missed step: with two, the next card after the one would be the other. The answers that
   * were read are unread again too. On the last pages, which show an empty list, they are read.
   */
  readonly askMerge: (
    key: string,
  ) => Effect.Effect<unknown, ScenarioError, ChildProcessSpawner.ChildProcessSpawner>;
  /** Takes back every question, so that nothing waits. */
  readonly withdrawAll: Effect.Effect<void, ScenarioError, ChildProcessSpawner.ChildProcessSpawner>;
  /** Brings back the logins that the walk deleted, and the answers that it read. */
  readonly refillLogins: Effect.Effect<void>;
}

/** What the loop names the demo's merge question about this pull request: by its made-up commit. */
const mergeOf = (pull: number) => `merge/${String(pull).repeat(20)}`;

const decodeQuestions = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ runId: Schema.String, name: Schema.String }))),
);

/**
 * A server with made-up projects, threads and tickets, a dispatcher with its background runs, and
 * questions waiting, until the scope closes.
 */
export const startDemo = Effect.fn("startDemo")(
  function* (port: number) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "iphone-pictures-demo-" });
    const workspace = path.join(baseDir, "workspace", SHOWCASE_PROJECTS[0].directory);
    for (const folder of ["workflows", "userdata"]) {
      yield* fs.makeDirectory(path.join(baseDir, folder));
    }
    yield* fs.makeDirectory(workspace, { recursive: true });
    yield* fs.writeFileString(
      path.join(baseDir, "userdata", "settings.json"),
      yield* encodeJson(yield* serverSettings),
    );

    const linear = yield* startLinear(baseDir);
    const loginStore = yield* startLogins(baseDir);
    const cli = (...args: ReadonlyArray<string>) => ["apps/server/src/bin.ts", ...args];
    const serve = spawner
      .spawn(
        ChildProcess.make(
          "node",
          cli("serve", "--host", "127.0.0.1", "--port", String(port), "--base-dir", baseDir).concat(
            ["--no-browser", "--log-level", "error", workspace],
          ),
          // It prints a pairing code to stdout.
          {
            stdin: "ignore",
            stdout: "ignore",
            stderr: "inherit",
            env: { ...linear.env, T3CODE_LOGIN_STORE: loginStore.socketPath },
            extendEnv: true,
          },
        ),
      )
      .pipe(
        Effect.andThen(
          Effect.tryPromise({
            try: () => waitForPort(port, "The demo server"),
            catch: (cause) => new ScenarioError({ message: String(cause) }),
          }),
        ),
      );
    const start = (workflow: string, input: unknown, key: string) =>
      encodeJson(input).pipe(
        Effect.flatMap((json) =>
          run(
            "node",
            cli("workflow", "start", workflow, "--input", json).concat([
              "--key",
              key,
              "--base-dir",
              baseDir,
            ]),
            // The server's port opens a little before its commands find it; a key starts only once.
          ).pipe(Effect.retry({ times: 30, schedule: Schedule.spaced("1 second") })),
        ),
        Effect.mapError((error) => new ScenarioError({ message: String(error) })),
      );

    // The server makes its database on its first start and reads the threads put there on its next.
    const { dbPath } = yield* serve.pipe(
      Effect.andThen(
        Effect.tryPromise({
          try: () => seedShowcaseEnvironment({ baseDir }),
          catch: (cause) =>
            new ScenarioError({ message: `The demo server has no threads: ${String(cause)}` }),
        }),
      ),
      Effect.scoped,
    );
    const { garden, workshop, attic, greenhouse } = yield* placeLoop(baseDir, dbPath, (...args) =>
      run("node", cli(...args)).pipe(Effect.map(({ stdout }) => stdout)),
    );
    const ask = (kind: string, key: string, ticket?: object) =>
      start("demo-ticket", { kind, project: kind === "naming" ? greenhouse : garden, ticket }, key);
    yield* addSeedOrder(dbPath, garden);
    yield* addThread(dbPath, garden, {
      id: "orders",
      title: "Sort the open orders",
      text: "Please go through the shop's open orders and tell me what is late.",
      // Below the seed order, which an open Duo's list has no room for further down.
      minutes: 1510,
    });
    yield* lengthenChats(dbPath);
    yield* serve;
    yield* askForLogin(dbPath);
    yield* linear.bringOver(port);
    // First, so they stand below what the other pictures look for.
    yield* start("demo-site", { kind: "ssh", project: garden }, "site-ssh");
    for (const kind of ["done", "going", "card"]) {
      yield* start("demo-paid", { kind, project: garden }, `paid-${kind}`);
    }
    // "Set up a project" as it stands for each: done, under way, unfinished, and asking.
    for (const [kind, name, project] of [
      ["ready", "Workshop", workshop],
      ["going", "React", SHOWCASE_PROJECTS[1].id],
      ["half", "Attic", attic],
      ["asks", "Linux", SHOWCASE_PROJECTS[2].id],
    ] as const) {
      yield* start("loop-project-setup", { project, choices: {}, demo: { name, kind } }, kind);
    }
    for (const kind of ["late", "paused", "prove", "spec", "signed", "login", "key", "access"]) {
      yield* ask(kind, kind);
    }
    yield* ask("merge", "merge");
    yield* ask("design", "design", waterTicket(garden));
    for (const kind of ["naming", "sent-back", "advised"]) yield* ask(kind, kind);
    yield* startWork(start, garden);
    yield* giveChat(dbPath);
    yield* setAnswers(dbPath, "unread");
    // A command returns once its run is there, which may be before its question.
    yield* adviseOn(
      dbPath,
      mergeOf(24),
      "The reminder names no plant, so a bed with three kinds gets the same line three times.",
    ).pipe(Effect.retry({ times: 30, schedule: Schedule.spaced("1 second") }));
    // The walk asks DEMO-12 again after each answer: below all of these, a Duo's list has no room for it.
    for (const name of [
      "design",
      "naming",
      mergeOf(21),
      mergeOf(24),
      "late",
      "site",
      "paused",
      "prove",
      "spec",
      "login",
      "key",
      "setup",
    ]) {
      yield* askedLast(dbPath, name).pipe(
        Effect.retry({ times: 30, schedule: Schedule.spaced("1 second") }),
      );
    }

    const withdraw = (which: (name: string) => boolean) =>
      run("node", cli("workflow", "questions", "--json", "--base-dir", baseDir)).pipe(
        Effect.flatMap(({ stdout }) => decodeQuestions(stdout)),
        Effect.flatMap((waiting) =>
          Effect.forEach(
            waiting.filter(({ name }) => which(name)),
            ({ runId, name }) =>
              run(
                "node",
                cli("workflow", "withdraw", "--run", runId, "--wait", name, "--base-dir", baseDir),
              ),
            { concurrency: 4, discard: true },
          ),
        ),
        Effect.mapError((error) => new ScenarioError({ message: String(error) })),
      );

    const answers = (state: "unread" | "read") =>
      setAnswers(dbPath, state).pipe(
        Effect.andThen(
          // The chats aren't settled, so this changes nothing but sends each one to the phone.
          Effect.forEach(
            ANSWERED_CHATS,
            (id) => run("node", cli("thread", "unsettle", id, "--base-dir", baseDir)),
            { concurrency: 2, discard: true },
          ),
        ),
        Effect.mapError((error) => new ScenarioError({ message: String(error) })),
      );

    return {
      address: `127.0.0.1:${port}`,
      pairingCode: Effect.tryPromise({
        try: () => issuePairingCredential(baseDir),
        // Not the cause, which may hold the code.
        catch: () => new ScenarioError({ message: "The demo server gave no pairing code." }),
      }),
      askMerge: (key) =>
        withdraw((name) => name === mergeOf(12)).pipe(
          Effect.andThen(ask("merge", key)),
          Effect.andThen(answers(key.startsWith("last-") ? "read" : "unread")),
        ),
      withdrawAll: withdraw(() => true),
      refillLogins: loginStore.refill.pipe(
        Effect.andThen(answers("unread")),
        // A step that needs them says so itself.
        Effect.ignore({ log: "Warn" }),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    } satisfies Demo;
  },
  Effect.mapError((error) =>
    error._tag === "ScenarioError" ? error : new ScenarioError({ message: String(error) }),
  ),
);
