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
  // The app doesn't turn on a phone without a hinge (T3WorkspaceOrientationSubscriber.swift).
  { saved: "pro", port: 3999, poses: [{ name: "upright" }] },
];

interface Page {
  readonly name: string;
  /** What puts the page's tab in the bar, pressed when it isn't there. */
  readonly first?: ReadonlyArray<string>;
  /** What to press, one after the other: a tab first. */
  readonly press: ReadonlyArray<string>;
  /** What must be there before the picture is taken, not under the keyboard or another window. */
  readonly shows?: string;
  /** What must be gone by then. */
  readonly gone?: string;
}

const THREAD = "Make remote coding feel local";
const MERGE = "Merge DEMO-12";
const NEEDS_YOU = "control:Needs you";
/** Pull requests and issues share one tab, which starts as pull requests. What opens a menu is no `control:`. */
const ISSUES = {
  first: ["control:PRs", "Pull requests, switch list", "control:Issues"],
  press: ["control:Issues", "control:By project"],
};

// `control:` is anything that can be pressed, so a heading or a row's text isn't taken for a tab.
export const PAGES: ReadonlyArray<Page> = [
  // Not the thread that the next page opens, whose own page has its title too.
  { name: "chats", press: ["control:Chats"], shows: "Put the command center in your pocket" },
  {
    name: "thread",
    press: ["control:Chats", THREAD],
    shows: "Terminal state follows you",
  },
  {
    name: "needs-you",
    press: [NEEDS_YOU],
    shows: "Can two beds have the same name?",
  },
  { name: "card", press: [NEEDS_YOU, MERGE], shows: "control:Merge it" },
  // This answer asks for a reason, so the keyboard comes up over it.
  {
    name: "answering",
    press: [NEEDS_YOU, MERGE, "control:Not yet"],
    shows: "key:space",
  },
  { name: "answered", press: [NEEDS_YOU, MERGE, "control:Merge it"], gone: MERGE },
  {
    name: "workflows",
    press: ["control:Workflows"],
    shows: "DEMO-15: Water the beds by weather",
  },
  { name: "settings", press: ["control:Settings"], shows: "Appearance" },
  {
    name: "workflow-settings",
    press: ["control:Workflows", "control:Workflow settings"],
    shows: "Settings for",
  },
  // Its agent isn't signed in on the demo server, and still all of its models are there to pick.
  {
    name: "workflow-model",
    press: ["control:Workflows", "control:Workflow settings", "Planner, Claude Sonnet 5.6"],
    shows: "Kimi K3.1 Pro",
  },
  // The Garden project, which is pinned, until another was looked at.
  { name: "tickets", ...ISSUES, shows: "Say in plain words why a bed was not watered" },
  // Folded, the backlog leaves room for the run. The next pose starts the app again to unfold it.
  {
    name: "tickets-run",
    ...ISSUES,
    press: [...ISSUES.press, "control:Backlog, 3"],
    shows: "control:Workflow run: DEMO-15",
  },
  {
    name: "ticket",
    ...ISSUES,
    press: [...ISSUES.press, "Water the beds by weather"],
    shows: "Assignees",
  },
  {
    name: "tickets-done",
    ...ISSUES,
    press: [...ISSUES.press, "control:Done, 6"],
    shows: "Add a bed",
  },
  {
    name: "tickets-none",
    ...ISSUES,
    press: [...ISSUES.press, "Project: Garden", "control:Attic"],
    shows: "No tickets yet",
  },
  // Back to the first project, so that the next pose starts where this one did.
  {
    name: "tickets-switched",
    ...ISSUES,
    press: [...ISSUES.press, "Project: Attic", "control:Garden"],
    shows: "Warn when the rain barrel is almost empty",
  },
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
  const activate = (target: string) => sim("ax-action", "activate", target);
  const press = (target: string) => shown(target).pipe(Effect.andThen(activate(target)));
  const pressTab = (tab: string) =>
    expected(tab, 1).pipe(
      // On an open Duo that is turned, the tabs are in the sidebar. An app that is still starting has neither.
      Effect.tapError(() => activate("control:Show sidebar").pipe(Effect.ignore)),
      Effect.retry({ times: 10 }),
      Effect.andThen(activate(tab)),
    );
  /** Its failure is the tab's to report. */
  const putTabInBar = ([tab = "", ...rest]: ReadonlyArray<string>) =>
    pressTab(tab).pipe(
      Effect.andThen(Effect.forEach(rest, press, { discard: true })),
      Effect.ignore,
    );
  const relaunch = sim("terminate", APP).pipe(Effect.ignore, Effect.andThen(sim("app", APP)));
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

  let code = "";
  const hideCode = (error: { readonly message: string }) =>
    new ScenarioError({
      message: code === "" ? error.message : error.message.replaceAll(code, "(the pairing code)"),
    });
  const picture = Effect.fnUntraced(function* (folder: string, name: string) {
    // A phone that has just started is busy, and its pictures come out black or half drawn.
    yield* sim("wait", "still", "10").pipe(Effect.ignore);
    const { stdout } = yield* sim("snapshot");
    if (code !== "" && stdout.includes(code)) {
      return yield* new ScenarioError({ message: "The pairing code is on the screen." });
    }
    yield* sim("screenshot", path.join(folder, `${name}.png`));
    yield* fs.writeFileString(path.join(folder, `${name}.txt`), stdout);
  });

  yield* Effect.gen(function* () {
    yield* relaunch;
    yield* expected("control:Add environment", 60);
    yield* press("control:Add environment");
    yield* shown("Address");
    code = yield* demo.pairingCode;
    yield* sim("fill", `Address=${demo.address}`, `Code=${code}`, "--submit");
    // The app closes this page once it is connected.
    yield* sim("expect", "Address", "--gone", "--timeout", "60");
    yield* pressTab("control:Chats");
    yield* expected(THREAD, 60);
  }).pipe(
    Effect.mapError(hideCode),
    Effect.tapError(
      Effect.fnUntraced(function* (error) {
        yield* Console.error(`== ${phone.saved} did not connect: ${says(error)}`);
        yield* sim("fill", "Code=").pipe(Effect.ignore);
        yield* picture(out, `FAILED-${phone.saved}-connecting`).pipe(Effect.ignore);
      }),
    ),
    // A fresh install doesn't always come to the front the first time.
    Effect.retry({ times: 1 }),
  );

  for (const pose of phone.poses) {
    const folder = path.join(out, `${phone.saved}-${pose.name}`);
    yield* fs.makeDirectory(folder, { recursive: true });
    if (pose.fold !== undefined) yield* fold(pose.fold);
    yield* sim("orientation", pose.turned === true ? "landscapeLeft" : "portrait");

    for (const [index, page] of PAGES.entries()) {
      const name = `${index + 1}-${page.name}`;
      const ready = Effect.gen(function* () {
        if (page.shows !== undefined) yield* shown(page.shows);
        if (page.gone !== undefined) yield* sim("expect", page.gone, "--gone", "--timeout", "15");
      });
      const [tab = "", ...rest] = page.press;
      // The Workflows page has a "Needs you" of its own, which x86Sim finds before the tab. Chats has none.
      const open = (tab === NEEDS_YOU ? pressTab("control:Chats") : Effect.void).pipe(
        Effect.andThen(pressTab(tab)),
        Effect.andThen(Effect.forEach(rest, press, { discard: true })),
        Effect.andThen(ready),
      );
      yield* Effect.gen(function* () {
        yield* open.pipe(
          Effect.catch(() =>
            relaunch.pipe(
              Effect.andThen(page.first === undefined ? Effect.void : putTabInBar(page.first)),
              Effect.andThen(open),
            ),
          ),
        );
        for (const appearance of ["light", "dark"]) {
          yield* sim("ui", "appearance", appearance);
          yield* ready;
          yield* picture(folder, `${name}-${appearance}`);
        }
        // A tab opens on the page it was left on, and the keyboard covers the tabs.
        yield* activate("control:Dismiss keyboard").pipe(Effect.ignore);
        yield* activate("id:BackButton").pipe(Effect.ignore);
      }).pipe(
        Effect.catch(
          Effect.fnUntraced(function* (error) {
            failures.push(`${phone.saved}, ${pose.name}, ${page.name}: ${says(hideCode(error))}`);
            yield* picture(folder, `FAILED-${name}`).pipe(Effect.ignore);
            // So that the next page doesn't fail for this one.
            yield* relaunch;
          }),
        ),
      );
      yield* sim("ui", "appearance", "light").pipe(Effect.ignore);
      if (page.name === "answered") yield* demo.askMerge(`merge-${pose.name}`);
      yield* Effect.log(`${phone.saved} ${pose.name} ${page.name}`);
    }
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
