// The Archimedes experiment: an objective and limits in, then rounds of a hypothesis, a plan the
// controller approved, a job on the stand-in trainer, an evaluation and the controller's decision
// to go on, then a report. Archimedes' programs run in steps on this machine, outside every box;
// only the hypothesis is an agent's, in a box. `ticket.ts` registers it, as it owns the settings.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as archimedes from "./archimedes.ts";
import * as keys from "./keys.ts";
import { count, dollars, kept, lasting, saved } from "./words.ts";
import {
  type Archimedes,
  loadMachine,
  type Loop,
  Project as ProjectSchema,
  readProject,
  span,
} from "./projects.ts";

const { workflow, step, agent, sleep, title, store, ask, within } = T3;

export const EXPERIMENT = "archimedes-experiment";

const Positive = Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0));
const Count = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
const PolicyName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/));
/** The CI suite allows each candidate ten looks at the dev split, and a round is one. */
const MAX_ROUNDS = 10;
/** A round whose job the run stopped before the trainer showed it ended. */
const UNREAD = "unread";
/** Reads of a job's state that find it unreadable in a row before the owner is asked. */
const UNREAD_TRIES = 3;
/** Tries of a submit that gets no answer (a lost reply, a crash), a second apart. */
const SUBMIT_TRIES = 3;
const ENDED_STATES: ReadonlySet<archimedes.JobState> = new Set(["done", "failed", "cancelled"]);
/** Paired seeds per task: the evaluator's own default, above the protocol's minimum of three. */
const SEED_COUNT = 5;

export const ExperimentRun = Schema.Struct({
  /** The loop's project entry whose box and model the hypothesis agent uses. */
  project: Schema.String,
  objective: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
  change: Schema.Literals(["decision", "efficiency", "refactor"]),
  /** The evaluator's built-in policies a hypothesis may pick from. */
  candidates: Schema.Array(PolicyName).check(
    Schema.isMinLength(1),
    Schema.makeFilter((names) => new Set(names).size === names.length || "names one twice"),
  ),
  /** The stand-in trainer's price of a step, in micro-dollars. */
  step_cost_micros: Positive,
  poll_seconds: Positive,
  limits: Schema.Struct({
    time_seconds: Positive,
    rounds: Positive.check(Schema.isLessThanOrEqualTo(MAX_ROUNDS)),
    money_micros: Count,
    patience_rounds: Count,
    max_evidence_age_seconds: Count,
  }),
});
export type ExperimentRun = typeof ExperimentRun.Type;

const Experiment = Schema.Struct({
  // One line of printable text, so it can't pass for a line of the report.
  change: Schema.String.check(Schema.isPattern(/^[\x20-\x7e]{1,500}$/)),
  candidate: Schema.String,
  predicted_gain: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: -1_000_000, maximum: 1_000_000 }),
  ),
  steps: Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 1_000_000 })),
});
type Experiment = typeof Experiment.Type;

const sameAs = (a: Experiment, b: Experiment) =>
  a.candidate === b.candidate && a.change.trim().toLowerCase() === b.change.trim().toLowerCase();

/**
 * What the hypothesis agent returns: candidates only from the owner's list, and nothing an
 * earlier round tried. The engine checks it, and corrects the agent, as for any result.
 */
const proposalOf = (candidates: ReadonlyArray<string>, tried: ReadonlyArray<Experiment>) =>
  Schema.Struct({
    experiments: Schema.Array(
      Schema.Struct({ ...Experiment.fields, candidate: Schema.Literals(candidates) }),
    ).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(3),
      Schema.makeFilter(
        (proposed) =>
          !proposed.some((one) => tried.some((earlier) => sameAs(one, earlier))) ||
          "an earlier round tried that candidate with that change: propose a different one",
      ),
    ),
  });

const Prepared = Schema.Struct({
  checkout: Schema.String,
  commit: Schema.String,
  startedAt: Count,
  folder: Schema.String,
  /** The controller's run number and the evaluator's first seed, both from the run's id. */
  controllerRun: Count,
  seedFirst: Count,
});

const Decided = Schema.Struct({
  now: Count,
  next: Schema.NullOr(Count),
  stop: Schema.Literals(archimedes.STOPS),
  candidate: Schema.String,
});
type Decided = typeof Decided.Type;

