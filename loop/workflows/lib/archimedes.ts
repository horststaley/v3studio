// Archimedes' controller, evaluator and stand-in trainer, as the experiment workflow runs them:
// on the server's machine, outside every box, never through a shell, with an environment built
// from nothing. The evaluator holds the task keys in its own process, so only the fields read here
// leave a program, and of its errors one line at most. Used only inside steps.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface Exit {
  /** The exit status, or null when a signal or the time limit ended it. */
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const OUTPUT_MAX = 1 << 20;

/**
 * Runs `file` with `args` in `cwd`, with only a PATH, a language, `HOME`, by default `cwd`, and what
 * `env` adds to them.
 */
export const exec = (
  file: string,
  args: ReadonlyArray<string>,
  cwd: string,
  ms: number,
  {
    home = cwd,
    outputMax = OUTPUT_MAX,
    env = {},
  }: {
    readonly home?: string;
    readonly outputMax?: number;
    readonly env?: Readonly<Record<string, string>>;
  } = {},
) =>
  new Promise<Exit>((resolve, reject) => {
    NodeChildProcess.execFile(
      file,
      args,
      {
        env: { ...env, PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home, LANG: "C.UTF-8" },
        cwd,
        maxBuffer: outputMax,
        timeout: ms,
        killSignal: "SIGKILL",
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error !== null && typeof error.code === "string") {
          return reject(new Error(`${NodePath.basename(file)} didn't run: ${error.code}`));
        }
        resolve({
          code: error === null ? 0 : typeof error.code === "number" ? error.code : null,
          stdout: String(stdout),
          stderr: String(stderr),
        });
      },
    );
  });

/** A program's first line of errors, printable and cut short: never the rest of what it said. */
export const errorLine = (exit: Exit) => {
  const line = (exit.stderr.split("\n").find((one) => one.trim() !== "") ?? "").trim();
  const shown = line.replace(/[^\x20-\x7e]/g, "?");
  const said = shown.length <= 200 ? shown : `${shown.slice(0, 199)}…`;
  const how = exit.code === null ? "was stopped" : `exited ${exit.code}`;
  return said === "" ? how : `${how}: ${said}`;
};

const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
/** The digest of a file's bytes, read as latin1 so each character is one of its bytes. */
const sha256Bytes = (latin1: string) =>
  NodeCrypto.createHash("sha256").update(latin1, "latin1").digest("hex");

const WHOLE = /^(0|[1-9][0-9]*)$/;
/** A plain decimal whole number a JavaScript number holds exactly, or undefined. */
const whole = (text: string | undefined) => {
  if (text === undefined || !WHOLE.test(text)) return undefined;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : undefined;
};

/** `key value` lines, as the trainer prints them; undefined if a key comes twice. */
const keyed = (text: string) => {
  const found = new Map<string, string>();
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const space = line.indexOf(" ");
    const key = space < 0 ? line : line.slice(0, space);
    if (found.has(key)) return undefined;
    found.set(key, space < 0 ? "" : line.slice(space + 1));
  }
  return found;
};

// The stand-in trainer: `trainer DIR submit|status|result|cancel|delete`.

/** The trainer names a request's job by its id alone, so the run knows it before it submits. */
export const jobOf = (request: string) =>
  `job-${sha256(`archimedes-trainer-job\n${request}`).slice(0, 16)}`;

export interface JobRequest {
  readonly request: string;
  readonly seed: number;
  readonly steps: number;
  readonly stepCost: number;
  readonly costLimit: number;
}

export type Submitted =
  | { readonly kind: "taken"; readonly job: string }
  | { readonly kind: "refused"; readonly why: string };

const TRAINER_MS = 60_000;

/**
 * Submits `job`, or finds the one its request id already took. A lost reply (exit 5) fails, so
 * the caller asks again with the same request, which takes nothing more.
 */
