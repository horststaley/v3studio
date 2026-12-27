import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { PAGES, type Phone, photograph } from "./check.ts";

const PHONE: Phone = { saved: "duo", port: 1, poses: [{ name: "open", fold: "open" }] };
const CODE = "SECRETCODE12";

/** Stands in for x86sim: every command works but those `fails` picks, which print their arguments. */
const walk = Effect.fnUntraced(function* (fails: (call: string) => boolean) {
  const fs = yield* FileSystem.FileSystem;
  const out = yield* fs.makeTempDirectoryScoped({ prefix: "iphone-pictures-test-" });
  const calls: string[] = [];
  const spawner = ChildProcessSpawner.make((command) => {
    const call = ChildProcess.isStandardCommand(command) ? command.args.join(" ") : "";
    calls.push(call.replace("--phone run-duo ", "").replace(`${out}/`, ""));
    const code = ChildProcessSpawner.ExitCode(fails(call) ? 1 : 0);
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(code),
        exitStatus: Effect.succeed({ _tag: "Exited", code }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(call)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
  const demo = {
    address: "127.0.0.1:1",
    pairingCode: Effect.succeed(CODE),
    askMerge: () => Effect.void,
  };
  const result = yield* photograph(PHONE, demo, { app: "/app", out }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.catch((error) => Effect.succeed([error.message])),
  );
  return { calls, result };
});

it.layer(NodeServices.layer)("iphone-pictures check", (it) => {
  it.effect("takes each page's picture in light and dark once the page shows what it should", () =>
    Effect.gen(function* () {
      const { calls, result } = yield* walk(() => false);
      assert.deepEqual(result, []);
      for (const [index, page] of PAGES.entries()) {
        for (const appearance of ["light", "dark"]) {
          const picture = `screenshot duo-open/${index + 1}-${page.name}-${appearance}.png`;
          const at = calls.indexOf(picture);
          const since = calls.slice(calls.lastIndexOf(`ui appearance ${appearance}`, at), at);
          assert.include(since, `expect ${page.shows} --timeout 15`, picture);
          assert.equal(since.at(-1), "wait still 10", picture);
        }
      }
      // A Duo has a hinge only once it has been opened, so that comes before the app.
      const folds = calls.slice(0, calls.indexOf("install /app"));
      assert.lengthOf(
        folds.filter((call) => call.startsWith("flow run")),
        2,
      );
      assert.equal(calls.at(-1), "device delete run-duo --stop");
    }).pipe(Effect.scoped),
  );

  it.effect("reports a page that never shows and goes on to the others", () =>
    Effect.gen(function* () {
      const { calls, result } = yield* walk((call) => call.includes("expect Appearance"));
      assert.lengthOf(result, 1);
      assert.match(result[0] ?? "", /^duo, open, settings: /);
      assert.lengthOf(
        calls.filter((call) => call.startsWith("screenshot duo-open/") && !call.includes("FAILED")),
        (PAGES.length - 1) * 2,
      );
      assert.include(calls, "screenshot duo-open/FAILED-8-settings.png");
      assert.equal(calls.at(-1), "device delete run-duo --stop");
    }).pipe(Effect.scoped),
  );

  it.effect("deletes the phone and keeps the pairing code to itself when pairing fails", () =>
    Effect.gen(function* () {
      const { calls, result } = yield* walk((call) => call.includes(CODE));
      assert.deepEqual(result, ["Could not type the pairing code."]);
      assert.isFalse(calls.some((call) => call.startsWith("screenshot")));
      assert.equal(calls.at(-1), "device delete run-duo --stop");
    }).pipe(Effect.scoped),
  );
});
