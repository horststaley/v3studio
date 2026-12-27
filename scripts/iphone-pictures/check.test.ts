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
const walk = Effect.fnUntraced(function* (fails: (call: string) => boolean, screen = "") {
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
        stdout: Stream.make(new TextEncoder().encode(call + screen)),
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
          assert.include(since.join("\n"), `expect ${page.shows ?? page.gone} `, picture);
          assert.deepEqual(since.slice(-2), ["wait still 10", "snapshot"], picture);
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
      const { calls, result } = yield* walk((call) => call.includes("expect DEMO-15"));
      assert.lengthOf(result, 1);
      assert.match(result[0] ?? "", /^duo, open, workflows: /);
      assert.lengthOf(
        calls.filter((call) => call.startsWith("screenshot duo-open/") && !call.includes("FAILED")),
        (PAGES.length - 1) * 2,
      );
      assert.include(calls, "screenshot duo-open/FAILED-7-workflows.png");
      assert.equal(calls.at(-1), "device delete run-duo --stop");
    }).pipe(Effect.scoped),
  );

  it.effect("starts the app again after a failed page, so the next one opens", () =>
    Effect.gen(function* () {
      const { calls } = yield* walk((call) => call.includes("expect key:space"));
      const failed = calls.indexOf("screenshot duo-open/FAILED-5-answering.png");
      const next = calls.indexOf("screenshot duo-open/6-answered-light.png");
      assert.isAbove(failed, 0);
      assert.include(calls.slice(failed, next), "app io.github.horststaley.v3studio");
    }).pipe(Effect.scoped),
  );

  it.effect("opens the sidebar for the tabs, also when the app is still starting", () =>
    Effect.gen(function* () {
      // Neither the tab nor the sidebar's button is there at first.
      let presses = 0;
      const { calls, result } = yield* walk((call) => {
        if (call.includes("activate control:Show sidebar")) return ++presses < 3;
        return call.includes("expect control:Workflows") && presses < 3;
      });
      assert.deepEqual(result, []);
      assert.equal(presses, 3);
      assert.include(calls, "ax-action activate control:Workflows");
      assert.notInclude(calls.join("\n"), "FAILED");
    }).pipe(Effect.scoped),
  );

  it.effect("deletes the phone and never shows the pairing code when connecting fails", () =>
    Effect.gen(function* () {
      // The stand-in prints each call, as x86sim prints the screen: with the code in it.
      const { calls, result } = yield* walk((call) => call.includes(CODE));
      assert.lengthOf(result, 1);
      assert.include(result[0], "(the pairing code)");
      assert.notInclude(result[0], CODE);
      assert.equal(calls.at(-1), "device delete run-duo --stop");
    }).pipe(Effect.scoped),
  );

  it.effect("takes no picture while the pairing code is on the screen", () =>
    Effect.gen(function* () {
      const { calls } = yield* walk((call) => call.includes("--gone"), ` value="${CODE}"`);
      assert.include(calls, "snapshot");
      assert.isFalse(calls.some((call) => call.startsWith("screenshot")));
    }).pipe(Effect.scoped),
  );
});