export const submit = async (trainer: string, dir: string, now: number, job: JobRequest) => {
  const exit = await exec(
    trainer,
    [
      dir,
      "submit",
      "--now",
      `${now}`,
      "--request",
      job.request,
      "--seed",
      `${job.seed}`,
      "--steps",
      `${job.steps}`,
      "--step-cost",
      `${job.stepCost}`,
      "--cost-limit",
      `${job.costLimit}`,
    ],
    dir,
    TRAINER_MS,
  );
  if (exit.code === 3) return { kind: "refused", why: errorLine(exit) } satisfies Submitted;
  if (exit.code !== 0) throw new Error(`The trainer's submit ${errorLine(exit)}`);
  const said = keyed(exit.stdout)?.get("job");
  if (said !== jobOf(job.request)) {
    throw new Error(`The trainer's submit named ${said ?? "no job"}, not the request's`);
  }
  return { kind: "taken", job: said } satisfies Submitted;
};

export const JOB_STATES = ["queued", "running", "done", "failed", "cancelled"] as const;
export type JobState = (typeof JOB_STATES)[number];

export type Status =
  | {
      readonly kind: "read";
      readonly state: JobState;
      readonly steps: number;
      readonly charged: number;
    }
  | { readonly kind: "missing" }
  | { readonly kind: "damaged"; readonly why: string };

const statusOf = (exit: Exit, job: string, command: string): Status => {
  if (exit.code === 4) return { kind: "missing" };
  if (exit.code !== 0)
    return { kind: "damaged", why: `the trainer's ${command} ${errorLine(exit)}` };
  const lines = keyed(exit.stdout);
  const state = JOB_STATES.find((one) => one === lines?.get("state"));
  const steps = whole(lines?.get("steps_done"));
  const charged = whole(lines?.get("charged_micro_usd"));
  if (lines?.get("job") !== job || state === undefined || steps === undefined) {
    return { kind: "damaged", why: `the trainer's ${command} for ${job} doesn't read as a status` };
  }
  if (charged === undefined) {
    return { kind: "damaged", why: `the trainer's ${command} for ${job} gives no charge` };
  }
  return { kind: "read", state, steps, charged };
};

/**
 * The trainer's answer to `status` or `cancel`, which never fails: one it doesn't give (a hang
 * past `ms`, a crash, an exit it has no meaning for) is a damaged one.
 */
