// The Archimedes experiment on a test V3 Studio: the server's own loader and engine on a throwaway
// database, a stub hypothesis agent, and stand-ins for Archimedes' three programs
// (`fake-archimedes.mjs`). Nothing here runs Archimedes, an agent or a box.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as PlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { WorkflowAgents } from "../../../apps/server/src/workflows/WorkflowAgents.ts";
import * as WorkflowEngine from "../../../apps/server/src/workflows/WorkflowEngine.ts";
import { unavailable, WorkflowForge } from "../../../apps/server/src/workflows/WorkflowForge.ts";
import { loadDefinitions } from "../../../apps/server/src/workflows/WorkflowRuntime.ts";
import { readExperiment } from "../../../apps/server/src/workflows/workflow.ts";
import * as Workflows from "../../../apps/server/src/workflows/Workflows.ts";
import { ENDED, MIGRATIONS, OWNER_SESSION, plainSteps } from "./harness.ts";

const HERE = import.meta.dirname;
const TICKET = NodePath.join(HERE, "..", "ticket.ts");
const FAKE = NodePath.join(HERE, "fake-archimedes.mjs");
/** Stands for the evaluator's task keys: nothing the run keeps or shows may hold it. */
export const KEY = ["task", "key", "never", "shown", "7f3a9c"].join("-");
/** Set in the server's environment: no Archimedes program may get it. */
export const SERVER_ONLY = "LOOP_TEST_SERVER_ONLY";

export interface Turn {
  readonly step: string;
  readonly role: string | undefined;
  readonly prompt: string;
  readonly workspace: unknown;
}

export interface Call {
  readonly tool: string;
  readonly args: ReadonlyArray<string>;
  readonly env: ReadonlyArray<string>;
}

export interface Scenario {
  readonly payload?: Record<string, unknown>;
  readonly limits?: Record<string, unknown>;
  readonly script?: {
    readonly instant?: boolean;
    readonly faults?: Record<string, string>;
    readonly verdicts?: Record<string, string>;
    /** How many status reads in a row fail as damaged before one works. */
    readonly damagedStatus?: number;
    /** The exit code of those failed reads: 1, a damaged folder, by default. */
    readonly statusExit?: number;
    /** The status read, counted from 1, that takes this many seconds before it answers. */
    readonly slowStatus?: { readonly read: number; readonly seconds: number };
    /** Every cancel fails as damaged. */
    readonly damagedCancel?: boolean;
    /** How many cancels first exit 7, a code the trainer gives no meaning. */
    readonly cancelFails?: number;
    /** The rounds whose jobs' deletes fail as damaged. */
    readonly failDelete?: ReadonlyArray<string>;
    /** The controller's file versions: the input it reads and the decision it writes, 2 each by default. */
    readonly controller?: { readonly reads?: number; readonly writes?: number };
  };
  /** The hypothesis agent's answer to each turn; by default two different experiments. */
  readonly agent?: (turn: Turn) => unknown;
  /** The owner's answer to each question; `null` leaves it open. */
  readonly answer?: (name: string) => string | null | undefined;
  /** The server stops once this holds of the programs' calls, and starts again on the same file. */
  readonly restartWhen?: (calls: ReadonlyArray<Call>) => boolean;
  /** The owner cancels the run once this holds of the programs' calls. */
  readonly cancelWhen?: (calls: ReadonlyArray<Call>) => boolean;
}

export const experiment = (
  change: string,
  candidate: string,
  steps = 2,
  predicted_gain = 100_000,
) => ({
  change,
  candidate,
  predicted_gain,
  steps,
});

/** Round 1 tries `baseline`, round 2 `bad`, each with its own change. */
const twoHypotheses = (turn: Turn) =>
  turn.step === "hypothesis/1"
    ? { experiments: [experiment("Probe the cheapest arm first", "baseline")] }
    : { experiments: [experiment("Scale up the arm with the best prior", "bad")] };

/** What `archimedes-experiment` says a run on `input` is held to, as the owner's card shows it. */
export const termsOf = (input: unknown) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const loaded = yield* loadDefinitions(TICKET, ++lifetimes);
      const found = loaded.find((one) => one.name === "archimedes-experiment");
      return yield* readExperiment(found!, input);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(args[0]!, args.slice(1), { cwd, stdio: "pipe" }).toString().trim();