const JobRecord = Schema.Struct({
  request: Schema.String,
  job: Schema.String,
  seed: Count,
  steps: Positive,
  stepCost: Positive,
  costLimit: Count,
});
type JobRecord = typeof JobRecord.Type;

const Submitted = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("taken"), job: Schema.String, at: Count }),
  Schema.Struct({ kind: Schema.Literal("refused"), why: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("late") }),
  Schema.Struct({ kind: Schema.Literal("unknown"), why: Schema.String }),
]);
const Status = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("read"),
    state: Schema.Literals(archimedes.JOB_STATES),
    steps: Count,
    charged: Count,
    now: Count,
  }),
  Schema.Struct({ kind: Schema.Literal("missing"), now: Count }),
  Schema.Struct({ kind: Schema.Literal("damaged"), why: Schema.String, now: Count }),
]);
const Checked = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("valid"), sha256: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("invalid"), why: Schema.String }),
]);
const Evidence = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("accepted"),
    verdict: Schema.Literals(archimedes.VERDICTS),
    at: Count,
  }),
  Schema.Struct({ kind: Schema.Literal("rejected"), at: Count }),
  Schema.Struct({ kind: Schema.Literal("invalid"), why: Schema.String, at: Count }),
]);
type Evidence = typeof Evidence.Type;

/** One round as the report and the next hypothesis read it. */
interface Round {
  readonly round: number;
  readonly experiment: Experiment;
  readonly job: JobRecord;
  readonly ended: string;
  readonly stepsDone: number;
  readonly charged: number;
  readonly checkpoint: string;
  readonly evidence: string;
  readonly decision?: Decided;
}

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
/** A command that can't hold a step, or the build lock, for ever: stopped after `ms`. */
const exec = (
  file: string,
  args: ReadonlyArray<string>,
  options: NodeChildProcess.ExecFileOptions = {},
  ms = 5 * 60_000,
) => execFile(file, args, { ...options, encoding: "utf8", timeout: ms, killSignal: "SIGKILL" });
const failure = (error: unknown) => (error instanceof Error ? error : new Error(String(error)));
const seconds = () => Math.floor(Date.now() / 1000);
const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const programs = (checkout: string) => ({
  controller: NodePath.join(checkout, "build", "archimedes-controller"),
  evaluator: NodePath.join(checkout, "build", "evaluator"),
  trainer: NodePath.join(checkout, "build", "trainer"),
});
/** A run's folder under `data`, by a digest of its id, which may hold any character. */
const folderOf = (settings: Archimedes, runId: string) =>
  NodePath.join(settings.data, `run-${sha256(runId).slice(0, 24)}`);
const jobsOf = (runId: string) => store.entry(keys.experimentJobs(runId), Schema.Array(JobRecord));
const worktreesOf = (runId: string) =>
  store.entry(keys.worktrees(runId), Schema.Array(Schema.String));

const archimedesSettings = () => {
  const machine = loadMachine();
  if (machine?.archimedes === undefined) {
    throw new Error("projects.json names no archimedes (its checkout, commit and data folder)");
  }
  return machine.archimedes;
};

/** Checks the checkout is clean at the pinned commit, builds it, and makes the run's folder. */
const prepare = (runId: string) =>
  Effect.tryPromise({
    try: async () => {
      const settings = archimedesSettings();
      const at = {
        cwd: settings.checkout,
        env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: settings.data },
      };
      const head = (await exec("git", ["rev-parse", "HEAD"], at)).stdout.trim();
      if (head !== settings.commit) {
        throw new Error(`Archimedes' checkout is at ${head}, not the pinned ${settings.commit}`);
      }
      if ((await exec("git", ["status", "--porcelain"], at)).stdout.trim() !== "") {
        throw new Error("Archimedes' checkout has changes: a run builds only the pinned commit");
      }
      const made = await archimedes.exec("make", ["-s"], settings.checkout, 10 * 60_000);
      if (made.code !== 0) throw new Error(`Building Archimedes ${archimedes.errorLine(made)}`);
      const folder = folderOf(settings, runId);
      NodeFS.mkdirSync(NodePath.join(folder, "jobs"), { recursive: true });
      const digest = sha256(`archimedes-experiment\n${runId}`);
      return {
        checkout: settings.checkout,
        commit: head,
        startedAt: seconds(),
        folder,
        controllerRun: Number.parseInt(digest.slice(0, 12), 16),
        seedFirst: Number.parseInt(digest.slice(12, 17), 16),
      };
    },
    catch: failure,
  });