const asked = async (
  command: "status" | "cancel",
  trainer: string,
  dir: string,
  job: string,
  now: number,
  ms: number,
): Promise<Status> => {
  try {
    return statusOf(
      await exec(trainer, [dir, command, job, "--now", `${now}`], dir, ms),
      job,
      command,
    );
  } catch (error) {
    return {
      kind: "damaged",
      why: `the trainer's ${command} ${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

export const status = (trainer: string, dir: string, job: string, now: number, ms = TRAINER_MS) =>
  asked("status", trainer, dir, job, now, ms);

export const cancel = (trainer: string, dir: string, job: string, now: number, ms = TRAINER_MS) =>
  asked("cancel", trainer, dir, job, now, ms);

/** Removes the job's checkpoint; a job the folder doesn't have is nothing to remove. */
export const remove = async (trainer: string, dir: string, job: string) => {
  const exit = await exec(trainer, [dir, "delete", job], dir, TRAINER_MS);
  if (exit.code !== 0 && exit.code !== 4)
    throw new Error(`The trainer's delete ${errorLine(exit)}`);
};

export type Checkpoint =
  | { readonly kind: "valid"; readonly sha256: string }
  | { readonly kind: "invalid"; readonly why: string };

const CHECKPOINT_MAX = 64 * 1024;

/**
 * Why a checkpoint's text, read as latin1, isn't the one `job` should have left, or undefined when
 * it is.
 */
export const checkpointProblem = (text: string, job: JobRequest & { readonly job: string }) => {
  const lines = text.split("\n");
  if (lines.at(-1) !== "") return "it doesn't end with a newline";
  const last = lines.at(-2) ?? "";
  const sum = /^sha256 ([0-9a-f]{64})$/.exec(last);
  if (sum === null) return "its last line isn't its checksum";
  if (sha256Bytes(text.slice(0, text.length - last.length - 1)) !== sum[1]) {
    return "its checksum doesn't match: it was damaged";
  }
  const want = [
    "archimedes-trainer-checkpoint 1",
    `job ${job.job}`,
    `request ${job.request}`,
    `seed ${job.seed}`,
    `steps ${job.steps}`,
  ];
  const wrong = want.find((line, at) => lines[at] !== line);
  return wrong === undefined ? undefined : `it should say "${wrong}"`;
};

/** The job's checkpoint, checked against its request; anything the trainer won't give is invalid. */
export const result = async (
  trainer: string,
  dir: string,
  job: JobRequest & { readonly job: string },
  now: number,
): Promise<Checkpoint> => {
  const exit = await exec(trainer, [dir, "result", job.job, "--now", `${now}`], dir, TRAINER_MS);
  // 1 is a damaged folder, 3 a job not done and 4 no such job: none of them is a result.
  if (exit.code === 1 || exit.code === 3 || exit.code === 4) {
    return { kind: "invalid", why: `the trainer gave no result: ${errorLine(exit)}` };
  }
  if (exit.code !== 0) throw new Error(`The trainer's result ${errorLine(exit)}`);
  const file = NodePath.join(dir, `${job.job}.ckpt`);
  // Only the file the job's own name gives, wherever the output points.
  if (keyed(exit.stdout)?.get("checkpoint") !== file) {
    return { kind: "invalid", why: "the trainer named another checkpoint file" };
  }
  const size = NodeFS.existsSync(file) ? NodeFS.statSync(file).size : -1;
  if (size < 0) return { kind: "invalid", why: "the checkpoint file is missing" };
  if (size > CHECKPOINT_MAX) return { kind: "invalid", why: "the checkpoint is too large" };
  const text = NodeFS.readFileSync(file, "latin1");
  const problem = checkpointProblem(text, job);
  return problem === undefined
    ? { kind: "valid", sha256: sha256Bytes(text) }
    : { kind: "invalid", why: `the checkpoint is invalid: ${problem}` };
};

// The controller: `archimedes-controller FILE`, an input file in, its decision on standard output.

/** The version of the controller's input and decision files this workflow writes and reads. */
const CONTROLLER_VERSION = 2;

/** Plain words for the workflow and the pinned Archimedes commit speaking another file version. */
const mismatch = (tool: string, ours: number, theirs: string) =>
  `the workflow and the pinned Archimedes commit don't match: the workflow speaks version ${ours} of the ${tool}'s files, and the ${tool} at the pinned commit speaks version ${theirs}`;

const REFUSED_VERSION = /format version [0-9]+; this reader reads version ([0-9]+) only/;

/** Plain words for a tool's exit 2 over the file version `ours`, or undefined for any other exit. */
export const versionRefusal = (tool: string, exit: Exit, ours: number) => {
  if (exit.code !== 2) return undefined;
  const theirs = REFUSED_VERSION.exec(errorLine(exit))?.[1];
  if (theirs === undefined) return undefined;
  const words = mismatch(tool, ours, theirs);
  return `${words[0]!.toUpperCase()}${words.slice(1)}`;
};

export const VERDICTS = ["improvement", "regression", "equivalence", "insufficient"] as const;
export type Verdict = (typeof VERDICTS)[number];
export const STOPS = ["continue", "time", "rounds", "money", "no_improvement"] as const;
export type Stop = (typeof STOPS)[number];

export interface ControllerInput {
  readonly run: number;
  readonly now: number;
  readonly maxEvidenceAge: number;
  readonly remainingMicros: number;
  readonly remainingSeconds: number;
  readonly spendLimitMicros: number;
  readonly elapsedSeconds: number;
  readonly timeLimitSeconds: number;
  readonly roundsDone: number;
  readonly roundLimit: number;
  readonly roundsWithoutImprovement: number;
  readonly patienceRounds: number;
  readonly spentMicros: number;
  readonly moneyLimitMicros: number;
  /** Ids strictly increasing, as the format wants. */
  readonly experiments: ReadonlyArray<{
    readonly id: number;
    readonly gain: number;
    readonly costMicros: number;
    readonly evidenceTime: number;
    readonly seconds: number;
  }>;
  readonly candidate?: {
    readonly verdict: Verdict;
    readonly evidenceTime: number;
    readonly spentMicros: number;
  };
}

/** The input file. The examples and the reward penalty aren't used: none, and nothing. */
export const inputFile = (input: ControllerInput) =>
  [
    `archimedes-controller ${CONTROLLER_VERSION} input`,
    `run ${input.run}`,
    `now ${input.now}`,
    `max_evidence_age ${input.maxEvidenceAge}`,
    "max_tokens 1",
    "penalty_per_dollar 0",
    `remaining_micros ${input.remainingMicros}`,
    `remaining_seconds ${input.remainingSeconds}`,
    `spend_limit_micros ${input.spendLimitMicros}`,
    `elapsed_seconds ${input.elapsedSeconds}`,
    `time_limit_seconds ${input.timeLimitSeconds}`,
    `rounds_done ${input.roundsDone}`,
    `round_limit ${input.roundLimit}`,
    `rounds_without_improvement ${input.roundsWithoutImprovement}`,
    `patience_rounds ${input.patienceRounds}`,
    `spent_micros ${input.spentMicros}`,
    `money_limit_micros ${input.moneyLimitMicros}`,
    ...input.experiments.map(
      (one) =>
        `experiment ${one.id} ${one.gain} ${one.costMicros} ${one.evidenceTime} ${one.seconds}`,
    ),
    ...(input.candidate === undefined
      ? []
      : [
          `candidate ${input.run} ${input.candidate.verdict} exploration ${input.candidate.evidenceTime} ${input.candidate.spentMicros}`,
        ]),
    "end",
    "",
  ].join("\n");

export interface Decision {
  /** The chosen experiment's id, or null for none. */
  readonly next: number | null;
  readonly stop: Stop;
  readonly candidate: string;
}

/** The decision file's `next`, `stop` and `candidate`, or why it doesn't read as one for `run`. */
export const readDecision = (text: string, run: number): Decision | string => {
  const lines = text.split("\n");
  const version = /^archimedes-controller ([0-9]+) decision$/.exec(lines[0] ?? "")?.[1];
  if (version === undefined) return "it isn't a decision file";
  if (version !== `${CONTROLLER_VERSION}`) {
    return mismatch("controller", CONTROLLER_VERSION, version);
  }
  if (lines[1] !== `run ${run}`) return "it is for another run";
  if (lines.at(-1) !== "" || lines.at(-2) !== "end") return "it was cut short";
  const said = new Map<string, string>();
  for (const line of lines.slice(2, -2)) {
    const [name = "", value = "", ...rest] = line.split(" ");
    if (name === "example") continue;
    if (rest.length > 0 || !["next", "stop", "candidate"].includes(name) || said.has(name)) {
      return `it has a line it shouldn't: ${line.slice(0, 80)}`;
    }
    said.set(name, value);
  }
  const next = said.get("next");
  const stop = STOPS.find((one) => one === said.get("stop"));
  const candidate = said.get("candidate");
  const id = next === "none" ? null : whole(next);
  if (id === undefined || stop === undefined || candidate === undefined) {
    return "it lacks a next, stop or candidate line";
  }
  return { next: id, stop, candidate };
};

/** Asks the controller; a decision file it can't read, or a refusal, fails the step. */
export const decide = async (
  controller: string,
  folder: string,
  name: string,
  input: ControllerInput,
) => {
  const file = NodePath.join(folder, `${name}.input`);
  NodeFS.writeFileSync(file, inputFile(input));
  const exit = await exec(controller, [file], folder, 60_000);
  if (exit.code !== 0) {
    const refused = versionRefusal("controller", exit, CONTROLLER_VERSION);
    throw new Error(refused ?? `The controller ${errorLine(exit)}`);
  }
  const decision = readDecision(exit.stdout, input.run);
  if (typeof decision === "string") throw new Error(`The controller's decision: ${decision}`);
  return decision;
};

// The evaluator: `evaluator run`, on the dev split, its report in a folder it makes itself.

export type Evidence =
  | { readonly kind: "accepted"; readonly verdict: Verdict }
  | { readonly kind: "rejected" }
  | { readonly kind: "invalid"; readonly why: string };

const REPORT_VERDICTS: ReadonlyArray<readonly [string, Verdict]> = [
  ["improvement", "improvement"],
  ["regression", "regression"],
  ["equivalence", "equivalence"],
  ["insufficient evidence", "insufficient"],
];

/** What a report, read as latin1, says, read only once its checksum line holds. */
export const readReport = (text: string): Evidence => {
  const sum = /(?:^|\n)checksum ([0-9a-f]{64})\n$/.exec(text);
  if (sum === null) return { kind: "invalid", why: "the report has no checksum line" };
  const body = text.slice(0, text.length - "checksum \n".length - 64);
  if (sha256Bytes(body) !== sum[1])
    return { kind: "invalid", why: "the report's checksum doesn't match" };
  const lines = body.split("\n");
  if (lines[0] !== "archimedes-eval-report 1") {
    return { kind: "invalid", why: "the report has no archimedes-eval-report 1 header" };
  }
  // Exactly one status and split line, and at most one verdict: a report that says two things
  // isn't read for either.
  const field = (name: string) =>
    lines.filter((line) => line === name || line.startsWith(`${name} `));
  const [status, ...moreStatus] = field("status");
  const [split, ...moreSplit] = field("split");
  const [verdict, ...moreVerdict] = field("verdict");
  if (moreStatus.length + moreSplit.length + moreVerdict.length > 0) {
    return { kind: "invalid", why: "the report gives a status, split or verdict twice" };
  }
  if (split === undefined || (split !== "split dev" && !split.startsWith("split dev "))) {
    return { kind: "invalid", why: "the report isn't of the dev split" };
  }
  if (status === "status rejected") return { kind: "rejected" };
  if (status !== "status accepted") return { kind: "invalid", why: "the report has no status" };
  const said = verdict?.slice("verdict ".length);
  const found = REPORT_VERDICTS.find(([name]) => said === name || said?.startsWith(`${name} `));
  if (said === undefined || found === undefined) {
    return { kind: "invalid", why: "the report has no verdict" };
  }
  // Only the verdict's name: its reason is the evaluator's own words, which could carry a task key.
  return { kind: "accepted", verdict: found[1] };
};

export interface Evaluation {
  readonly candidate: string;
  readonly change: string;
  readonly seedFirst: number;
  readonly seedCount: number;
  readonly look: number;
}

const REPORT_MAX = 1 << 20;

/**
 * Evaluates on the dev split, in `<folder>/<n>`: the evaluator makes that folder and refuses one
 * that is there, so a step run again evaluates afresh in a new one. A report an interrupted try
 * left isn't used: its exit status is unknown, and its evidence would read as new.
 */
export const evaluate = async (
  evaluator: string,
  folder: string,
  at: Evaluation,
): Promise<Evidence> => {
  NodeFS.mkdirSync(folder, { recursive: true });
  const read = (out: string): Evidence | undefined => {
    const file = NodePath.join(out, "report.txt");
    if (!NodeFS.existsSync(file)) return undefined;
    if (NodeFS.statSync(file).size > REPORT_MAX)
      return { kind: "invalid", why: "the report is too large" };
    return readReport(NodeFS.readFileSync(file, "latin1"));
  };
  let n = 1;
  while (NodeFS.existsSync(NodePath.join(folder, `${n}`))) n++;
  const out = NodePath.join(folder, `${n}`);
  const exit = await exec(
    evaluator,
    [
      "run",
      "--candidate",
      at.candidate,
      "--split",
      "dev",
      "--change",
      at.change,
      "--seeds",
      `${at.seedFirst}:${at.seedCount}`,
      "--look",
      `${at.look}`,
      "--out",
      out,
    ],
    folder,
    30 * 60_000,
  );
  // Not even its first line of errors: the evaluator holds the task keys.
  if (exit.code !== 0 && exit.code !== 3) {
    return {
      kind: "invalid",
      why: `the evaluator ${exit.code === null ? "was stopped" : `exited ${exit.code}`}`,
    };
  }
  const evidence = read(out) ?? { kind: "invalid", why: "the evaluator left no report" };
  // Exit 0 is accepted evidence and 3 refused evidence: a report that says otherwise isn't used.
  if (evidence.kind !== "invalid" && (exit.code === 0) !== (evidence.kind === "accepted")) {
    return { kind: "invalid", why: `the evaluator exited ${exit.code}, against its report` };
  }
  return evidence;
};
