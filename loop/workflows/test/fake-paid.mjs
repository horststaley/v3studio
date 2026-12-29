// A stand-in for a project's program for paid experiments, written for these tests alone: it
// trains nothing and charges nothing. The test's folder, named in `control.txt` beside it, holds
// `script.json`, which says how it behaves, and gets a line in `calls.jsonl` for each call, in
// `starts` for each training begun and in `stopped` each time it says that all is stopped.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { PLAN_NAMES } from "./beside.mjs";

const control = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "control.txt"), "utf8");
const script = JSON.parse(NodeFS.readFileSync(NodePath.join(control, "script.json"), "utf8"));
const [command, ...args] = process.argv.slice(2);
const log = (file, line) => NodeFS.appendFileSync(NodePath.join(control, file), `${line}\n`);
const calls = NodeFS.existsSync(NodePath.join(control, "calls.jsonl"))
  ? NodeFS.readFileSync(NodePath.join(control, "calls.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line).command)
  : [];
const before = calls.filter((one) => one === command).length;
log("calls.jsonl", JSON.stringify({ command, args, env: Object.keys(process.env).sort() }));
// Every call writes an error, which no page, card or message may show.
process.stderr.write(`${script.secret}\n`);
// A test may hold the program up from a call on, by its number, until it takes the file away.
const hold = NodePath.join(control, "hold");
while (NodeFS.existsSync(hold) && calls.length + 1 >= Number(NodeFS.readFileSync(hold, "utf8"))) {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

/** What goes wrong with this call: by command, one a call, the last again where it `lasts`. */
const faults = script.faults?.[command] ?? [];
const fault = faults[before] ?? (script.lasts?.includes(command) ? faults.at(-1) : undefined);

const end = (code, answer) => {
  // After its work, as an answer lost on the way.
  if (fault === "lost") process.kill(process.pid, "SIGKILL");
  if (fault === "garbage") {
    process.stdout.write("Traceback: no JSON");
    process.exit(0);
  }
  if (fault === "misfit") {
    process.stdout.write(JSON.stringify({ state: "sideways" }));
    process.exit(0);
  }
  process.stdout.write(JSON.stringify(answer));
  process.exit(code);
};
if (fault === "bare") process.exit(1);
if (fault?.startsWith("broken: ")) {
  process.stdout.write(JSON.stringify({ why: fault.slice(8) }));
  process.exit(1);
}
if (fault?.startsWith("refuse: ")) {
  process.stdout.write(JSON.stringify({ why: fault.slice(8) }));
  process.exit(3);
}
if (fault === "hang") await new Promise((resolve) => setTimeout(resolve, 60_000));

if (command === "bill") {
  end(0, {
    state: script.bill ?? "fine",
    billed_micro_usd: script.billed ?? 1_500_000,
    recorded_micro_usd: script.recorded ?? 1_500_000,
  });
}

const [dir] = args;
const flag = (name) => args[args.indexOf(name) + 1];
const file = NodePath.join(dir, "state.json");
const state = NodeFS.existsSync(file)
  ? JSON.parse(NodeFS.readFileSync(file, "utf8"))
  : { plans: 0, at: 0, stops: 0, started: false, stopped: false };
const save = () => NodeFS.writeFileSync(file, JSON.stringify(state));
const parts = script.parts ?? [
  ["train", 1, 2, 400_000],
  ["train", 2, 2, 800_000],
  ["load", 0, 0, 900_000],
  ["score", 5, 10, 1_000_000],
  ["unload", 0, 0, 1_100_000],
  ["report", 0, 0, 1_234_500],
];
const charged = () =>
  state.started ? (parts[Math.min(parts.length, Math.max(1, state.at)) - 1]?.[3] ?? 0) : 0;
const digest = "sha256:0123abcd";

if (command === "plan") {
  const plan = JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "plan.json"), "utf8"));
  const names = Object.keys(plan).sort();
  if (JSON.stringify(names) !== JSON.stringify(PLAN_NAMES)) {
    end(3, { why: `plan.json has ${names.join(", ")}` });
  }
  state.plans++;
  save();
  if (state.plans <= (script.plans ?? 1)) end(0, { state: "working" });
  end(0, {
    state: "ready",
    most_micro_usd: script.price ?? 1_900_000,
    rule: script.rule ?? "Better means at least two points more on the test questions.",
    digest,
  });
}

if (command === "go") {
  if (state.stopped) end(3, { why: "it was stopped" });
  if (flag("--plan") !== digest) end(3, { why: "that isn't the plan" });
  if (!state.started) {
    state.started = true;
    log("starts", dir);
  }
  const part = parts[state.at];
  state.at++;
  save();
  if (part === undefined) {
    end(
      0,
      script.failed === undefined
        ? {
            state: "done",
            report: {
              verdict: script.verdict ?? "improvement",
              lines: script.lines ?? ["12 points more than before, 4 to 19 with 95% confidence"],
              charged_micro_usd: charged(),
              seconds: 11_220,
            },
          }
        : { state: "failed", why: script.failed, charged_micro_usd: charged() },
    );
  }
  const [phase, done, of, cost] = part;
  end(0, { state: "working", phase, done, of, charged_micro_usd: cost });
}

if (command === "stop") {
  state.stops++;
  if (state.stops <= (script.stops ?? 1)) {
    save();
    end(0, { state: "working" });
  }
  state.stopped = true;
  save();
  log("stopped", dir);
  end(0, { state: "stopped", charged_micro_usd: charged() });
}
process.exit(2);
