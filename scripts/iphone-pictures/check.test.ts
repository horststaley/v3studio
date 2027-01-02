import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { PAGES, type Phone, photograph, statusLine, stepsOf, TOO_BUSY } from "./check.ts";
import { readOwnPages } from "./own-pages.ts";

const PHONE: Phone = { saved: "duo", port: 1, poses: [{ name: "open", fold: "open" }] };
const CODE = "SECRETCODE12";
const TAB_GONE = /--label .* --gone/;

/**
 * Stands in for x86sim: every command works but those `fails` picks, which print their arguments. A
 * page looks another way once it is dark, or light again, and then stays so; `fails` turns that around.
 */
const walk = Effect.fnUntraced(function* (
  fails: (call: string) => boolean,
  {
    screen = "" as string | ((call: string) => string),
    pages = PAGES,
    steps = stepsOf(PHONE, pages),
    signal = "SIGSEGV",
  } = {},
  /** Whether the app ends by itself at a command; nothing shows until it is started again. */
  crashes: (call: string) => boolean = () => false,
) {
  const fs = yield* FileSystem.FileSystem;
  const out = yield* fs.makeTempDirectoryScoped({ prefix: "iphone-pictures-test-" });
  const calls: string[] = [];
  let running = false;
  let gone = false;
  let exits = 0;
  // How the app ended shows two looks late.
  let ends = ["", "", ""];
  const state = () => {
    ends = [...ends.slice(1), ends.at(-1)!];
    return `App: ${running ? "running, pid 7 foreground, 90 MB" : "installed, not running"}${ends[0]}`;
  };
  const spawner = ChildProcessSpawner.make((command) => {
    const call = ChildProcess.isStandardCommand(command) ? command.args.join(" ") : "";
    const crash = running && crashes(call);
    if (crash) gone = true;
    const idle = !running && call.includes(" terminate ");
    if (running && (crash || call.includes(" terminate "))) {
      running = false;
      exits++;
      const end = crash ? `${signal} at ${exits}\n  reason: a bad pointer` : `SIGKILL at ${exits}`;
      ends = [...ends.slice(0, 2), `\n  last exit: ${end}`];
    }
    if (call.includes(" app ")) {
      running = true;
      gone = false;
    }
    const shown = typeof screen === "string" ? screen : screen(call);
    const printed = call.includes(" app-state ")
      ? state()
      : call + (idle ? " was not running (nothing to terminate)" : shown);
    calls.push(call.replace("--phone run-duo ", "").replace(`${out}/`, ""));
    const code = ChildProcessSpawner.ExitCode(
      (gone && call.includes(" expect ")) ||
        fails(call) !== /^compare .*-(light|dark)\.png/.test(call)
        ? 1
        : 0,
    );
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(code),
        exitStatus: Effect.succeed({ _tag: "Exited", code }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(printed)),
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
    withdrawAll: Effect.sync(() => void calls.push("withdraw every question")),
    refillLogins: Effect.sync(() => void calls.push("refill the logins")),
  };
  const noted = yield* Ref.make({
    lostPresses: 0,
    goneSidebars: [] as ReadonlyArray<string>,
    knownFaults: [] as ReadonlyArray<string>,
    crashes: [] as ReadonlyArray<string>,
    blackScreens: 0,
    touched: [] as ReadonlyArray<string>,
  });
  const missed = yield* photograph(PHONE, demo, {
    app: "/app",
    out,
    pages,
    steps: new Set(steps),
    noted,
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(Clock.Clock, { ...(yield* Clock.Clock), sleep: () => Effect.void }),
    Effect.catch((error) => Effect.succeed([{ step: "", why: error.message }])),
  );
  return { calls, missed, ...(yield* Ref.get(noted)) };
});

it.layer(NodeServices.layer)("iphone-pictures check", (it) => {
  it.effect("takes each page's picture in light and dark once the page shows what it should", () =>
    Effect.gen(function* () {
      const { calls, missed } = yield* walk(() => false);
      assert.deepEqual(missed, []);
      let last = 0;
      for (const [index, page] of PAGES.entries()) {
        for (const appearance of ["light", "dark"]) {
          const picture = `screenshot duo-open/${index + 1}-${page.name}-${appearance}.png`;
          const at = calls.indexOf(picture);
          const turned = calls.slice(0, at).findLast((call) => call.startsWith("ui appearance"));
          assert.equal(turned, `ui appearance ${appearance}`, picture);
          const since = calls.slice(last, at);
          last = at;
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
      const { calls, missed } = yield* walk((call) => call.includes("expect DEMO-15"));
      assert.lengthOf(missed, 1);
      assert.equal(missed[0]?.step, "duo-open workflows");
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

  it.effect("brings back what a step deleted before it is tried again", () =>
    Effect.gen(function* () {
      let tries = 0;
      const press = "ax-action activate Merge DEMO-12";
      const { calls, missed } = yield* walk((call) => call.includes(press) && ++tries === 1, {
        steps: ["duo-open card"],
      });
      assert.deepEqual(missed, []);
      const between = calls.slice(calls.indexOf(press), calls.lastIndexOf(press));
      assert.include(between, "refill the logins");
    }).pipe(Effect.scoped),
  );

  it.effect("opens the sidebar for the tabs, also when the app is still starting", () =>
    Effect.gen(function* () {
      // Neither the tab nor the sidebar's button is there at first.
      let presses = 0;
      const { calls, missed } = yield* walk((call) => {
        if (call.includes("activate control:Show sidebar")) return ++presses < 3;
        return call.includes("expect control:Workflows") && presses < 3;
      });
      assert.deepEqual(missed, []);
      assert.equal(presses, 3);
      assert.include(calls, "ax-action activate control:Workflows");
      assert.notInclude(calls.join("\n"), "FAILED");
    }).pipe(Effect.scoped),
  );

  it.effect("starts the app again when a page leaves something over the tabs", () =>
    Effect.gen(function* () {
      const starts = (calls: ReadonlyArray<string>) =>
        calls.filter((call) => call.startsWith("app ")).length;
      const usual = yield* walk(() => false);
      assert.equal(starts(usual.calls), 1);
      // The keyboard that doesn't go.
      const keyboard = yield* walk((call) => call.includes("expect key:space --gone"), {
        steps: ["duo-open chats"],
      });
      assert.deepEqual(keyboard.missed, []);
      assert.equal(starts(keyboard.calls), 2);
      // A sheet that hides the tabs and the sidebar's button until the app starts again.
      let sheet = false;
      const picker = yield* walk(
        (call) => {
          if (call.includes("screenshot")) sheet = true;
          if (call.includes(" app ")) sheet = false;
          return sheet && /expect control:(Workflows|Show sidebar)/.test(call);
        },
        { steps: ["duo-open workflow-model", "duo-open workflows"] },
      );
      assert.deepEqual(picker.missed, []);
      assert.equal(starts(picker.calls), 3);
      assert.isFalse(picker.calls.some((call) => call.includes("FAILED")));
    }).pipe(Effect.scoped),
  );

  it.effect("deletes the phone and never shows the pairing code when connecting fails", () =>
    Effect.gen(function* () {
      // The stand-in prints each call, as x86sim prints the screen: with the code in it.
      const { calls, missed } = yield* walk((call) => call.includes(CODE));
      assert.lengthOf(missed, 1);
      assert.include(missed[0]?.why, "(the pairing code)");
      assert.notInclude(missed[0]?.why, CODE);
      assert.equal(calls.at(-1), "device delete run-duo --stop");
    }).pipe(Effect.scoped),
  );

  it.effect.each([CODE, "SECRTCDE12", "ERC12"])(
    "takes no picture with %s of the code on the screen",
    (left) =>
      Effect.gen(function* () {
        const screen = ` value="${left}"`;
        const { calls, missed } = yield* walk((call) => call.includes("--gone"), { screen });
        assert.notInclude(missed[0]?.why, left);
        assert.include(calls, "snapshot");
        assert.isFalse(calls.some((call) => call.startsWith("screenshot")));
      }).pipe(Effect.scoped),
  );

  it.effect("presses a tab until it is selected, and counts the presses that were lost", () =>
    Effect.gen(function* () {
      let selected = 0;
      const { missed, lostPresses } = yield* walk((call) => {
        // Not after the first two presses; the tab is then still there.
        if (call.includes("--selected")) return ++selected <= 2;
        return TAB_GONE.test(call);
      });
      assert.deepEqual(missed, []);
      assert.equal(lostPresses, 2);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    ["control:PRs", "control:Issues", "Issues, switch list", "control:Pull requests"],
    ["control:Issues", "control:PRs", "Pull requests, switch list", "control:Issues"],
  ] as const)(
    "switches the tab that PRs and Issues share to %s, only if it must",
    ([tab, other, menu, list]) =>
      Effect.gen(function* () {
        const pages = [{ name: "list", press: [tab] as const, shows: "a row" }];
        const pressed = (calls: ReadonlyArray<string>) =>
          calls
            .slice(calls.indexOf(`flow run run-duo.json`))
            .filter((call) => call.startsWith("ax-action activate"))
            .map((call) => call.replace("ax-action activate ", ""));
        // What the tab says, and what is in the menu once that is open.
        let shows: string = other;
        let open = false;
        const switched = yield* walk(
          (call) => {
            if (call.includes(`activate ${menu}`)) open = true;
            if (open && call.includes(`activate ${list}`)) shows = tab;
            return (
              (call.includes(`expect ${tab} `) && shows !== tab && !(open && list === tab)) ||
              (call.includes(`expect ${other} `) && shows !== other)
            );
          },
          { pages },
        );
        assert.deepEqual(switched.missed, []);
        assert.include(pressed(switched.calls).join(" > "), [other, menu, list, tab].join(" > "));
        const already = yield* walk((call) => call.includes(`expect ${other} `), { pages });
        assert.deepEqual(already.missed, []);
        assert.notInclude(pressed(already.calls), menu);
        // A list that never comes is missed.
        const never = yield* walk((call) => call.includes(`expect ${tab} `), { pages });
        assert.lengthOf(never.missed, 1);
      }).pipe(Effect.scoped),
  );

  it.effect("opens the workflow settings from the bar's menu, only where the bar has one", () =>
    Effect.gen(function* () {
      const steps = ["duo-open workflow-settings"];
      const menu = "tap control:More actions";
      const settings = "ax-action activate control:Workflow settings";
      let open = false;
      const folded = yield* walk(
        (call) => {
          if (call.includes("tap control:More actions")) open = true;
          return !open && call.includes("expect control:Workflow settings");
        },
        { steps },
      );
      assert.deepEqual(folded.missed, []);
      assert.isAbove(folded.calls.indexOf(settings), folded.calls.indexOf(menu));
      assert.include(folded.calls, menu);
      const wide = yield* walk(() => false, { steps });
      assert.include(wide.calls, settings);
      assert.notInclude(wide.calls, menu);
      // Settings that are in neither are missed.
      const never = yield* walk((call) => call.includes("expect control:Workflow settings"), {
        steps,
      });
      assert.lengthOf(never.missed, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("opens a sidebar that is gone while its button says it is open, and counts that", () =>
    Effect.gen(function* () {
      const pages = [{ name: "list", press: ["control:PRs"] as const, shows: "a row" }];
      // The app takes the sidebar for open, and only a second press brings it back.
      let button = "Hide";
      let there = false;
      const gone = yield* walk(
        (call) => {
          const pressed = /activate control:(Hide|Show) sidebar/.exec(call)?.[1];
          if (pressed !== undefined && pressed !== button) return true;
          if (pressed === "Show") there = true;
          if (pressed !== undefined) button = pressed === "Hide" ? "Show" : "Hide";
          if (/expect control:(Hide|Show) sidebar/.test(call)) return !call.includes(button);
          return !there && /expect control:(Chats|Issues|Needs you|PRs) /.test(call);
        },
        { pages },
      );
      assert.deepEqual(gone.missed, []);
      assert.lengthOf(gone.goneSidebars, 1);
      // A sidebar that is there stays as it is.
      const fine = yield* walk((call) => call.includes("Show sidebar"), { pages });
      assert.deepEqual([fine.missed, fine.goneSidebars], [[], []]);
    }).pipe(Effect.scoped),
  );

  it.effect("looks back up for a row that scrolling down jumped over, up to the top", () =>
    Effect.gen(function* () {
      const pages = [
        { name: "card", press: ["control:Workflows", "a row"] as const, shows: "a card" },
      ];
      const ups = (calls: ReadonlyArray<string>) =>
        calls.filter((call) => call === "scroll up 0.5").length;
      // The list stands at its end, and `top` scrolls up is all there is of it.
      const list = (row: number, top: number) => {
        let up = 0;
        return walk(
          (call) => {
            if (call.includes("scroll up")) up = Math.min(up + 1, top);
            return call.includes("expect a row") && up !== row;
          },
          { pages, screen: () => ` at ${up}` },
        );
      };
      const found = yield* list(3, 5);
      assert.deepEqual([found.missed, ups(found.calls)], [[], 3]);
      assert.isAbove(
        found.calls.indexOf("ax-action activate a row"),
        found.calls.lastIndexOf("scroll up 0.5"),
      );
      assert.isBelow(found.calls.indexOf("scroll down 0.3"), found.calls.indexOf("scroll up 0.5"));
      // Both tries of the step: the second starts at the top, where the first ended.
      const never = yield* list(99, 5);
      assert.deepEqual([never.missed.length, ups(never.calls)], [1, 6 + 1]);
      const long = yield* list(99, 99);
      assert.deepEqual([long.missed.length, ups(long.calls)], [1, 10 + 10]);
    }).pipe(Effect.scoped),
  );

  it.effect("touches what it pressed last when the page doesn't come, and names the step", () =>
    Effect.gen(function* () {
      const steps = ["duo-open card"];
      const press = "ax-action activate Merge DEMO-12";
      const touch = "tap Merge DEMO-12";
      const taps = (calls: ReadonlyArray<string>) =>
        calls.filter((call) => call.startsWith("tap "));
      const page = "expect control:Hold ";
      let touched = false;
      const lost = yield* walk(
        (call) => {
          if (call.includes(touch)) touched = true;
          return !touched && call.includes(page);
        },
        { steps },
      );
      assert.deepEqual([lost.missed, lost.touched], [[], steps]);
      assert.deepEqual(taps(lost.calls), [touch]);
      assert.isAbove(lost.calls.indexOf(touch), lost.calls.indexOf(press));
      // A press that worked is the only one.
      const fine = yield* walk(() => false);
      assert.deepEqual([taps(fine.calls), fine.touched], [[], []]);
      // A touch that doesn't help, or finds nothing to touch, leaves the step missed for the same reason.
      for (const fails of [page, /expect control:Hold |tap /]) {
        const never = yield* walk((call) => call.search(fails) >= 0, { steps });
        assert.lengthOf(never.missed, 1);
        assert.include(never.missed[0]?.why, page);
        assert.deepEqual(never.touched, []);
      }
      // A row at the screen's edge is moved before it is touched again, and up again if it is gone then.
      for (const gone of [false, true]) {
        let at = 0;
        const edge = yield* walk(
          (call) => {
            if (call.includes("scroll-to")) at = 0;
            if (call.includes("scroll down")) at = gone ? 2 : 1;
            if (call.includes("scroll up")) at = 1;
            const opens = call.includes(touch) && at === 1;
            if (opens) at = 9;
            if (call.includes("expect Merge DEMO-12")) return at === 2;
            return call.includes(page) && at !== 9;
          },
          { steps, screen: () => ` at ${at}` },
        );
        assert.deepEqual([edge.missed, edge.touched], [[], steps]);
        assert.deepEqual(taps(edge.calls), [touch, touch]);
      }
      // A miss says where the row stood before each touch.
      const row = '@e7 button "Merge DEMO-12?" (0,780 400x44) [covered]';
      const told = yield* walk((call) => call.includes(page), {
        steps,
        screen: (call: string) => (call.includes("snapshot") ? `\n  ${row}\n@e8 text "More"` : ""),
      });
      assert.lengthOf(told.missed, 1);
      assert.include(told.missed[0]?.why, `Merge DEMO-12 was: ${row}; then: ${row}`);
      assert.notInclude(told.missed[0]?.why, "More");
      // A tab has its own way to be pressed again.
      const tab = yield* walk((call) => call.includes("expect DEMO-15"));
      assert.deepEqual([tab.missed.length, taps(tab.calls), tab.touched], [1, [], []]);
    }).pipe(Effect.scoped),
  );

  it.effect("doesn't press again when the page took the tabs away", () =>
    Effect.gen(function* () {
      const { missed, lostPresses } = yield* walk((call) => call.includes("--selected"));
      assert.deepEqual(missed, []);
      assert.equal(lostPresses, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("misses every step when no press selects the tab", () =>
    Effect.gen(function* () {
      const { missed, lostPresses } = yield* walk(
        (call) => call.includes("--selected") || TAB_GONE.test(call),
      );
      assert.match(missed[0]?.why ?? "", /Chats tab was pressed 5 times/);
      // The phone never connected, and the lost presses of its three tries still count.
      assert.equal(lostPresses, 12);
    }).pipe(Effect.scoped),
  );

  it.effect("walks only the steps it is given, under the same names", () =>
    Effect.gen(function* () {
      const { calls, missed } = yield* walk(() => false, { steps: ["duo-open workflows"] });
      assert.deepEqual(missed, []);
      assert.deepEqual(
        calls.filter((call) => call.startsWith("screenshot duo-open/")),
        ["screenshot duo-open/7-workflows-light.png", "screenshot duo-open/7-workflows-dark.png"],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("takes the dark picture once the screen has turned dark and stopped changing", () =>
    Effect.gen(function* () {
      // As light as before on the first two looks, then twice still changing.
      let light = 0;
      let changing = 0;
      const { calls, missed } = yield* walk(
        (call) => {
          if (!call.startsWith("compare")) return false;
          return call.includes("-light.png") ? ++light <= 2 : ++changing <= 2;
        },
        { steps: ["duo-open chats"] },
      );
      assert.deepEqual(missed, []);
      const dark = calls.slice(calls.indexOf("ui appearance dark"));
      const looks = dark.slice(0, dark.indexOf("screenshot duo-open/1-chats-dark.png"));
      assert.lengthOf(
        looks.filter((call) => call.startsWith("screenshot")),
        6,
      );
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    ["stays light", /^compare .*-light\.png/],
    ["never stops changing", /^compare (?!.*-light\.png)/],
  ] as const)("misses a page that %s when it should be dark", ([, turned]) =>
    Effect.gen(function* () {
      const steps = ["duo-open chats"];
      const { calls, missed } = yield* walk((call) => turned.test(call), { steps });
      assert.match(missed[0]?.why ?? "", /did not turn dark/);
      assert.notInclude(calls, "screenshot duo-open/1-chats-dark.png");
    }).pipe(Effect.scoped),
  );

  it.effect("misses a page whose picture has another size when it should be dark", () =>
    Effect.gen(function* () {
      const screen = "FAIL sizes differ";
      const { missed } = yield* walk(() => false, { screen, steps: ["duo-open chats"] });
      assert.equal(missed[0]?.why, "The screen changed its size.");
    }).pipe(Effect.scoped),
  );

  it.effect("misses a page whose field is covered", () =>
    Effect.gen(function* () {
      const screen = `\n@e1 textfield "Reason" value="Why" [focused] [covered] (6,5)`;
      const covered = yield* walk(() => false, { screen });
      assert.deepEqual(
        covered.missed.map(({ step }) => step),
        stepsOf(PHONE, PAGES),
      );
      const others = `\n@e1 textfield "Reason" [focused] (6,5)\n@e2 button "Merge it" [covered] (6,9)`;
      const { missed, knownFaults } = yield* walk(() => false, { screen: others });
      assert.deepEqual([missed, knownFaults], [[], []]);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["start run-duo", "install /app"])(
    "starts the phone again when the machine was too busy for: %s",
    (busy) =>
      Effect.gen(function* () {
        let tries = 0;
        const { calls, missed } = yield* walk((call) => call.includes(busy) && ++tries < 3);
        assert.deepEqual(missed, []);
        assert.lengthOf(
          calls.filter((call) => call === "saved restore duo run-duo"),
          3,
        );
        // Three waits of 40 minutes: two hours at most.
        const never = yield* walk((call) => call.includes(busy));
        assert.lengthOf(
          never.calls.filter((call) => call === "start run-duo --wait 2400"),
          3,
        );
        assert.equal(never.calls.at(-1), "device delete run-duo --stop");
      }).pipe(Effect.scoped),
  );

  const BLACK = "\ndevice run-duo · 951x669 pt · inner screen · front com.apple.springboard\n";
  it.effect.each([
    ["never", 0, 0, true],
    ["at its first start", 1, 1, true],
    ["at two starts", 2, 2, true],
    // Once more before the last step, without another fresh start.
    ["at every start", 9, 4, false],
  ] as const)(
    "starts a phone afresh when its opened screen is black %s",
    ([, blackStarts, blackScreens, passes]) =>
      Effect.gen(function* () {
        let starts = 0;
        const ran = yield* walk(() => false, {
          screen: (call: string) => {
            if (call.startsWith("start ")) starts++;
            return call.endsWith(" snapshot") && starts <= blackStarts ? BLACK : "";
          },
        });
        assert.equal(ran.blackScreens, blackScreens);
        assert.equal(starts, Math.min(blackStarts, 2) + 1);
        const installs = ran.calls.filter((call) => call === "install /app");
        assert.lengthOf(installs, starts);
        assert.deepEqual(
          ran.missed,
          passes
            ? []
            : stepsOf(PHONE, PAGES).map((step) => ({
                step,
                why: "The opened screen stayed black",
              })),
        );
        const pictures = ran.calls.filter((call) => call.startsWith("screenshot duo-open/"));
        assert.lengthOf(pictures, passes ? PAGES.length * 2 : 0);
        assert.equal(ran.calls.at(-1), "device delete run-duo --stop");
      }).pipe(Effect.scoped),
  );

  it.effect("keeps a phone whose app is only slow, or whose screen comes up late", () =>
    Effect.gen(function* () {
      // As in a real run: the app was still coming up, and the status bar was there.
      const slow = `${BLACK}@e13 element id=STUIStatusBarCombined.wifi [covered] (77,48)\n`;
      assert.equal((yield* walk(() => false, { screen: slow })).blackScreens, 0);
      let looks = 0;
      const late = yield* walk(() => false, {
        screen: (call: string) => (call.endsWith(" snapshot") && ++looks <= 5 ? BLACK : ""),
      });
      assert.deepEqual([late.blackScreens, late.missed], [0, []]);
    }).pipe(Effect.scoped),
  );

  it.effect("names a crash, also when the step passes after it, and no end of its own making", () =>
    Effect.gen(function* () {
      let presses = 0;
      const crashed = yield* walk(
        () => false,
        {},
        (call) => call.includes("activate control:Workflows") && ++presses === 1,
      );
      assert.deepEqual(crashed.missed, []);
      assert.lengthOf(crashed.crashes, 1);
      assert.match(
        crashed.crashes[0]!,
        /^duo-open workflows: last exit: SIGSEGV at \d+ reason: a bad pointer$/,
      );
      // The system's own kill, such as for want of memory, isn't the walk's.
      const killed = yield* walk(
        () => false,
        { steps: ["duo-open chats"], signal: "SIGKILL" },
        (call) => call.includes("activate id:BackButton"),
      );
      assert.match(killed.crashes.join(), /^duo-open chats: last exit: SIGKILL [^,]*$/);
      const last = yield* walk(
        () => false,
        { steps: ["duo-open workflow-model"] },
        (call) => call.includes("activate id:BackButton"),
      );
      assert.deepEqual(last.missed, []);
      assert.match(last.crashes.join(), /^duo-open workflow-model: [^,]*$/);
      // An app that ends at each start is started three times, and not waited for.
      const broken = yield* walk(
        () => false,
        {},
        (call) => call.includes(" app-state "),
      );
      assert.equal(broken.missed[0]?.why, "The app crashed as it started.");
      assert.lengthOf(broken.crashes, 3);
      assert.match(broken.crashes[0]!, /^duo connecting: /);
      const slow = yield* walk((call) => call.includes("expect DEMO-15"));
      assert.lengthOf(slow.missed, 1);
      assert.deepEqual(slow.crashes, []);
    }).pipe(Effect.scoped),
  );

  it("takes only a phone that x86Sim refused to start for a busy machine", () => {
    const refused = "exited with 3: x86sim: not starting run-duo: host limit reached: load 34.2";
    assert.match(`The duo stopped: x86sim start run-duo --wait ${refused}`, TOO_BUSY);
    const step = 'x86sim --phone run-duo expect exited with 1: FAIL "host limit reached"';
    assert.notMatch(step, TOO_BUSY);
    assert.notMatch(`The duo stopped: ${step}`, TOO_BUSY);
  });

  it("says in GitHub's 140 characters what was missed and what a second try changed", () => {
    const miss = (page: string) => ({ step: `duo-open-turned ${page}`, why: "a phone's words" });
    const none = {
      missed: [],
      lostPresses: 0,
      knownFaults: [],
      crashes: [],
      blackScreens: 0,
      goneSidebars: [],
      touched: [],
    };
    assert.equal(statusLine(44, none), "All 44 steps passed");
    assert.equal(
      statusLine(44, { ...none, lostPresses: 3 }, 2),
      "All 44 steps passed, 2 when retried. Lost presses: 3",
    );
    const most = {
      missed: [],
      lostPresses: 1000,
      knownFaults: ["a", "b", "c"],
      crashes: Array.from({ length: 100 }, () => "d"),
      blackScreens: 10,
      goneSidebars: Array.from({ length: 100 }, () => "e"),
      touched: Array.from({ length: 100 }, () => "f"),
    };
    const passed = statusLine(444, most, 400);
    assert.isAtMost(passed.length, 140);
    assert.match(
      passed,
      /: 1000\. Known faults: 3\. Crashes: 100\. Black screens: 10\. No sidebar: 100\. By touch: 100$/,
    );
    const long = statusLine(
      444,
      { ...most, missed: Array.from({ length: 100 }, () => miss("a".repeat(20))) },
      100,
    );
    assert.isAtMost(long.length, 140);
    assert.match(long, /^Missed 100 of 444 steps, also when tried again: .* and 98 more$/);
    assert.notInclude(long, "a phone's words");
  });

  const own = Effect.fnUntraced(function* (text: string) {
    const fs = yield* FileSystem.FileSystem;
    const folder = yield* fs.makeTempDirectoryScoped({ prefix: "iphone-pictures-test-" });
    yield* fs.writeFileString(`${folder}/gen-1.json`, text);
    return yield* readOwnPages(folder, ["chats"]);
  });

  it.effect("walks a pull request's own page on the phones it names", () =>
    Effect.gen(function* () {
      const pages = yield* own(
        `[{ "name": "usage", "press": ["control:Settings", "Usage"], "shows": "14 threads", "on": ["duo-open"] }]`,
      );
      assert.deepEqual(stepsOf(PHONE, pages), ["duo-open usage"]);
      assert.deepEqual(stepsOf({ ...PHONE, saved: "pro" }, pages), []);
      const { calls, missed } = yield* walk((call) => call.includes("expect 14 threads"), {
        pages,
      });
      assert.equal(missed[0]?.step, "duo-open usage");
      assert.include(calls, "ax-action activate Usage");
    }).pipe(Effect.scoped),
  );

  it.effect("waits for less of the screen to turn only on the page that says so", () =>
    Effect.gen(function* () {
      const pages = yield* own(
        `[{ "name": "web", "press": ["control:Chats"], "shows": "Title", "turns": 10 },
          { "name": "other", "press": ["control:Chats"], "shows": "Title" }]`,
      );
      const { calls, missed } = yield* walk(() => false, { pages });
      assert.deepEqual(missed, []);
      const asked = (page: string) =>
        calls.flatMap((call) =>
          call.startsWith("compare") && call.includes(`-${page}-`)
            ? [call.slice(call.indexOf("--threshold"))]
            : [],
        );
      assert.deepEqual(asked("web"), ["--threshold 10%", "--threshold 10%"]);
      assert.deepEqual(asked("other"), ["--threshold 50%", "--threshold 50%"]);
    }).pipe(Effect.scoped),
  );

  it.effect("opens nothing more while what a page wants gone is still there", () =>
    Effect.gen(function* () {
      const pages = yield* own(
        `[{ "name": "next", "press": ["control:Chats", "One", { "gone": "Title" }, "Two"], "shows": "Title" }]`,
      );
      const passed = yield* walk(() => false, { pages });
      assert.deepEqual(passed.missed, []);
      assert.include(passed.calls, "ax-action activate Two");
      const { calls, missed } = yield* walk((call) => call.includes("expect Title --gone"), {
        pages,
      });
      assert.equal(missed[0]?.step, "duo-open next");
      assert.notInclude(calls, "ax-action activate Two");
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    ["no page", "[]"],
    ["a page that shows nothing", `[{ "name": "a", "press": ["control:Settings"] }]`],
    ["no tab first", `[{ "name": "a", "press": ["Settings"], "shows": "b" }]`],
    [
      "a tab that the bar has no room for",
      `[{ "name": "a", "press": ["control:Usage"], "shows": "b" }]`,
    ],
    ["an option of x86sim", `[{ "name": "a", "press": ["control:Settings"], "shows": "--gone" }]`],
    ["a point", `[{ "name": "a", "press": ["control:Settings", "10,20"], "shows": "b" }]`],
    [
      "a point put oddly",
      `[{ "name": "a", "press": ["control:Settings"], "shows": ",1e2 +inf," }]`,
    ],
    [
      "a standing page's name",
      `[{ "name": "chats", "press": ["control:Settings"], "shows": "b" }]`,
    ],
    [
      "a misspelled key",
      `[{ "name": "a", "press": ["control:Settings"], "shows": "b", "goen": "c" }]`,
    ],
  ] as const)("refuses steps with %s", ([, text]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(own(text));
      assert.equal(error._tag, "OwnPagesError");
    }).pipe(Effect.scoped),
  );
});