const briefOf = (payload: ExperimentRun, rounds: ReadonlyArray<Round>, round: number) =>
  [
    `You propose round ${round} of an Archimedes experiment, within at most ${payload.limits.rounds} rounds.`,
    "",
    `Objective: ${payload.objective}`,
    `Change type: ${payload.change}.`,
    "",
    "Each round trains on a stand-in trainer, which runs no training and charges a pretend price, then evaluates one of the evaluator's built-in example policies against the pinned target on the dev split. The score is of that policy, never of a model.",
    "",
    `Propose one to three experiments. For each, give the change you'd try in a sentence, the candidate policy (one of: ${payload.candidates.join(", ")}), its predicted gain in millionths of the primary metric (100000 is a gain of 0.1, negative for a loss), and the training steps (1 to 1000000).`,
    `A step costs ${payload.step_cost_micros} micro-dollars and takes a second. The controller picks the experiment with the highest predicted gain that fits the money and time left.`,
    "Don't repeat a candidate with a change an earlier round tried.",
    "",
    rounds.length === 0
      ? "No round has run yet."
      : `Earlier rounds:\n${rounds
          .map(
            (one) =>
              `- Round ${one.round}: ${one.experiment.candidate}, "${one.experiment.change}", predicted ${one.experiment.predicted_gain}, ${one.experiment.steps} steps. Job ${one.ended}; ${one.evidence}.`,
          )
          .join("\n")}`,
    "",
    "Change nothing in the repository: your answer is your result.",
  ].join("\n");

const reportOf = (
  payload: ExperimentRun,
  prepared: typeof Prepared.Type,
  rounds: ReadonlyArray<Round>,
  stopped: string,
  spent: number,
) =>
  [
    `# Archimedes experiment`,
    "",
    "The trainer is a stand-in that trains nothing and charges a pretend price, and every score is of one of the evaluator's built-in example policies. Nothing here measures a model or shows its improvement.",
    "",
    `- Objective: ${payload.objective}`,
    `- Change type: ${payload.change}`,
    `- Archimedes at ${prepared.commit}`,
    `- Limits: ${payload.limits.time_seconds} seconds, ${payload.limits.rounds} rounds, ${payload.limits.money_micros} micro-dollars, patience ${payload.limits.patience_rounds} rounds, evidence at most ${payload.limits.max_evidence_age_seconds} seconds old`,
    `- Evaluator seeds ${prepared.seedFirst}:${SEED_COUNT}, on the dev split`,
    `- Stopped: ${stopped}`,
    `- Spent on the stand-in trainer: ${rounds.some((one) => one.ended === UNREAD) ? "at least " : ""}${spent} micro-dollars`,
    "",
    ...rounds.flatMap((one) => [
      `## Round ${one.round}`,
      "",
      `- Change tried: ${one.experiment.change}`,
      `- Candidate: ${one.experiment.candidate}, predicted gain ${one.experiment.predicted_gain} millionths`,
      `- Job ${one.job.job} (request ${one.job.request}): seed ${one.job.seed}, ${one.job.steps} steps at ${one.job.stepCost}, cost limit ${one.job.costLimit}`,
      one.ended === UNREAD
        ? `- Job's end unknown when the run stopped; the run had seen ${one.stepsDone} steps and ${one.charged} micro-dollars charged, and its cleanup ends the job`
        : `- Job ended ${one.ended} after ${one.stepsDone} steps, charged ${one.charged} micro-dollars`,
      `- Checkpoint: ${one.checkpoint}`,
      `- Evaluation: ${one.evidence}`,
      ...(one.decision === undefined
        ? []
        : [`- Controller: stop ${one.decision.stop}, candidate ${one.decision.candidate}`]),
      "",
    ]),
  ].join("\n");

const evidenceText = (evidence: Evidence | undefined, checked: string) =>
  evidence === undefined
    ? `not evaluated, as ${checked}`
    : evidence.kind === "accepted"
      ? evidence.verdict
      : evidence.kind === "rejected"
        ? "the evaluator refused the evidence"
        : `no evidence: ${evidence.why}`;

