import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { SHOWCASE_PROJECTS, seedShowcaseEnvironment } from "../mobile-showcase-environment.ts";
import { issuePairingCredential, waitForPort } from "../mobile-showcase.ts";
import { run, ScenarioError } from "../scenarios/shell.ts";
import { encodeJson, giveChat, placeLoop, serverSettings } from "./demo-loop.ts";

export interface Demo {
  readonly address: string;
  /** A new one-time code; its failure never says what the command printed. */
  readonly pairingCode: Effect.Effect<string, ScenarioError>;
  /** Asks the question that the walk answers; each key asks it once. */
  readonly askMerge: (
    key: string,
  ) => Effect.Effect<unknown, ScenarioError, ChildProcessSpawner.ChildProcessSpawner>;
}

/**
 * A server with made-up projects and threads, a dispatcher with its background runs, and three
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
    const addProject = (title: string, workspace: string) =>
      run("node", cli("project", "add", "--base-dir", baseDir, "--title", title, workspace)).pipe(
        Effect.map(({ stdout }) => /[0-9a-f]{8}-[0-9a-f-]{27}/.exec(stdout)?.[0]),
        Effect.filterOrFail(
          (id) => id !== undefined,
          () => new ScenarioError({ message: `The project ${title} was not added.` }),
        ),
      );
    const garden = yield* placeLoop(baseDir, dbPath, (workspace) =>
      addProject("Garden", workspace),
    );
    // One with no dispatcher of its own.
    const glass = path.join(baseDir, "workspace", "greenhouse");
    yield* fs.makeDirectory(glass);
    const greenhouse = yield* addProject("Greenhouse", glass);
    yield* serve;
    const ask = (kind: string, key: string) =>
      start("demo-ticket", { kind, project: kind === "naming" ? greenhouse : garden }, key);
    yield* start("demo-dispatcher", { kind: "garden", project: garden }, "dispatcher");
    yield* start("demo-watcher", { kind: "garden", project: garden }, "watcher");
    // The one that is due at once fails.
    yield* Effect.forEach(
      [
        [0, "Ask again about the frost dates"],
        [25, "Look at DEMO-21's review"],
        [50, "See whether DEMO-12 was merged"],
        [80, "Read the weather for the week"],
        [120, "Look at DEMO-22's build"],
        [180, "Count the tickets that wait"],
        [240, "Check the rain gauge's readings"],
        [300, "See whether DEMO-15 was answered"],
        [360, "Look for tickets without a label"],
        [420, "Write down what was done today"],
      ] as const,
      ([minutes, text]) => start("demo-wake-up", { minutes, text }, `wake-up-${minutes}`),
      { concurrency: 4 },
    );
    for (const kind of ["build", "review", "merge", "design", "naming"]) yield* ask(kind, kind);
    yield* giveChat(dbPath);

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
