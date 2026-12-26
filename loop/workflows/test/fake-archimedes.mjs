// Stand-ins for Archimedes' trainer, controller and evaluator, speaking the command lines and
// files the workflow uses, written for these tests alone. Run as
// `node fake-archimedes.mjs TOOL BUILD_DIR ARGS…`; `BUILD_DIR/fake.json` says how to behave and
// every call is appended to `BUILD_DIR/calls.jsonl`.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const [tool, build, ...args] = process.argv.slice(2);
const script = JSON.parse(NodeFS.readFileSync(NodePath.join(build, "fake.json"), "utf8"));
NodeFS.appendFileSync(
  NodePath.join(build, "calls.jsonl"),
  `${JSON.stringify({ tool, args, env: Object.keys(process.env).sort() })}\n`,
);
const sha256 = (text) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const out = (lines) => process.stdout.write(lines.map((line) => `${line}\n`).join(""));
const fail = (code, message) => {
  process.stderr.write(`${tool}: ${message}\n`);
  process.exit(code);
};
const flag = (name) => {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args[at + 1];
};

/** The round a request id ends with, which the script's faults are keyed by. */
const roundOf = (request) => /-r(\d+)$/.exec(request)?.[1] ?? "";

const trainer = () => {
  const [dir, command, ...rest] = args;
  if (!NodeFS.existsSync(dir)) fail(1, "no such folder");
  const now = Number(flag("--now"));
  const fileOf = (job) => NodePath.join(dir, `${job}.job`);
  const read = (job) =>
    NodeFS.existsSync(fileOf(job))
      ? JSON.parse(NodeFS.readFileSync(fileOf(job), "utf8"))
      : fail(4, `no job ${job}`);
  const write = (job) => NodeFS.writeFileSync(fileOf(job.job), JSON.stringify(job));
  // A job runs a step a second after a second queued, as the trainer's does, or with `instant`
  // is through at once.
  const course = (job, at) => {
    const end = job.cancelledAt ?? Infinity;
    const t = Math.min(at, end);
    let steps = script.instant ? job.steps : Math.max(0, Math.min(t - job.at - 1, job.steps));
    let state = steps === job.steps ? "done" : steps === 0 ? "queued" : "running";
    if (job.fault === "overrun" && steps >= job.steps - 1)
      [steps, state] = [job.steps - 1, "running"];
    if (job.fault === "partial" && steps >= Math.floor(job.steps / 2))
      [steps, state] = [Math.max(1, Math.floor(job.steps / 2)), "failed"];
    if (at >= end && (state === "queued" || state === "running")) state = "cancelled";
    return { state, steps, charged: steps * job.stepCost };
  };
  const show = (job, at) => {
    const now = course(job, at);
    out([
      `job ${job.job}`,
      `state ${now.state}`,
      `steps_done ${now.steps}`,
      `charged_micro_usd ${now.charged}`,
    ]);
  };
  if (command === "submit") {
    const request = flag("--request");
    const job = `job-${sha256(`archimedes-trainer-job\n${request}`).slice(0, 16)}`;
    const asked = {
      seed: flag("--seed"),
      steps: Number(flag("--steps")),
      stepCost: Number(flag("--step-cost")),
      costLimit: Number(flag("--cost-limit")),
    };
    if (asked.steps * asked.stepCost > asked.costLimit)
      fail(3, "the steps would pass the cost limit");
    const fault = script.faults?.[roundOf(request)];
    if (NodeFS.existsSync(fileOf(job))) {
      const had = read(job);
      if (JSON.stringify(had.asked) !== JSON.stringify(asked))
        fail(3, "the request id was used for another request");
      return out([`job ${job}`]);
    }
    write({ job, request, asked, ...asked, at: now, fault });
    if (fault === "lost-reply") process.exit(5);
    return out([`job ${job}`]);
  }
  const job = read(rest[0]);
  if (command === "status") {
    const reads = NodePath.join(build, "status-reads");
    const count = NodeFS.existsSync(reads) ? Number(NodeFS.readFileSync(reads, "utf8")) + 1 : 1;
    NodeFS.writeFileSync(reads, `${count}`);
    if (script.slowStatus?.read === count)
      Atomics.wait(
        new Int32Array(new SharedArrayBuffer(4)),
        0,
        0,
        script.slowStatus.seconds * 1000,
      );
    const damaged = NodePath.join(build, "damaged-left");
    const left = NodeFS.existsSync(damaged)
      ? Number(NodeFS.readFileSync(damaged, "utf8"))
      : (script.damagedStatus ?? 0);
    if (left > 0) {
      NodeFS.writeFileSync(damaged, `${left - 1}`);
      fail(script.statusExit ?? 1, `job file ${job.job} is damaged`);
    }
    return show(job, now);
  }
  if (command === "cancel") {
    if (script.damagedCancel === true) fail(1, `job file ${job.job} is damaged`);
    const failing = NodePath.join(build, "cancel-fails-left");
    const left = NodeFS.existsSync(failing)
      ? Number(NodeFS.readFileSync(failing, "utf8"))
      : (script.cancelFails ?? 0);
    if (left > 0) {
      NodeFS.writeFileSync(failing, `${left - 1}`);
      fail(7, "the cancel broke");
    }
    const at = course(job, now);
    if (job.cancelledAt === undefined && (at.state === "queued" || at.state === "running")) {
      job.cancelledAt = now;
      write(job);
    }
    return show(job, now);
  }
  if (command === "result") {
    if (job.deleted || course(job, now).state !== "done" || job.fault === "no-result")
      fail(3, "the job isn't done");
    if (job.fault === "damaged-result") fail(1, `job file ${job.job} is damaged`);
    const file = NodePath.join(dir, `${job.job}.ckpt`);
    const body = [
      "archimedes-trainer-checkpoint 1",
      `job ${job.job}`,
      `request ${job.request}`,
      `seed ${job.seed}`,
      `steps ${job.steps}`,
      "weights 0000000000000000",
      "",
    ].join("\n");
    const text = `${body}sha256 ${sha256(body)}\n`;
    NodeFS.writeFileSync(
      file,
      job.fault === "bad-checkpoint" ? text.replace("weights 0", "weights 1") : text,
    );
    return out([`job ${job.job}`, `checkpoint ${file}`]);
  }
  if (command === "delete") {
    if ((script.failDelete ?? []).includes(roundOf(job.request)))
      fail(1, `job file ${job.job} is damaged`);
    const already = job.deleted === true;
    job.deleted = true;
    write(job);
    NodeFS.rmSync(NodePath.join(dir, `${job.job}.ckpt`), { force: true });
    return out([`deleted ${job.job}${already ? " already" : ""}`]);
  }
  fail(2, `no command ${command}`);
};

