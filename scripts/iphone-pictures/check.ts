#!/usr/bin/env node
// Walks the iPhone app's pages on simulated phones and saves a picture of each, with what a screen
// reader reads there. pictures.sh runs it in the container; it is not for running by hand.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { run, ScenarioError } from "../scenarios/shell.ts";
import { BROWSER_CHAT } from "./demo-browser.ts";
import { type Demo, startDemo } from "./demo-server.ts";
import { type OwnPage, readOwnPages } from "./own-pages.ts";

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
  /** What to press, one after the other: a tab first. Or what must be gone before the next press. */
  readonly press: OwnPage["press"];
  /** What must be there before the picture is taken, not under the keyboard or another window. */
  readonly shows?: string;
  /** What must be gone by then. */
  readonly gone?: string;
  /** How much of the screen must turn dark with the phone, in percent: half without this. */
  readonly turns?: number;
  /** The phones, each as it is held, that have the page: all of them without this. */
  readonly on?: OwnPage["on"];
  /** Comes after every other page in every pose, with one question of the walk's own waiting. */
  readonly last?: boolean;
}

const THREAD = "Make remote coding feel local";
const MERGE = "Merge DEMO-12";
const NEEDS_YOU = "control:Needs you";
/** PRs and Issues share a tab, and the app keeps the list that it shows: how to get to each from the other. */
const SWITCH: Readonly<Record<string, { other: string; menu: string; list: string }>> = {
  "control:PRs": {
    other: "control:Issues",
    menu: "Issues, switch list",
    list: "control:Pull requests",
  },
  "control:Issues": {
    other: "control:PRs",
    menu: "Pull requests, switch list",
    list: "control:Issues",
  },
};

/** The Workflows tab's own buttons. A Duo has no room for two in its bar, and lists them in this menu. */
const IN_BAR: ReadonlySet<string> = new Set([
  "control:Set up a project",
  "control:Workflow settings",
]);
const BAR_MENU = "control:More actions";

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
  { name: "card", press: [NEEDS_YOU, MERGE], shows: "control:Hold" },
  // This answer asks for a reason, so the keyboard comes up over it.
  {
    name: "answering",
    press: [NEEDS_YOU, MERGE, "control:Send it back"],
    shows: "key:space",
  },
  // The next card that waits, by itself.
  {
    name: "answered",
    press: [NEEDS_YOU, MERGE, "control:Hold"],
    shows: "control:Skip",
    gone: MERGE,
  },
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
  // The answer to the only question that waits.
  {
    name: "nothing-left",
    press: [NEEDS_YOU, MERGE, "control:Hold"],
    shows: "Nothing needs you right now.",
    last: true,
  },
];

/**
 * Steps, as `stepsOf` names them, where the keyboard covers the field that is typed in: known, so they
 * still pass, and the report names them. The pull request that fixes one takes it off this list.
 */
const KNOWN_FAULTS: ReadonlyArray<string> = [];

const holds = (phone: Phone, pose: Pose) => `${phone.saved}-${pose.name}`;
const stepName = (phone: Phone, pose: Pose, page: Page) => `${holds(phone, pose)} ${page.name}`;

/** The names of the steps a phone walks, each a page on that phone as it is held. */
export const stepsOf = (phone: Phone, pages: ReadonlyArray<Page>) =>
  phone.poses.flatMap((pose) =>
    pages
      .filter((page) => page.on === undefined || page.on.some((on) => on === holds(phone, pose)))
      .map((page) => stepName(phone, pose, page)),
  );

const Noted = Schema.Struct({
  /** How often a tab was pressed again, since it wasn't selected after a press. */
  lostPresses: Schema.Number,
  /** The steps of `KNOWN_FAULTS` that still have their fault. */
  knownFaults: Schema.Array(Schema.String),
  /** Where the app ended by itself and how, also in a step that passed later. */
  crashes: Schema.Array(Schema.String),
  /** How often a phone's opened screen stayed black, which is the simulator's fault and not the app's. */
  blackScreens: Schema.Number,
  /** The steps where a turned Duo's sidebar was gone while the app took it for open. A fault of the app. */
  goneSidebars: Schema.Array(Schema.String),
  /** The steps whose last press did nothing until it was made again as a touch. */
  touched: Schema.Array(Schema.String),
});
const Walked = Schema.Struct({
  ...Noted.fields,
  missed: Schema.Array(Schema.Struct({ step: Schema.String, why: Schema.String })),
});
type Noted = typeof Noted.Type;
type Walked = typeof Walked.Type;
const WalkedJson = Schema.fromJsonString(Walked);
const encodeWalked = Schema.encodeEffect(WalkedJson);
const decodeWalked = Schema.decodeEffect(WalkedJson);