/** Ends a run's jobs and removes their checkpoints, forgetting only jobs the trainer shows ended. */
const endJobs = Effect.fn("experiment.endJobs")(function* (
  runId: string,
  settings: Archimedes | undefined,
) {
  const recorded = jobsOf(runId);
  const jobs = Option.getOrElse(yield* recorded.get, () => []);
  if (jobs.length === 0) return;
  if (settings === undefined) {
    return yield* Effect.fail(new Error("projects.json names no archimedes, so its jobs stay"));
  }
  const { trainer } = programs(settings.checkout);
  const dir = NodePath.join(folderOf(settings, runId), "jobs");
  // A job is done with once the trainer shows it ended and its checkpoint is removed, or has no
  // such job (its submit never landed). Every job is tried, whatever an earlier one did; those
  // left keep their records for another try, and the cleanup fails.
  const left = yield* Effect.promise(async () => {
    const kept: Array<{ readonly job: JobRecord; readonly why: string }> = [];
    for (const job of jobs) {
      try {
        let now = await archimedes.status(trainer, dir, job.job, seconds());
        // No such job: its checkpoint, if any, still goes (a delete of no job is no error).
        if (now.kind === "missing") {
          await archimedes.remove(trainer, dir, job.job);
          continue;
        }
        // Cancelled whenever it isn't shown ended: a status the trainer can't read may still
        // leave a cancel it can do.
        if (now.kind !== "read" || !ENDED_STATES.has(now.state)) {
          now = await archimedes.cancel(trainer, dir, job.job, seconds());
        }
        // A cancel that finds no such job leaves nothing to end, as a status that finds none does.
        if (now.kind === "damaged" || (now.kind === "read" && !ENDED_STATES.has(now.state))) {
          kept.push({ job, why: now.kind === "read" ? `it is still ${now.state}` : now.why });
          continue;
        }
        await archimedes.remove(trainer, dir, job.job);
      } catch (error) {
        kept.push({ job, why: failure(error).message });
      }
    }
    return kept;
  });
  if (left.length === 0) return yield* recorded.delete;
  yield* recorded.update(() => left.map((one) => one.job));
  return yield* Effect.fail(
    new Error(left.map((one) => `Couldn't end job ${one.job.job}: ${one.why}`).join("; ")),
  );
});

/** Removes the run's boxes and the worktrees the server made for its agents. */
const removeBoxes = Effect.fn("experiment.removeBoxes")(function* (
  runId: string,
  machine: NonNullable<ReturnType<typeof loadMachine>>,
  projectName: string,
) {
  const project = machine.projects[projectName];
  const worktrees = worktreesOf(runId);
  const paths = Option.getOrElse(yield* worktrees.get, () => []);
  const boxes = machine.boxes;
  // The worktrees are removed whether or not the boxes are cleaned; either failing fails the end.
  const cleaned = yield* Effect.result(
    boxes === undefined
      ? Effect.void
      : Effect.tryPromise({ try: () => exec(boxes, ["clean", runId]), catch: failure }),
  );
  const failed = cleaned._tag === "Failure" ? Effect.fail(cleaned.failure) : Effect.void;
  // A project gone from projects.json leaves its worktrees, and their record, to the owner.
  if (project === undefined) return yield* failed;
  const { checkout, worktrees: folder } = project;
  if (checkout !== undefined && folder !== undefined && paths.length > 0) {
    yield* Effect.tryPromise({
      try: async () => {
        const listed = (await exec("git", ["-C", checkout, "worktree", "list", "--porcelain"]))
          .stdout;
        const known = new Set(
          listed
            .split("\n")
            .flatMap((line) => (line.startsWith("worktree ") ? [line.slice(9)] : [])),
        );
        // Only a worktree the server made for this run's agent, directly in the project's folder.
        for (const path of paths) {
          if (NodePath.dirname(path) !== NodePath.resolve(folder) || !known.has(path)) continue;
          await exec("git", ["-C", checkout, "worktree", "remove", "--force", path]);
        }
      },
      catch: failure,
    });
  }
  yield* worktrees.delete;
  return yield* failed;
});