/** A checkout whose `make` does nothing and whose `build/` holds the stand-ins. */
const fakeCheckout = (folder: string, script: Scenario["script"]) => {
  const checkout = NodePath.join(folder, "archimedes");
  NodeFS.mkdirSync(NodePath.join(checkout, "build"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(checkout, "Makefile"), "all:\n\t@true\n");
  NodeFS.writeFileSync(NodePath.join(checkout, ".gitignore"), "build/\n");
  sh(checkout, "git", "init", "-q");
  sh(checkout, "git", "add", "Makefile", ".gitignore");
  sh(
    checkout,
    "git",
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.com",
    "commit",
    "-qm",
    "fake",
  );
  const build = NodePath.join(checkout, "build");
  NodeFS.writeFileSync(NodePath.join(build, "fake.json"), JSON.stringify({ key: KEY, ...script }));
  for (const [file, tool] of [
    ["trainer", "trainer"],
    ["archimedes-controller", "controller"],
    ["evaluator", "evaluator"],
  ]) {
    NodeFS.writeFileSync(
      NodePath.join(build, file!),
      `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" ${tool} "${build}" "$@"\n`,
      { mode: 0o755 },
    );
  }
  return { checkout, build, commit: sh(checkout, "git", "rev-parse", "HEAD") };
};

const callsIn = (build: string): ReadonlyArray<Call> => {
  const file = NodePath.join(build, "calls.jsonl");
  if (!NodeFS.existsSync(file)) return [];
  return NodeFS.readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Call);
};

/** Waits until `holds`, woken by each change in `folder`. */
const until = (folder: string, holds: () => boolean) =>
  Effect.callback<void>((resume) => {
    const check = () => {
      if (holds()) {
        watcher.close();
        resume(Effect.void);
      }
    };
    const watcher = NodeFS.watch(folder, check);
    check();
    return Effect.sync(() => watcher.close());
  });

let lifetimes = 1000;