interface Options {
  readonly app: string;
  readonly out: string;
  readonly pages: ReadonlyArray<Page>;
  /** The names of the steps to walk; the others are left out. */
  readonly steps: ReadonlySet<string>;
  /** What to say of the walk beside the missed steps, also of a phone that stops before its end. */
  readonly noted: Ref.Ref<Noted>;
}

const succeeds = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

const says = (error: { readonly message: string }) => error.message.replaceAll(/\s+/g, " ");

const TAB_PRESSES = 5;
const FRONT_TRIES = 30;
const TURN_TRIES = 20;
const BLACK_LOOKS = 15;
const FRESH_STARTS = 2;
const SCROLLS_UP = 10;

/** Why a phone's steps were missed when x86Sim wouldn't start it: the machine is past x86Sim's own limits. */
export const TOO_BUSY = /^The \w+ stopped: x86sim start .*host limit reached/;

/** x86Sim's `app-state` of an app that is in front, and how it last ended. */
const IN_FRONT = /running, pid \d+ foreground,/;
const LAST_EXIT = /last exit: .*/;
/** x86Sim's answers when it is told to end an app that isn't running. */
const NOTHING_TO_END = /was not running|nothing to terminate/;

/**
 * Whether x86Sim's snapshot is of a dead screen: the home screen in front with nothing on it, not even its
 * icons. An app that is still coming up leaves the status bar's elements there.
 */
const isBlack = (snapshot: string) =>
  snapshot.includes("front com.apple.springboard") && !/^@/m.test(snapshot);

/** A line of x86Sim's snapshot: the field that is typed in, under the keyboard or another window. */
const COVERED_FIELD = /\[focused\].*\[covered\]/;

/** Whether `word` is what is left of `code` after some of its letters were lost. Up to four could be any word. */
const isLeftOf = (word: string, code: string) => {
  let at = 0;
  for (const letter of word) {
    at = code.indexOf(letter, at) + 1;
    if (at === 0) return false;
  }
  return word.length > 4;
};

