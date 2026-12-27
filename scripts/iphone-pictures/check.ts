#!/usr/bin/env node
// Walks the iPhone app's pages on simulated phones and saves a picture of each, with what a screen
// reader reads there. pictures.sh runs it in the container; it is not for running by hand.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { Command, Flag } from "effect/cli";

import { run, ScenarioError } from "../scenarios/shell.ts";
import { type Demo, startDemo } from "./demo-server.ts";

const APP = "io.github.horststaley.v3studio";

interface Pose {
  readonly name: string;
  readonly fold?: "closed" | "open";
  readonly turned?: boolean;
}

export interface Phone {
  /** The saved state that job.sh's setup made. */
  readonly saved: string;
  readonly port: number;
  readonly poses: ReadonlyArray<Pose>;
}

const PHONES: ReadonlyArray<Phone> = [
  {
    saved: "duo",
    port: 3998,
    poses: [
      { name: "folded", fold: "closed" },
      { name: "open", fold: "open" },
      { name: "open-turned", fold: "open", turned: true },
    ],
  },
  { saved: "pro", port: 3999, poses: [{ name: "upright" }, { name: "turned", turned: true }] },
];

interface Page {
  readonly name: string;
  /** What to press, one after the other, from any page. */
  readonly press: ReadonlyArray<string>;
  /** What must be there before the picture is taken. */
  readonly shows: string;
  /** What must be gone by then. */
  readonly gone?: string;
}

const MERGE = "Merge DEMO-12";

// `control:` is anything that can be pressed, so a heading or a row's text isn't taken for a tab.
export const PAGES: ReadonlyArray<Page> = [
  // Not the thread that the next page opens, whose own page has its title too.
  { name: "chats", press: ["control:Chats"], shows: "Put the command center in your pocket" },
  {
    name: "thread",
    press: ["control:Chats", "Make remote coding feel local"],
    shows: "Terminal state follows you",
  },
  {
    name: "needs-you",
    press: ["control:Needs you"],
    shows: "Can two beds have the same name?",
  },
  { name: "card", press: ["control:Needs you", MERGE], shows: "control:Merge it" },
  {
    name: "answering",
    press: ["control:Needs you", MERGE, "control:Not yet"],
    shows: "Not yet needs a reason.",
  },
  {
    name: "answered",
    press: ["control:Needs you", MERGE, "control:Merge it"],
    shows: "control:Needs you",
    gone: MERGE,
  },
  {
    name: "workflows",
    press: ["control:Workflows"],
    shows: "DEMO-15: Water the beds by weather",
  },
  { name: "settings", press: ["control:Settings"], shows: "Appearance" },
];

interface Options {
  readonly app: string;
  readonly out: string;
}

const says = (error: { readonly message: string }) => error.message.replaceAll(/\s+/g, " ");