export const runExperiment = async (scenario: Scenario) => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-experiment-"));
  const fake = fakeCheckout(folder, scenario.script);
  const data = NodePath.join(folder, "data");
  const boxesLog = NodePath.join(folder, "boxes.log");
  const boxes = NodePath.join(folder, "loop-box");
  NodeFS.writeFileSync(boxes, `#!/bin/sh\necho "$@" >> "${boxesLog}"\n`, { mode: 0o755 });
  NodeFS.cpSync(NodePath.join(HERE, "..", "briefs.example"), NodePath.join(folder, "briefs"), {
    recursive: true,
  });
  const example = JSON.parse(
    NodeFS.readFileSync(NodePath.join(HERE, "..", "projects.example.json"), "utf8"),
  ) as { projects: { example: Record<string, unknown> } };
  NodeFS.writeFileSync(
    NodePath.join(folder, "projects.json"),
    JSON.stringify({
      warden: { port: 1 },
      github: {
        api: "http://127.0.0.1:1",
        app: {
          client_id: "Iv-test",
          private_key: NodePath.join(folder, "none.pem"),
          installation: 1,
        },
        gate_app: "loop-gate[bot]",
      },
      boxes,
      archimedes: { checkout: fake.checkout, commit: fake.commit, data },
      projects: {
        example: {
          ...example.projects.example,
          project: "project-1",
          repo: "owner/archimedes",
          briefs: NodePath.join(folder, "briefs"),
          checkout: undefined,
          worktrees: undefined,
        },
      },
    }),
  );
  process.env["LOOP_PROJECTS"] = NodePath.join(folder, "projects.json");
  process.env[SERVER_ONLY] = "1";

  const turns: Array<Turn> = [];
  const outputs = new Map<string, unknown>();
  const answerOf = scenario.agent ?? twoHypotheses;
  const agents = WorkflowAgents.of({
    start: Effect.fn("test.agents.start")(function* (input) {
      if (!outputs.has(input.key)) {
        const turn: Turn = {
          step: input.origin.step,
          role: input.origin.role,
          prompt: input.prompt,
          workspace: input.launch?.workspace,
        };
        turns.push(turn);
        outputs.set(input.key, answerOf(turn));
      }
      return yield* Effect.succeed({ threadId: `thread-${input.key}`, turnId: input.key });
    }),
    result: Effect.fn("test.agents.result")(function* (turn) {
      return yield* Effect.succeed({
        ending: "completed" as const,
        detail: "",
        reply: "",
        output: outputs.get(turn.turnId) as never,
      });
    }),
    interrupt: Effect.fn("test.agents.interrupt")(function* () {
      return yield* Effect.succeed("ended" as const);
    }),
  });
  const database = NodeSqliteClient.layer({ filename: NodePath.join(folder, "state.sqlite") });
  const payload = {
    project: "example",
    objective: "Raise success on the dev split",
    change: "decision",
    candidates: ["baseline", "bad"],
    step_cost_micros: 250,
    poll_seconds: 1,
    ...scenario.payload,
    limits: {
      time_seconds: 600,
      rounds: 2,
      money_micros: 1_000_000,
      patience_rounds: 5,
      max_evidence_age_seconds: 3600,
      ...scenario.limits,
    },
  };
  const answered: Array<string> = [];

  // A new load each time: the same one again would find the module cached and register nothing.
  const serve = () =>
    Effect.map(Effect.orDie(loadDefinitions(TICKET, ++lifetimes)), (loaded) =>
      WorkflowEngine.layer(loaded).pipe(
        Layer.provide(Layer.succeed(WorkflowAgents, agents)),
        Layer.provide(Layer.succeed(WorkflowForge, WorkflowForge.of(unavailable))),
        Layer.provide(database),
        Layer.provide(PlatformCrypto.layer),
        Layer.orDie,
      ),
    );
  /** Answers the run's questions until it ends. */
  const drive = Effect.fn("test.drive")(function* (runId: string) {
    const workflows = yield* Workflows.Workflows;
    const asked = new Set<string>();
    for (;;) {
      const run = yield* workflows
        .waitFor(
          runId,
          (now) =>
            ENDED.includes(now.status) ||
            (now.status === "waiting" &&
              now.detail !== null &&
              now.detail.startsWith("trainer/") &&
              !asked.has(now.detail)),
        )
        .pipe(Effect.timeout("60 seconds"));
      if (ENDED.includes(run.status)) return run;
      const name = run.detail!;
      asked.add(name);
      const read = yield* workflows.get(runId);
      const question = read.questions.find((open) => open.name === name);
      const choice = scenario.answer?.(name);
      if (choice === null) continue;
      if (question === undefined || choice === undefined) {
        return yield* Effect.die(new Error(`The run asked ${name}, which the test didn't expect.`));
      }
      answered.push(`${name}: ${choice}`);
      yield* workflows.answer(
        runId,
        name,
        { choice, asking: question.asking ?? "" },
        { label: "test", sessionId: OWNER_SESSION },
      );
    }
  });
  const calledSo = (when: (calls: ReadonlyArray<Call>) => boolean) =>
    until(fake.build, () => when(callsIn(fake.build)));
  const start = Effect.gen(function* () {
    const workflows = yield* Workflows.Workflows;
    const started = yield* workflows.start("archimedes-experiment", payload, {
      idempotencyKey: "experiment-under-test",
    });
    return started.runId;
  });

  const program = Effect.gen(function* () {
    yield* Effect.provide(MIGRATIONS, database);
    const stopAt = scenario.restartWhen;
    const runId =
      stopAt === undefined
        ? undefined
        : yield* Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                const started = yield* start;
                const first = yield* Effect.raceFirst(
                  Effect.map(drive(started), (run) => run.status),
                  Effect.as(calledSo(stopAt), undefined),
                );
                if (first !== undefined) {
                  return yield* Effect.die(new Error(`The run ended ${first} before the restart`));
                }
                return started;
              }),
              yield* serve(),
            ),
          );
    return yield* Effect.scoped(
      Effect.provide(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const id = runId ?? (yield* start);
          const cancelAt = scenario.cancelWhen;
          if (cancelAt !== undefined) {
            const first = yield* Effect.raceFirst(
              Effect.map(drive(id), (run) => run.status),
              Effect.as(calledSo(cancelAt), undefined),
            );
            if (first !== undefined) {
              return yield* Effect.die(new Error(`The run ended ${first} before the cancel`));
            }
            yield* workflows.cancel(id, "the test cancels it");
            // The cleanup runs beside the engine once the run is cancelled; cleaning its boxes
            // comes after its jobs and their record.
            yield* until(folder, () => NodeFS.existsSync(boxesLog));
          } else {
            yield* drive(id);
          }
          const read = yield* workflows.get(id);
          const stored = yield* workflows.stored(`archimedes/jobs/${id}/`);
          return { ...read, stored };
        }),
        yield* serve(),
      ),
    );
  });
  try {
    const ended = await Effect.runPromise(Effect.provide(program, NodeServices.layer));
    const runFolder = NodeFS.existsSync(data)
      ? NodePath.join(data, NodeFS.readdirSync(data)[0] ?? "")
      : data;
    const jobsDir = NodePath.join(runFolder, "jobs");
    const read = (file: string) =>
      NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : undefined;
    const report = read(NodePath.join(runFolder, "report.md"));
    const everything = JSON.stringify({ ...ended, turns, report });
    // Every run checks that the evaluator's task key reached no step, agent, store or report.
    if (everything.includes(KEY)) throw new Error("The task key reached the run");
    plainSteps(ended.steps);
    return {
      ...ended,
      turns,
      answered,
      calls: callsIn(fake.build),
      commit: fake.commit,
      report,
      jobs: NodeFS.existsSync(jobsDir)
        ? NodeFS.readdirSync(jobsDir)
            .filter((file) => file.endsWith(".job"))
            .map(
              (file) =>
                JSON.parse(NodeFS.readFileSync(NodePath.join(jobsDir, file), "utf8")) as Record<
                  string,
                  unknown
                >,
            )
        : [],
      checkpoints: NodeFS.existsSync(jobsDir)
        ? NodeFS.readdirSync(jobsDir).filter((file) => file.endsWith(".ckpt"))
        : [],
      boxes: read(boxesLog)?.trim().split("\n") ?? [],
      everything,
    };
  } finally {
    NodeFS.rmSync(folder, { recursive: true, force: true });
  }
};