/** Takes the steps' pictures, and returns what went wrong; one bad page doesn't stop the rest. */
export const photograph = Effect.fn("photograph")(function* (
  phone: Phone,
  demo: Demo,
  { app, out, pages, steps, noted }: Options,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const device = `run-${phone.saved}`;
  const codes: string[] = [];
  const hidden = (text: string) =>
    codes.reduce(
      (left, code) =>
        left
          .replaceAll(code, "(the pairing code)")
          .replaceAll(/[0-9A-Z]+/g, (word) => (isLeftOf(word, code) ? "(the pairing code)" : word)),
      text,
    );
  // A failure says what is on the screen, and the pairing code is typed there.
  const sim = (...args: ReadonlyArray<string>) =>
    run("x86sim", ["--phone", device, ...args]).pipe(
      Effect.mapError((error) => new ScenarioError({ message: hidden(error.message) })),
    );
  const expected = (target: string, seconds: number) =>
    sim("expect", target, "--timeout", String(seconds));
  // A touch can land beside its target on a folded Duo, so everything is pressed as VoiceOver does. Only
  // a touch opens the bar's native menu, though: VoiceOver's press does nothing to it on a simulated Duo.
  const activate = (target: string) =>
    target === BAR_MENU ? sim("tap", target) : sim("ax-action", "activate", target);
  let step = "";
  // The button says "Hide sidebar", but no sidebar is there: a person presses it twice. It is counted, not hidden.
  const reopenSidebar = Effect.gen(function* () {
    if (!(yield* succeeds(expected("control:Hide sidebar", 1)))) return;
    if (yield* succeeds(expected("control:Needs you", 3))) return;
    yield* activate("control:Hide sidebar");
    yield* expected("control:Show sidebar", 3);
    yield* activate("control:Show sidebar");
    yield* Ref.update(noted, (all) => ({ ...all, goneSidebars: [...all.goneSidebars, step] }));
  }).pipe(Effect.ignore);
  /** The line of x86Sim's snapshot that `target` is on, which says where it stands. */
  const lineOf = (target: string) =>
    sim("snapshot").pipe(
      Effect.map(({ stdout }) => {
        const name = target.replace(/^(control|id):/, "");
        const line = stdout.split("\n").find((each) => each.includes(name));
        return line === undefined ? "not in the snapshot" : hidden(line.trim());
      }),
      Effect.orElseSucceed(() => "unknown, as there was no snapshot"),
    );
  // `scroll-to` takes a whole page at a time, so it can jump over a row and end at the bottom.
  const lookBackUp = Effect.fnUntraced(function* (target: string) {
    let before = (yield* sim("snapshot")).stdout;
    for (let scrolls = 0; scrolls < SCROLLS_UP; scrolls++) {
      yield* sim("scroll", "up", "0.5").pipe(Effect.ignore);
      if (yield* succeeds(expected(target, 2))) return;
      const { stdout } = yield* sim("snapshot");
      // The top: nothing moved.
      if (stdout === before) break;
      before = stdout;
    }
    return yield* new ScenarioError({ message: `${target} is not further up either.` });
  });
  // What a turned phone has no room for is further down the page.
  // A busy phone's keyboard can take long to come up, and scrolling would only send it away.
  const shown = (target: string) =>
    target.startsWith("key:")
      ? expected(target, 45)
      : Effect.firstSuccessOf([
          expected(target, 8),
          sim("scroll-to", target).pipe(Effect.ignore, Effect.andThen(expected(target, 8))),
          // It stops as soon as the target is on the screen, which can be under the tab bar.
          sim("scroll", "down", "0.3").pipe(Effect.ignore, Effect.andThen(expected(target, 8))),
          lookBackUp(target),
          reopenSidebar.pipe(Effect.andThen(expected(target, 8))),
        ]);
  const pressInBar = Effect.fnUntraced(function* (target: string) {
    // The page is there before its buttons are.
    const there = yield* expected(target, 1).pipe(
      Effect.as(target),
      Effect.catch(() => expected(BAR_MENU, 1).pipe(Effect.as(BAR_MENU))),
      Effect.retry({ times: 10 }),
    );
    if (there === BAR_MENU) {
      yield* activate(BAR_MENU);
      yield* expected(target, 8);
    }
    yield* activate(target);
  });
  const goneBy = (target: string) => sim("expect", target, "--gone", "--timeout", "15");
  const press = (target: OwnPage["press"][number]) => {
    if (typeof target !== "string") return goneBy(target.gone);
    return IN_BAR.has(target)
      ? pressInBar(target)
      : shown(target).pipe(Effect.andThen(activate(target)));
  };
  /** Waits until this tab is there, or the other one, and returns the one that is. */
  const tabThere = (tab: string, other = tab) =>
    expected(tab, 1).pipe(
      Effect.as(tab),
      Effect.catch(() => expected(other, 1).pipe(Effect.as(other))),
      // On an open Duo that is turned, the tabs are in the sidebar. An app that is still starting has neither.
      Effect.tapError(() =>
        activate("control:Show sidebar").pipe(Effect.catch(() => reopenSidebar)),
      ),
      Effect.retry({ times: 20 }),
    );
  // Now and then a press is lost, most often the first after the app starts.
  const pressTab = Effect.fnUntraced(function* (tab: string) {
    yield* tabThere(tab);
    for (let presses = 1; ; presses++) {
      yield* activate(tab);
      if (yield* succeeds(sim("expect", tab, "--selected", "--timeout", "3"))) return;
      // A page can take the tabs away as it opens. A tab that is still there, by its whole name, missed the press.
      const label = tab.replace("control:", "");
      const gone = sim("expect", tab, "--label", label, "--gone", "--timeout", "1");
      if (yield* succeeds(gone)) return;
      if (presses === TAB_PRESSES) {
        return yield* new ScenarioError({
          message: `The ${label} tab was pressed ${TAB_PRESSES} times and never selected.`,
        });
      }
      yield* Ref.update(noted, (all) => ({ ...all, lostPresses: all.lostPresses + 1 }));
    }
  });
  const openTab = Effect.fnUntraced(function* (tab: string) {
    const shared = SWITCH[tab];
    // Other pages have a "Needs you" or "issues" of their own, which x86Sim finds before the tab. Chats has none.
    if (tab === NEEDS_YOU || shared !== undefined) yield* pressTab("control:Chats");
    if (shared !== undefined && (yield* tabThere(tab, shared.other)) !== tab) {
      yield* pressTab(shared.other);
      yield* press(shared.menu);
      yield* press(shared.list);
    }
    yield* pressTab(tab);
  });
  const appState = sim("app-state", APP).pipe(
    Effect.map(({ stdout }) => hidden(stdout)),
    Effect.orElseSucceed(() => ""),
  );
  let lastExit = "";
  // The walk's own way to end the app shows as a SIGKILL, now and then only after the next start.
  let endedByWalk = false;
  const noteCrash = Effect.fnUntraced(function* (state: string) {
    const exit = LAST_EXIT.exec(state)?.[0] ?? "";
    if (exit === "" || exit === lastExit) return false;
    lastExit = exit;
    const own = endedByWalk && exit.includes("SIGKILL");
    endedByWalk = false;
    if (own) return false;
    const crash = `${step}: ${state.slice(state.indexOf(exit)).replaceAll(/\s+/g, " ")}`;
    yield* Ref.update(noted, (all) => ({ ...all, crashes: [...all.crashes, crash] }));
    return true;
  });
  /** Notes a crash, if there was one, and returns what the app is doing. */
  const look = Effect.gen(function* () {
    let state = yield* appState;
    // How an app ended is written down a moment after it is gone.
    for (let tries = 0; tries < 5 && state.includes("not running"); tries++) {
      if (yield* noteCrash(state)) return state;
      yield* Effect.sleep("1 second");
      state = yield* appState;
    }
    yield* noteCrash(state);
    return state;
  });
  /** Says why a step failed and what the app was doing then, before a new start hides it. */
  const failed = Effect.fnUntraced(function* (error: { readonly message: string }) {
    yield* Console.error(`== ${step} failed: ${says(error)}\n${yield* look}`);
  });
  const relaunch = Effect.gen(function* () {
    const answer = yield* sim("terminate", APP).pipe(
      Effect.match({ onSuccess: ({ stdout }) => stdout, onFailure: says }),
    );
    endedByWalk = !NOTHING_TO_END.test(answer);
    // A step that is tried again finds what it deleted.
    yield* demo.refillLogins;
    // Whether it shows what it should is for the step to find out, so this only waits.
    for (let tries = 0; tries < FRONT_TRIES; tries++) {
      // Now and then a start is lost, most often of a fresh install.
      if (tries % 10 === 0) yield* sim("app", APP);
      yield* Effect.sleep("1 second");
      const state = yield* appState;
      if (yield* noteCrash(state)) {
        return yield* new ScenarioError({ message: "The app crashed as it started." });
      }
      if (IN_FRONT.test(state)) return;
    }
  });
  // x86Sim folds a phone only from a flow file.
  const fold = Effect.fnUntraced(function* (pose: "closed" | "open") {
    const flow = path.join(out, `${device}.json`);
    yield* fs.writeFileString(flow, `{"steps":[{"sim_fold":{"pose":"${pose}"}}]}`);
    yield* sim("flow", "run", flow);
    yield* fs.remove(flow);
  });
  const missed: Array<Walked["missed"][number]> = [];

  const discard = run("x86sim", ["device", "delete", device, "--stop"]).pipe(Effect.ignore);
  yield* Effect.addFinalizer(() => discard);
  const boot = Effect.gen(function* () {
    yield* discard;
    yield* run("x86sim", ["saved", "restore", phone.saved, device]);
    // x86Sim itself waits here until the machine's load and memory are within its limits.
    yield* run("x86sim", ["start", device, "--wait", "2400"]);
    yield* sim("wait", "home", "300");
    yield* sim("status_bar", "override", "--time", "9:41", "--batteryLevel", "100");
    yield* sim("ui", "appearance", "light");
    if (phone.poses.some((pose) => pose.fold !== undefined)) {
      // Until it has been opened once, a Duo tells apps that it has no hinge.
      yield* fold("open");
      yield* fold("closed");
    }
    yield* sim("install", app);
  }).pipe(
    Effect.tapError((error) => Console.error(`== ${phone.saved} did not start: ${says(error)}`)),
    // On a machine that has become busy, a phone is refused or stops answering. Two hours of waiting in all.
    Effect.retry({ times: 2 }),
  );

  const picture = Effect.fnUntraced(function* (folder: string, name: string) {
    // A phone that has just started is busy, and its pictures come out black or half drawn.
    yield* sim("wait", "still", "10").pipe(Effect.ignore);
    const { stdout } = yield* sim("snapshot");
    if (hidden(stdout) !== stdout) {
      return yield* new ScenarioError({ message: "The pairing code is on the screen." });
    }
    yield* sim("screenshot", path.join(folder, `${name}.png`));
    yield* fs.writeFileString(path.join(folder, `${name}.txt`), stdout);
    return stdout;
  });

  const shots = yield* fs.makeTempDirectoryScoped({ prefix: "iphone-pictures-" });
  const differs = (before: string, now: string, percent: number) =>
    run("x86sim", ["compare", before, "--image", now, "--threshold", `${percent}%`], {
      allowExit: [0, 1],
    }).pipe(
      Effect.filterOrFail(
        ({ stdout, stderr }) => !`${stdout}${stderr}`.includes("sizes differ"),
        () => new ScenarioError({ message: "The screen changed its size." }),
      ),
      Effect.map(({ exitCode }) => exitCode === 1),
    );
  // A busy phone turns dark or light late and slowly, and what the page shows is there all the while. So:
  // until enough of the screen isn't as in the picture before, and two looks a second apart are the same.
  const turn = Effect.fnUntraced(function* (
    appearance: "dark" | "light",
    before: string,
    percent = 50,
  ) {
    yield* sim("ui", "appearance", appearance);
    const look = (tries: number) => path.join(shots, `${tries % 2}.png`);
    for (let tries = 0; tries < TURN_TRIES; tries++) {
      yield* sim("wait", "still", "10").pipe(Effect.ignore);
      yield* sim("screenshot", look(tries));
      if (
        tries > 0 &&
        (yield* differs(before, look(tries), percent)) &&
        !(yield* differs(look(tries - 1), look(tries), 1))
      ) {
        return;
      }
      yield* Effect.sleep("1 second");
    }
    return yield* new ScenarioError({
      message: `The page did not turn ${appearance} and stay so.`,
    });
  });

  const connect = Effect.gen(function* () {
    step = `${phone.saved} connecting`;
    yield* relaunch;
    yield* expected("control:Add environment", 60);
    yield* press("control:Add environment");
    yield* shown("Address");
    const code = yield* demo.pairingCode;
    codes.push(code);
    // The form moves as the keyboard comes up, which loses letters: the cursor goes in first, then the code.
    yield* sim("fill", `Address=${demo.address}`, "Code=");
    yield* sim("wait", "still", "10").pipe(Effect.ignore);
    yield* sim("fill", `Code=${code}`, "--submit");
    // The app closes this page once it is connected.
    yield* sim("expect", "Address", "--gone", "--timeout", "60");
    yield* pressTab("control:Chats");
    yield* expected(THREAD, 60);
  }).pipe(
    Effect.tapError(
      Effect.fnUntraced(function* (error) {
        yield* failed(error);
        yield* sim("fill", "Code=").pipe(Effect.ignore);
        yield* picture(out, `FAILED-${phone.saved}-connecting`).pipe(Effect.ignore);
      }),
    ),
    // A code can still lose letters.
    Effect.retry({ times: 2 }),
  );
  yield* boot;
  yield* connect;

  /** Whether the opened screen stays black. It is fine once two looks in a row are. */
  const staysBlack = Effect.gen(function* () {
    yield* sim("wait", "still", "10").pipe(Effect.ignore);
    let fine = 0;
    for (let looks = 0; looks < BLACK_LOOKS && fine < 2; looks++) {
      if (looks > 0) yield* Effect.sleep("1 second");
      const { stdout } = yield* sim("snapshot");
      fine = isBlack(stdout) ? 0 : fine + 1;
    }
    return fine === 0;
  }).pipe(
    // Why there is no snapshot is for the steps to find out.
    Effect.orElseSucceed(() => false),
  );
  let freshStarts = 0;
  /** Folds or opens the phone. Now and then its opened screen is dead until the next start: false if it stays so. */
  const hold = Effect.fnUntraced(function* (pose: "closed" | "open") {
    yield* fold(pose);
    while (pose === "open" && (yield* staysBlack)) {
      yield* Console.error(`== ${phone.saved}: the opened screen is black`);
      yield* Ref.update(noted, (all) => ({ ...all, blackScreens: all.blackScreens + 1 }));
      if (freshStarts === FRESH_STARTS) return false;
      freshStarts++;
      yield* boot;
      yield* connect;
      yield* fold(pose);
    }
    return true;
  });

  const rounds = [false, true].flatMap((last) =>
    phone.poses.map((pose) => ({
      pose,
      walked: [...pages.entries()].filter(
        ([, page]) => (page.last === true) === last && steps.has(stepName(phone, pose, page)),
      ),
    })),
  );
  for (const { pose, walked } of rounds) {
    if (walked.length === 0) continue;
    if (pose.fold !== undefined && !(yield* hold(pose.fold))) {
      const why = "The opened screen stayed black";
      missed.push(...walked.map(([, page]) => ({ step: stepName(phone, pose, page), why })));
      continue;
    }
    const folder = path.join(out, holds(phone, pose));
    yield* fs.makeDirectory(folder, { recursive: true });
    yield* sim("orientation", pose.turned === true ? "landscapeLeft" : "portrait");

    for (const [index, page] of walked) {
      if (page.last === true) {
        yield* demo.withdrawAll;
        yield* demo.askMerge(`last-${pose.name}`);
      }
      const name = `${index + 1}-${page.name}`;
      step = stepName(phone, pose, page);
      const [tab, ...rest] = page.press;
      const last = rest.findLast((target) => typeof target === "string");
      const shows = Effect.gen(function* () {
        if (page.shows !== undefined) yield* shown(page.shows);
      });
      // Now and then VoiceOver's press does nothing to a row on a simulated Duo, where a finger opens it.
      // Should the page still not come, the row can stand where no finger reaches it, at an edge or under
      // the title, as `scroll-to` stops once its middle is on the screen: it is moved and touched again.
      const touch = Effect.fnUntraced(function* (target: string, missing: { message: string }) {
        const stood: string[] = [];
        const tap = Effect.gen(function* () {
          stood.push(yield* lineOf(target));
          yield* sim("tap", target);
          yield* shows;
        });
        const move = Effect.gen(function* () {
          // Looking for the page left the list somewhere else.
          yield* shown(target);
          yield* sim("scroll", "down", "0.3").pipe(Effect.ignore);
          if (!(yield* succeeds(expected(target, 2)))) yield* lookBackUp(target);
        });
        yield* sim("scroll-to", target).pipe(Effect.ignore);
        yield* tap.pipe(
          Effect.catch(() => move.pipe(Effect.andThen(tap))),
          // Why the second touch didn't help is the same again, or that the row is gone.
          Effect.tapError((error) => Console.error(`== ${step}, touched again: ${says(error)}`)),
          Effect.mapError(
            () =>
              new ScenarioError({
                message: `${missing.message} Before each touch, ${target} was: ${stood.join("; then: ")}`,
              }),
          ),
        );
        yield* Ref.update(noted, (all) =>
          all.touched.includes(step) ? all : { ...all, touched: [...all.touched, step] },
        );
      });
      const opened =
        last === undefined ? shows : shows.pipe(Effect.catch((error) => touch(last, error)));
      const ready = Effect.fnUntraced(function* (showing: typeof opened) {
        yield* showing;
        if (page.gone !== undefined) yield* goneBy(page.gone);
      });
      const open = openTab(tab).pipe(
        Effect.andThen(Effect.forEach(rest, press, { discard: true })),
        Effect.andThen(ready(opened)),
      );
      yield* Effect.gen(function* () {
        yield* open.pipe(
          Effect.catch((error) =>
            failed(error).pipe(Effect.andThen(relaunch), Effect.andThen(open)),
          ),
        );
        const light = yield* picture(folder, `${name}-light`);
        yield* turn("dark", path.join(folder, `${name}-light.png`), page.turns);
        yield* ready(shows);
        const dark = yield* picture(folder, `${name}-dark`);
        yield* turn("light", path.join(folder, `${name}-dark.png`), page.turns);
        if ([light, dark].some((screen) => COVERED_FIELD.test(screen))) {
          if (!KNOWN_FAULTS.includes(step)) {
            return yield* new ScenarioError({ message: "The field that is typed in is covered." });
          }
          yield* Ref.update(noted, (all) => ({ ...all, knownFaults: [...all.knownFaults, step] }));
        }
        // A tab opens on the page it was left on, and the keyboard covers the tabs.
        yield* activate("control:Dismiss keyboard").pipe(Effect.ignore);
        const uncovered = yield* succeeds(sim("expect", "key:space", "--gone", "--timeout", "10"));
        yield* activate("id:BackButton").pipe(Effect.ignore);
        yield* look;
        // The model picker is a sheet over the tabs with no button to close it: only a new start does.
        const tabs = expected(tab, 2).pipe(Effect.catch(() => expected("control:Show sidebar", 2)));
        if (!uncovered || !(yield* succeeds(tabs))) yield* relaunch.pipe(Effect.ignore);
      }).pipe(
        Effect.catch(
          Effect.fnUntraced(function* (error) {
            missed.push({ step, why: says(error) });
            yield* failed(error);
            yield* picture(folder, `FAILED-${name}`).pipe(Effect.ignore);
            // So that the next page doesn't fail for this one.
            yield* sim("ui", "appearance", "light").pipe(Effect.ignore);
            yield* relaunch.pipe(Effect.ignore);
          }),
        ),
      );
      if (page.name === "answered") yield* demo.askMerge(`merge-${pose.name}`);
      yield* Effect.log(`${phone.saved} ${pose.name} ${page.name}`);
    }
  }
  return missed;
}, Effect.scoped);