/** Ends the run's jobs, then removes its boxes and worktrees, whichever part fails. */
const cleanup = Effect.fn("experiment.cleanup")(function* (
  payload: ExperimentRun,
  end: { readonly id: string },
) {
  const machine = yield* Effect.try({ try: loadMachine, catch: failure });
  const ended = yield* Effect.result(endJobs(end.id, machine?.archimedes));
  const removed = yield* Effect.result(
    machine === undefined ? Effect.void : removeBoxes(end.id, machine, payload.project),
  );
  if (ended._tag === "Failure") return yield* Effect.fail(ended.failure);
  if (removed._tag === "Failure") return yield* Effect.fail(removed.failure);
});

/** What a run is held to, by the controller and the trainer, as the owner is shown it first. */
const termsOf = ({ project, limits }: ExperimentRun) => ({
  project,
  micros: limits.money_micros,
  stops: [
    `after ${count(limits.rounds, "round", "rounds")}`,
    `after ${lasting(limits.time_seconds)}`,
    `before training would cost more than ${dollars(limits.money_micros)}`,
    `after ${count(limits.patience_rounds, "round", "rounds")} in a row without an improvement`,
  ],
  note: "The trainer is a stand-in that trains nothing, so its price is pretend.",
});

export const experimentWorkflow = (loop: Loop) =>
  workflow(
    EXPERIMENT,
    {
      version: 1,
      title: "Archimedes experiment",
      description:
        "Runs rounds of a hypothesis, a stand-in training job and an evaluation within its limits, then reports.",
      outcome: (ended: { readonly stopped: string }) => `Stopped: ${ended.stopped}`,
      payload: ExperimentRun,
      returns: Schema.Struct({ stopped: Schema.String, report: Schema.String }),
      asks: { trainer: "Trainer job unreadable" },
      experiment: termsOf,
      onEnd: cleanup,
    },
    Effect.fn(function* (payload, run) {
      yield* title(`Archimedes: ${payload.objective.slice(0, 80)}`);
      const p = yield* step(
        "project",
        { returns: ProjectSchema, label: { title: "Reading the project's settings", ...kept } },
        readProject(loop, payload.project).pipe(
          Effect.filterOrFail(
            (read) => read.environment === undefined,
            () => new Error(`${payload.project}'s agents run on another machine`),
          ),
        ),
      );
      // One build at a time in the owner's checkout.
      const prepared = yield* within(
        "archimedes-build",
        { limit: 1 },
        step(
          "prepare",
          {
            returns: Prepared,
            label: {
              title: "Building Archimedes at its pinned commit",
              outcome: (made) => `Built ${made.commit.slice(0, 12)}`,
            },
          },
          prepare(run.id),
        ),
      );
      const tools = programs(prepared.checkout);
      const jobsDir = NodePath.join(prepared.folder, "jobs");
      const { limits } = payload;
      const rounds: Array<Round> = [];
      let spent = 0;
      let withoutImprovement = 0;

      /** Asks the controller, with this round's experiments or its evidence. */
      const controller = (
        name: string,
        done: number,
        experiments: ReadonlyArray<Experiment>,
        candidate?: archimedes.ControllerInput["candidate"],
      ) =>
        step(
          name,
          {
            returns: Decided,
            label: {
              title: "Asking the controller",
              outcome: (d) =>
                d.stop === "continue" ? undefined : `The controller says stop: ${d.stop}`,
              bookkeeping: (d) => d.stop === "continue",
            },
          },
          Effect.tryPromise({
            try: async () => {
              const now = seconds();
              const elapsed = Math.max(0, now - prepared.startedAt);
              const decision = await archimedes.decide(
                tools.controller,
                prepared.folder,
                name.replaceAll("/", "-"),
                {
                  run: prepared.controllerRun,
                  now,
                  maxEvidenceAge: limits.max_evidence_age_seconds,
                  remainingMicros: Math.max(0, limits.money_micros - spent),
                  remainingSeconds: Math.max(0, limits.time_seconds - elapsed),
                  spendLimitMicros: limits.money_micros,
                  elapsedSeconds: elapsed,
                  timeLimitSeconds: limits.time_seconds,
                  roundsDone: done,
                  roundLimit: limits.rounds,
                  roundsWithoutImprovement: withoutImprovement,
                  patienceRounds: limits.patience_rounds,
                  spentMicros: spent,
                  moneyLimitMicros: limits.money_micros,
                  experiments: experiments.map((one, at) => ({
                    id: at + 1,
                    gain: one.predicted_gain,
                    costMicros: one.steps * payload.step_cost_micros,
                    evidenceTime: now,
                    seconds: one.steps + 1,
                  })),
                  ...(candidate === undefined ? {} : { candidate }),
                },
              );
              return { now, ...decision };
            },
            catch: failure,
          }),
        );

      const finish = Effect.fn(function* (stopped: string) {
        const report = yield* step(
          "report",
          {
            returns: Schema.String,
            label: { title: "Writing the report", outcome: () => `Report written: ${stopped}` },
          },
          Effect.try({
            try: () => {
              const text = reportOf(payload, prepared, rounds, stopped, spent);
              NodeFS.writeFileSync(NodePath.join(prepared.folder, "report.md"), text);
              return text;
            },
            catch: failure,
          }),
        );
        return { stopped, report };
      });

      const first = yield* controller("decide/0", 0, []);
      if (first.stop !== "continue")
        return yield* finish(`the ${first.stop} limit, before any round`);

      for (let round = 1; ; round++) {
        // The controller stops at the rounds limit; the run holds it too, as the dev split allows
        // no more looks.
        if (round > limits.rounds)
          return yield* finish(`the rounds limit, after round ${round - 1}`);
        // The controller's last decision was made in time, but a restart can come after the time
        // limit: no agent starts then.
        const roundAt = yield* step(
          `clock/${round}`,
          { returns: Count, label: { title: "Reading the clock", ...kept } },
          Effect.sync(seconds),
        );
        if (roundAt - prepared.startedAt >= limits.time_seconds)
          return yield* finish(`the time limit, before round ${round}`);
        const tried = rounds.map((one) => one.experiment);
        const proposed = yield* agent(`hypothesis/${round}`, {
          role: "dispatch",
          project: p.project,
          ...(p.dispatch === undefined ? {} : { model: p.dispatch }),
          workspace: { type: "worktree", baseRef: p.base, startFromOrigin: true },
          brief: briefOf(payload, rounds, round),
          returns: proposalOf(payload.candidates, tried),
          timeout: span(p.timeouts.dispatch),
          label: {
            title: `Proposing round ${round}`,
            outcome: (made) => `Proposed ${made.experiments.length} experiments`,
          },
        });
        yield* step(
          `hypothesis/${round}/kept`,
          { returns: Schema.Void, label: saved },
          worktreesOf(run.id).update((had) => {
            const all = new Set(Option.getOrElse(had, () => []));
            if (proposed.thread.worktree !== undefined) all.add(proposed.thread.worktree);
            return [...all];
          }),
        );
        const experiments = proposed.value.experiments;
        const plan = yield* controller(`plan/${round}`, round - 1, experiments);
        if (plan.stop !== "continue") return yield* finish(`the ${plan.stop} limit`);
        const chosen = plan.next === null ? undefined : experiments[plan.next - 1];
        if (chosen === undefined)
          return yield* finish("no proposed experiment fits the money and time left");

        // Recorded before anything is submitted: a restart or a lost reply submits this same request.
        const request = `x-${sha256(run.id).slice(0, 16)}-r${round}`;
        const job: JobRecord = {
          request,
          job: archimedes.jobOf(request),
          seed: Number.parseInt(sha256(`${run.id}/${round}`).slice(0, 12), 16),
          steps: chosen.steps,
          stepCost: payload.step_cost_micros,
          costLimit: Math.max(0, limits.money_micros - spent),
        };
        // Its time is the job's earliest start, which a later submit of the same request (after a
        // lost reply or a restart) doesn't move: the job's deadline counts from it.
        const recordedAt = yield* step(
          `record/${round}`,
          {
            returns: Count,
            label: { title: "Recording the plan before submitting it", ...kept },
          },
          jobsOf(run.id)
            .update((had) => [
              ...Option.getOrElse(had, () => []).filter((one) => one.request !== request),
              job,
            ])
            .pipe(Effect.map(seconds)),
        );
        const deadline = recordedAt + job.steps + 1 + 2 * payload.poll_seconds;
        // From here until the job is shown ended, no trainer call fails the step: whatever the
        // trainer doesn't answer is data, so the run always reaches its limits, and a job it can't
        // show ended stops it into its cleanup, the one place that ends jobs.
        const submitted = yield* step(
          `submit/${round}`,
          {
            returns: Submitted,
            label: {
              title: "Submitting the training job",
              outcome: (s) =>
                s.kind === "taken"
                  ? `Submitted ${s.job}`
                  : s.kind === "refused"
                    ? `The trainer refused it: ${s.why}`
                    : s.kind === "unknown"
                      ? `The trainer gave no answer: ${s.why}`
                      : "Not submitted: the time limit or the job's deadline had passed",
            },
          },
          Effect.tryPromise({
            try: async (): Promise<typeof Submitted.Type> => {
              const at = seconds();
              // A plan made in time but submitted after the time limit or the job's deadline
              // (after a restart) isn't.
              if (at - prepared.startedAt >= limits.time_seconds || at >= deadline)
                return { kind: "late" };
              const answer = await archimedes.submit(tools.trainer, jobsDir, at, job);
              return answer.kind === "taken" ? { ...answer, at } : answer;
            },
            catch: failure,
          }).pipe(
            // The same request again takes nothing more, so a lost reply is asked again.
            Effect.retry({ times: SUBMIT_TRIES - 1, schedule: Schedule.spaced("1 second") }),
            Effect.catch((error) =>
              Effect.succeed({ kind: "unknown" as const, why: error.message }),
            ),
          ),
        );

        let ended = "refused by the trainer";
        let stepsDone = 0;
        let charged = 0;
        let checked: typeof Checked.Type = { kind: "invalid", why: "the trainer refused the job" };
        let stopReason: string | undefined;
        // A late or unanswered submit may follow one whose reply was lost: its job's end is
        // unknown, and the cleanup cancels it if it is there.
        if (submitted.kind === "late")
          stopReason = `the time limit or the job's deadline, before round ${round}'s job was submitted`;
        if (submitted.kind === "unknown")
          stopReason = `the trainer gave no answer to round ${round}'s submit: ${submitted.why}`;
        if (submitted.kind === "taken") {
          let unread = 0;
          for (let poll = 1; ; poll++) {
            const status = yield* step(
              `status/${round}/${poll}`,
              {
                returns: Status,
                label: {
                  title: "Checking the training job",
                  bookkeeping: (s) =>
                    s.kind === "read" && (s.state === "queued" || s.state === "running"),
                },
              },
              // The limits are judged at the read's end, not its start: a read can take up to
              // the trainer's timeout.
              Effect.promise(async () => ({
                ...(await archimedes.status(tools.trainer, jobsDir, job.job, seconds())),
                now: seconds(),
              })),
            );
            if (status.kind === "read") {
              unread = 0;
              stepsDone = status.steps;
              charged = status.charged;
              if (ENDED_STATES.has(status.state)) {
                ended = status.state;
                break;
              }
            }
            // At the time limit or the deadline the job is cancelled, whether or not it read.
            const overTime = status.now - prepared.startedAt >= limits.time_seconds;
            if (overTime || status.now >= deadline) {
              const cancelled = yield* step(
                `cancel/${round}`,
                { returns: Status, label: { title: "Cancelling the training job" } },
                Effect.promise(async () => {
                  const now = seconds();
                  return {
                    ...(await archimedes.cancel(tools.trainer, jobsDir, job.job, now)),
                    now,
                  };
                }),
              );
              // Only a job the trainer shows ended leaves its charge known: else the run stops,
              // and its cleanup tries again.
              if (cancelled.kind !== "read" || !ENDED_STATES.has(cancelled.state)) {
                const why =
                  cancelled.kind === "read"
                    ? `it is still ${cancelled.state}`
                    : cancelled.kind === "missing"
                      ? "the trainer has no such job"
                      : cancelled.why;
                stopReason = `the trainer couldn't cancel job ${job.job}: ${why}`;
                break;
              }
              stepsDone = cancelled.steps;
              charged = cancelled.charged;
              // A job that ended before the cancel reached it ended as it did.
              ended =
                cancelled.state !== "cancelled"
                  ? cancelled.state
                  : overTime
                    ? "cancelled at the time limit"
                    : "cancelled past its deadline";
              break;
            }
            // Never past the time limit or the deadline, so a job is cancelled at either.
            const left = Math.min(
              prepared.startedAt + limits.time_seconds - status.now,
              deadline - status.now,
            );
            const wait = Math.max(1, Math.min(payload.poll_seconds, left));
            if (status.kind !== "read" && ++unread >= UNREAD_TRIES) {
              unread = 0;
              const why = status.kind === "missing" ? "the trainer has no such job" : status.why;
              // Unanswered by the time limit or the deadline, the run stops and its cleanup
              // cancels the job.
              const answer = yield* ask(`trainer/${round}/${poll}`, {
                kind: "trainer",
                label: { title: "Asking about a job the trainer can't read" },
                title: `The trainer can't say what happened to job ${job.job}. Try again?`,
                choices: [
                  { value: "Try again", description: "Read the job's state again." },
                  { value: "Stop", description: "Stop the run; its cleanup cancels the job." },
                ],
                data: { body: why },
                timeout: Duration.min(
                  Duration.fromInputUnsafe(span(p.timeouts.question)),
                  Duration.seconds(Math.max(1, left)),
                ),
              });
              if (Option.isSome(answer) && answer.value.choice === "Try again") continue;
              stopReason = `the trainer couldn't read job ${job.job}: ${why}`;
              break;
            }
            yield* sleep(`status/${round}/${poll}/wait`, `${wait} seconds`, {
              label: {
                title:
                  status.kind === "read"
                    ? "Waiting for the training job"
                    : "Reading the training job again",
                ...kept,
              },
            });
          }
          checked = { kind: "invalid", why: `the job ended ${ended}` };
          if (ended === "done") {
            checked = yield* step(
              `result/${round}`,
              {
                returns: Checked,
                retry: { times: 3, schedule: Schedule.exponential("1 second") },
                label: {
                  title: "Reading the checkpoint",
                  outcome: (c) => (c.kind === "valid" ? "The checkpoint holds" : c.why),
                },
              },
              Effect.tryPromise({
                try: () => archimedes.result(tools.trainer, jobsDir, job, seconds()),
                catch: failure,
              }),
            );
          }
        }
        spent += charged;
        if (stopReason !== undefined) {
          rounds.push({
            round,
            experiment: chosen,
            job,
            ended: UNREAD,
            stepsDone,
            charged,
            checkpoint: "unread",
            evidence: "not evaluated",
          });
          return yield* finish(stopReason);
        }

        const evidence =
          checked.kind !== "valid"
            ? undefined
            : yield* step(
                `evaluate/${round}`,
                {
                  returns: Evidence,
                  label: {
                    title: `Evaluating ${chosen.candidate}`,
                    outcome: (e) => evidenceText(e, ""),
                  },
                },
                Effect.tryPromise({
                  try: async () => ({
                    ...(await archimedes.evaluate(
                      tools.evaluator,
                      NodePath.join(prepared.folder, "eval", `${round}`),
                      {
                        candidate: chosen.candidate,
                        change: payload.change,
                        seedFirst: prepared.seedFirst,
                        seedCount: SEED_COUNT,
                        look: round,
                      },
                    )),
                    at: seconds(),
                  }),
                  catch: failure,
                }),
              );
        withoutImprovement =
          evidence?.kind === "accepted" && evidence.verdict === "improvement"
            ? 0
            : withoutImprovement + 1;
        const decision = yield* controller(
          `decide/${round}`,
          round,
          [],
          evidence?.kind === "accepted"
            ? { verdict: evidence.verdict, evidenceTime: evidence.at, spentMicros: charged }
            : undefined,
        );
        rounds.push({
          round,
          experiment: chosen,
          job,
          ended,
          stepsDone,
          charged,
          checkpoint: checked.kind === "valid" ? `sha256 ${checked.sha256}` : checked.why,
          evidence: evidenceText(evidence, checked.kind === "invalid" ? checked.why : ""),
          decision,
        });
        if (decision.stop !== "continue")
          return yield* finish(`the ${decision.stop} limit, after round ${round}`);
      }
    }),
  );
