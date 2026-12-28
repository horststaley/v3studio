import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { SHOWCASE_PROJECTS, seedShowcaseEnvironment } from "../mobile-showcase-environment.ts";
import { issuePairingCredential, waitForPort } from "../mobile-showcase.ts";
import { run, ScenarioError } from "../scenarios/shell.ts";
import { adviseOn, encodeJson, placeLoop, serverSettings } from "./demo-loop.ts";

export interface Demo {
  readonly address: string;
  /** A new one-time code; its failure never says what the command printed. */
  readonly pairingCode: Effect.Effect<string, ScenarioError>;
  /** Asks the question that the walk answers; each key asks it once. */
  readonly askMerge: (
    key: string,
  ) => Effect.Effect<unknown, ScenarioError, ChildProcessSpawner.ChildProcessSpawner>;
}

/** A server with made-up projects and threads and five questions waiting, until the scope closes. */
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

    const cli = (...args: ReadonlyArray<string>) => ["apps/server/src/bin.ts", ...args];
    const serve = spawner
      .spawn(
        ChildProcess.make(
          "node",
          cli("serve", "--host", "127.0.0.1", "--port", String(port), "--base-dir", baseDir).concat(
            ["--no-browser", "--log-level", "error", workspace],
          ),
          // It prints a pairing code to stdout.
          { stdin: "ignore", stdout: "ignore", stderr: "inherit" },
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
    const ask = (kind: string, key: string) =>
      run(
        "node",
        cli("workflow", "start", "demo-ticket", "--input", `{"kind":"${kind}"}`).concat([
          "--key",
          key,
          "--base-dir",
          baseDir,
        ]),
        // The server's port opens a little before its commands find it; a key asks only once.
      ).pipe(Effect.retry({ times: 30, schedule: Schedule.spaced("1 second") }));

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
    yield* placeLoop(baseDir, dbPath, (workspace) =>
      run(
        "node",
        cli("project", "add", "--base-dir", baseDir, "--title", "Garden", workspace),
      ).pipe(
        Effect.map(({ stdout }) => /[0-9a-f]{8}-[0-9a-f-]{27}/.exec(stdout)?.[0]),
        Effect.filterOrFail(
          (id) => id !== undefined,
          () => new ScenarioError({ message: "The garden project was not added." }),
        ),
      ),
    );
    yield* serve;
    for (const kind of ["merge", "design", "naming", "sent-back", "advised"])
      yield* ask(kind, kind);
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