/** One line for GitHub, which takes 140 characters: names of steps, never what a phone said. */
export const statusLine = (
  total: number,
  { missed, lostPresses, knownFaults, crashes, blackScreens, goneSidebars, touched }: Walked,
  /** How many steps were walked a second time; undefined on the first walk. */
  again?: number,
) => {
  if (missed.length > 0) {
    const named = missed.slice(0, 2).map(({ step }) => step);
    const more = missed.length > named.length ? ` and ${missed.length - named.length} more` : "";
    const twice = again === undefined ? "" : ", also when tried again";
    return `Missed ${missed.length} of ${total} steps${twice}: ${named.join(", ")}${more}`;
  }
  const alone = again === undefined ? "" : `, ${again} when retried`;
  const lost = lostPresses === 0 ? "" : `. Lost presses: ${lostPresses}`;
  const known = knownFaults.length === 0 ? "" : `. Known faults: ${knownFaults.length}`;
  const crashed = crashes.length === 0 ? "" : `. Crashes: ${crashes.length}`;
  const black = blackScreens === 0 ? "" : `. Black screens: ${blackScreens}`;
  const sidebars = goneSidebars.length === 0 ? "" : `. No sidebar: ${goneSidebars.length}`;
  const touches = touched.length === 0 ? "" : `. By touch: ${touched.length}`;
  return `All ${total} steps passed${alone}${lost}${known}${crashed}${black}${sidebars}${touches}`;
};

