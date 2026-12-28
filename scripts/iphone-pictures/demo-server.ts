import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { SHOWCASE_PROJECTS, seedShowcaseEnvironment } from "../mobile-showcase-environment.ts";
import { issuePairingCredential, waitForPort } from "../mobile-showcase.ts";
import { run, ScenarioError } from "../scenarios/shell.ts";
import { startLinear } from "./demo-linear.ts";
import { adviseOn, encodeJson, placeLoop, serverSettings } from "./demo-loop.ts";
import { waterTicket } from "./demo-tickets.ts";

export interface Demo {
  readonly address: string;
  /** A new one-time code; its failure never says what the command printed. */
  readonly pairingCode: Effect.Effect<string, ScenarioError>;
  /** Asks the question that the walk answers; each key asks it once. */
  readonly askMerge: (
    key: string,
  ) => Effect.Effect<unknown, ScenarioError, ChildProcessSpawner.ChildProcessSpawner>;
}

/** A server with made-up projects, threads and tickets and five questions waiting, until the scope closes. */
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
    yield* fs.copyFile(
      path.join(import.meta.dirname, "demo-workflow.js"),
      path.join(baseDir, "workflows", "demo.ts"),
    );
    yield* fs.writeFileString(
      path.join(baseDir, "userdata", "settings.json"),
      yield* encodeJson(yield* serverSettings),
    );

    const linear = yield* startLinear(baseDir);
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
            env: linear.env,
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
    const ask = (kind: string, key: string, ticket?: object) =>
      encodeJson({ kind, ticket }).pipe(
        Effect.flatMap((input) =>
          run(
            "node",
            cli("workflow", "start", "demo-ticket", "--input", input).concat([
              "--key",
              key,
              "--base-dir",
              baseDir,
            ]),
          ),
        ),
        // The server's port opens a little before its commands find it; a key asks only once.
        Effect.retry({ times: 30, schedule: Schedule.spaced("1 second") }),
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
    const { garden } = yield* placeLoop(baseDir, dbPath, (...args) =>
      run("node", cli(...args)).pipe(Effect.map(({ stdout }) => stdout)),
    );
    yield* serve;
    yield* linear.bringOver(port);
    yield* ask("merge", "merge");
    yield* ask("design", "design", waterTicket(garden));
    for (const kind of ["naming", "sent-back", "advised"]) yield* ask(kind, kind);
    // A command returns once its run is there, which may be before its question.
    yield* adviseOn(
      dbPath,
      "advised",
      "The reminder names no plant, so a bed with three kinds gets the same line three times.",
    ).pipe(Effect.retry({ times: 30, schedule: Schedule.spaced("1 second") }));

    return {
      address: `127.0.0.1:${port}`,
      pairingCode: Effect.tryPromise({
        try: () => issuePairingCredential(baseDir),
        // Not the cause, which may hold the code.
        catch: () => new ScenarioError({ message: "The demo server gave no pairing code." }),
      }),
      askMerge: (key) => ask("merge", key),
    } satisfies Demo;
  },
  Effect.mapError((error) =>
    error._tag === "ScenarioError" ? error : new ScenarioError({ message: String(error) }),
  ),
);