/** The version 2 input file's lines, as the controller reads them. */
const INPUT_LINES = new Set([
  "run",
  "now",
  "max_evidence_age",
  "max_tokens",
  "penalty_per_dollar",
  "remaining_micros",
  "remaining_seconds",
  "spend_limit_micros",
  "elapsed_seconds",
  "time_limit_seconds",
  "rounds_done",
  "round_limit",
  "rounds_without_improvement",
  "patience_rounds",
  "spent_micros",
  "money_limit_micros",
]);

/**
 * The controller's next-experiment and stop rules, as far as these tests need them. It reads only
 * its own file version, `controller.reads` (2 by default), refusing any other with exit 2 as the
 * controller does, and writes a decision of `controller.writes` (2 by default).
 */
const controller = () => {
  const reads = script.controller?.reads ?? 2;
  const lines = NodeFS.readFileSync(args[0], "utf8").split("\n");
  const version = /^archimedes-controller (\d+) input$/.exec(lines[0])?.[1];
  if (version === undefined) fail(2, "not an archimedes-controller input file");
  if (Number(version) !== reads)
    fail(2, `format version ${version}; this reader reads version ${reads} only`);
  const fields = new Map();
  const experiments = [];
  let candidate = false;
  for (const line of lines.slice(1)) {
    const [name, ...values] = line.split(" ");
    if (name === "experiment") experiments.push(values.map(Number));
    else if (name === "candidate") candidate = true;
    else if (name === "end" || name === "") continue;
    else if (!INPUT_LINES.has(name) || fields.has(name))
      fail(2, `an unknown or repeated line: ${name}`);
    else fields.set(name, Number(values[0]));
  }
  const missing = [...INPUT_LINES].find((name) => !fields.has(name));
  if (missing !== undefined) fail(2, `no ${missing} line`);
  const f = (name) => fields.get(name);
  const fits = experiments
    .filter(
      ([, , cost, at, seconds]) =>
        cost <= f("remaining_micros") &&
        seconds <= f("remaining_seconds") &&
        f("now") - at <= f("max_evidence_age"),
    )
    .sort((a, b) => b[1] - a[1] || a[2] - b[2] || a[0] - b[0]);
  const stop =
    f("elapsed_seconds") >= f("time_limit_seconds")
      ? "time"
      : f("rounds_done") >= f("round_limit")
        ? "rounds"
        : f("spent_micros") >= f("money_limit_micros")
          ? "money"
          : f("rounds_without_improvement") >= f("patience_rounds")
            ? "no_improvement"
            : "continue";
  out([
    `archimedes-controller ${script.controller?.writes ?? 2} decision`,
    `run ${f("run")}`,
    `next ${fits.length === 0 ? "none" : fits[0][0]}`,
    `stop ${stop}`,
    `candidate ${candidate ? "keep_not_confirmation" : "none"}`,
    "end",
  ]);
};

const evaluator = () => {
  const outDir = flag("--out");
  const candidate = flag("--candidate");
  // What stands for the task keys: a real evaluator holds them, and they must go nowhere.
  process.stdout.write(`${script.key}\n`);
  if (NodeFS.existsSync(outDir)) fail(1, "the output folder is there already");
  NodeFS.mkdirSync(outDir);
  const plays = script.verdicts?.[candidate] ?? "improvement";
  if (plays === "crash") fail(1, `the arm crashed ${script.key}`);
  if (plays === "no-report") process.exit(0);
  const rejected = plays === "rejected";
  const body = [
    "archimedes-eval-report 1",
    "run eval-1",
    `status ${rejected ? "rejected" : "accepted"}`,
    ...(rejected ? ["reject missing candidate the arm left no artifact"] : []),
    "split dev 0 frozen",
    `key ${script.key}`,
    ...(rejected
      ? []
      : [
          `verdict ${plays === "insufficient" ? "insufficient evidence" : plays} gain at least the minimum useful effect ${script.key}`,
        ]),
    "",
  ].join("\n");
  const sum = sha256(body);
  NodeFS.writeFileSync(
    NodePath.join(outDir, "report.txt"),
    `${body}checksum ${plays === "bad-checksum" ? sum.replace(/^./, sum[0] === "0" ? "1" : "0") : sum}\n`,
  );
  process.exit(rejected ? 3 : 0);
};

({ trainer, controller, evaluator })[tool]();