const check = Effect.fn("check")(function* (options: {
  readonly app: string;
  readonly out: string;
  readonly commit: string;
  readonly build: string;
  readonly ownPages: string;
  readonly again: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const save = (name: string, text: string) =>
    fs.writeFileString(path.join(options.out, name), `${text}\n`);
  const own = yield* readOwnPages(
    options.ownPages,
    PAGES.map(({ name }) => name),
  ).pipe(
    Effect.tapErrorTag("OwnPagesError", ({ file }) =>
      save("status.txt", `Can't use the steps in ${file}`),
    ),
  );
  const pages: ReadonlyArray<Page> = [...PAGES, ...own];
  const all = PHONES.flatMap((phone) => stepsOf(phone, pages));

  const walkedFile = path.join(options.out, "walked.json");
  const before = options.again
    ? yield* fs.readFileString(walkedFile).pipe(Effect.flatMap(decodeWalked))
    : undefined;
  const steps = new Set(before?.missed.map(({ step }) => step) ?? all);

  const noted = yield* Ref.make<Noted>({
    lostPresses: before?.lostPresses ?? 0,
    goneSidebars: before?.goneSidebars ?? [],
    touched: before?.touched ?? [],
    knownFaults: before?.knownFaults ?? [],
    crashes: before?.crashes ?? [],
    blackScreens: before?.blackScreens ?? 0,
  });
  const missed = yield* Effect.forEach(
    PHONES.filter((phone) => stepsOf(phone, pages).some((step) => steps.has(step))),
    (phone) =>
      startDemo(phone.port, {
        browser: pages.some(
          (page) =>
            page.press.includes(BROWSER_CHAT) &&
            stepsOf(phone, [page]).some((step) => steps.has(step)),
        ),
      }).pipe(
        Effect.flatMap((demo) => photograph(phone, demo, { ...options, pages, steps, noted })),
        Effect.scoped,
        // The other phone's pictures are still worth having. No step of this one counts.
        Effect.catch((error) =>
          Effect.succeed(
            stepsOf(phone, pages)
              .filter((step) => steps.has(step))
              .map((step) => ({ step, why: `The ${phone.saved} stopped: ${says(error)}` })),
          ),
        ),
      ),
    // A step is tried again alone: a busy machine is one reason to miss it.
    { concurrency: options.again ? 1 : "unbounded" },
  );
  const walked: Walked = { ...(yield* Ref.get(noted)), missed: missed.flat() };
  // Nothing is known of the steps then, and trying them again alone would only wait once more.
  const tooBusy = walked.missed.some(({ why }) => TOO_BUSY.test(why));
  const line = tooBusy
    ? "The machine was too busy to start a phone. Start it again later"
    : statusLine(all.length, walked, before?.missed.length);
  const fixed = KNOWN_FAULTS.filter(
    (step) =>
      !walked.knownFaults.includes(step) && !walked.missed.some((miss) => miss.step === step),
  );
  const reasons = (misses: Walked["missed"]) =>
    [...new Set(misses.map(({ why }) => why))].map(
      (why) =>
        `- ${misses
          .filter((miss) => miss.why === why)
          .map(({ step }) => step)
          .join(", ")}: ${why}`,
    );
  const report = [
    `Commit ${options.commit}`,
    `Its native parts are those of the simulator build of ${options.build}.`,
    line,
    ...reasons(walked.missed),
    ...walked.crashes.map((crash) => `The app crashed in ${crash}`),
    `Lost tab presses, pressed again: ${walked.lostPresses}`,
    ...walked.goneSidebars.map((name) => `The sidebar was gone but taken for open in ${name}`),
    ...(walked.touched.length === 0
      ? []
      : [`Opened only by a touch: ${walked.touched.join(", ")}`]),
    `Opened screens that stayed black, the simulator's fault: ${walked.blackScreens}`,
    ...(walked.knownFaults.length === 0
      ? []
      : [
          `Known fault, not counted as missed: the field that is typed in is covered in ${walked.knownFaults.join(", ")}`,
        ]),
    ...(fixed.length === 0
      ? []
      : [`No longer covered, so take them off KNOWN_FAULTS in check.ts: ${fixed.join(", ")}`]),
    ...(before === undefined ? [] : ["Missed the first time:", ...reasons(before.missed)]),
  ].join("\n");
  if (!tooBusy) yield* save("walked.json", yield* encodeWalked(walked));
  yield* save("report.txt", report);
  yield* save("status.txt", line);
  yield* Console.error(report);
  if (walked.missed.length > 0) return yield* new ScenarioError({ message: line });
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
        ownPages: Flag.String("own-pages").pipe(
          Flag.withDescription("A folder of a pull request's own steps; it may be missing"),
        ),
        again: Flag.Boolean("again").pipe(
          Flag.withDescription("Walk only what the last walk missed, one phone at a time"),
          Flag.withDefault(false),
        ),
      },
      check,
    ),
    { version: "0.0.0" },
  ).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