/** Takes every page in every pose, and returns what went wrong; one bad page doesn't stop the rest. */
export const photograph = Effect.fn("photograph")(function* (
  phone: Phone,
  demo: Demo,
  { app, out }: Options,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const device = `run-${phone.saved}`;
  const sim = (...args: ReadonlyArray<string>) => run("x86sim", ["--phone", device, ...args]);
  const expected = (target: string, seconds: number) =>
    sim("expect", target, "--timeout", String(seconds));
  // What a turned phone has no room for is further down the page.
  const shown = (target: string) =>
    expected(target, 8).pipe(
      Effect.catch(() =>
        sim("scroll-to", target).pipe(Effect.ignore, Effect.andThen(expected(target, 8))),
      ),
    );
  // A touch can land beside its target on a folded Duo, so everything is pressed as VoiceOver does.
  const press = (target: string) =>
    shown(target).pipe(Effect.andThen(sim("ax-action", "activate", target)));
  const back = sim("ax-action", "activate", "id:BackButton").pipe(Effect.ignore);
  // x86Sim folds a phone only from a flow file.
  const fold = Effect.fnUntraced(function* (pose: "closed" | "open") {
    const flow = path.join(out, `${device}.json`);
    yield* fs.writeFileString(flow, `{"steps":[{"sim_fold":{"pose":"${pose}"}}]}`);
    yield* sim("flow", "run", flow);
    yield* fs.remove(flow);
  });
  const failures: string[] = [];

  const discard = run("x86sim", ["device", "delete", device, "--stop"]).pipe(Effect.ignore);
  yield* Effect.acquireRelease(
    discard.pipe(Effect.andThen(run("x86sim", ["saved", "restore", phone.saved, device]))),
    () => discard,
  );
  // x86Sim itself waits here while the machine is too busy.
  yield* run("x86sim", ["start", device, "--wait", "600"]);
  yield* sim("wait", "home", "300");
  yield* sim("status_bar", "override", "--time", "9:41", "--batteryLevel", "100");
  if (phone.poses.some((pose) => pose.fold !== undefined)) {
    // Until it has been opened once, a Duo tells apps that it has no hinge.
    yield* fold("open");
    yield* fold("closed");
  }
  yield* sim("install", app);

  // A fresh install doesn't always come to the front the first time.
  const add = "control:Add environment";
  yield* sim("app", APP).pipe(Effect.andThen(expected(add, 60)), Effect.retry({ times: 2 }));
  yield* press(add);
  yield* shown("Address");
  const code = yield* demo.pairingCode;
  yield* sim("fill", `Address=${demo.address}`, `Code=${code}`, "--submit").pipe(
    // oxlint-disable-next-line t3code/require-error-cause -- the command's own error names the code
    Effect.mapError(() => new ScenarioError({ message: "Could not type the pairing code." })),
  );
  // Once connected, the app closes that page itself, onto Settings.
  yield* expected("Appearance", 60);
  yield* press("control:Chats");
  yield* expected("Make remote coding feel local", 60);

  const picture = Effect.fnUntraced(function* (folder: string, name: string) {
    // A phone that has just started is busy, and its pictures come out black or half drawn.
    yield* sim("wait", "still", "10").pipe(Effect.ignore);
    yield* sim("screenshot", path.join(folder, `${name}.png`));
    const { stdout } = yield* sim("snapshot");
    yield* fs.writeFileString(path.join(folder, `${name}.txt`), stdout);
  });

  for (const pose of phone.poses) {
    const folder = path.join(out, `${phone.saved}-${pose.name}`);
    yield* fs.makeDirectory(folder, { recursive: true });
    if (pose.fold !== undefined) yield* fold(pose.fold);
    yield* sim("orientation", pose.turned === true ? "landscapeLeft" : "portrait");

    for (const [index, page] of PAGES.entries()) {
      const name = `${index + 1}-${page.name}`;
      const ready = Effect.gen(function* () {
        yield* shown(page.shows);
        if (page.gone !== undefined) yield* sim("expect", page.gone, "--gone", "--timeout", "15");
      });
      yield* Effect.gen(function* () {
        yield* Effect.forEach(page.press, press, { discard: true }).pipe(
          Effect.andThen(ready),
          Effect.tapError(() => back),
          Effect.retry({ times: 2 }),
        );
        for (const appearance of ["light", "dark"]) {
          yield* sim("ui", "appearance", appearance);
          yield* ready;
          yield* picture(folder, `${name}-${appearance}`);
        }
      }).pipe(
        Effect.catch(
          Effect.fnUntraced(function* (error) {
            failures.push(`${phone.saved}, ${pose.name}, ${page.name}: ${says(error)}`);
            yield* picture(folder, `FAILED-${name}`).pipe(Effect.ignore);
          }),
        ),
      );
      yield* sim("ui", "appearance", "light").pipe(Effect.ignore);
      // A tab opens on the page it was left on.
      yield* back;
      if (page.name === "answered") yield* demo.askMerge(`merge-${pose.name}`);
    }
    yield* Console.error(`== ${phone.saved} ${pose.name}: done`);
  }
  return failures;
}, Effect.scoped);

export const check = Effect.fn("check")(function* (
  options: Options & { readonly commit: string; readonly build: string },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const failures = (yield* Effect.forEach(
    PHONES,
    (phone) =>
      startDemo(phone.port).pipe(
        Effect.flatMap((demo) => photograph(phone, demo, options)),
        Effect.scoped,
        // The other phone's pictures are still worth having.
        Effect.catch((error) => Effect.succeed([`${phone.saved}: ${says(error)}`])),
      ),
    { concurrency: "unbounded" },
  )).flat();
  const report = [
    `Commit ${options.commit}`,
    `Its native parts are those of the simulator build of ${options.build}.`,
    failures.length === 0 ? "Every picture was made." : "These went wrong:",
    ...failures.map((failure) => `- ${failure}`),
  ].join("\n");
  yield* fs.writeFileString(path.join(options.out, "report.txt"), `${report}\n`);
  yield* Console.error(report);
  if (failures.length > 0) {
    return yield* new ScenarioError({ message: `${failures.length} went wrong.` });
  }
});

if (import.meta.main) {
  Command.run(
    Command.make(
      "check",
      {
        app: Flag.String("app"),
        out: Flag.String("out"),
        commit: Flag.String("commit"),
        build: Flag.String("build"),
      },
      check,
    ),
    { version: "0.0.0" },
  ).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
