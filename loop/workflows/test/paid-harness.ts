// A project's paid experiment on the dispatcher's test V3 Studio (`dispatcher-harness.ts`), with a
// stand-in for the project's program (`fake-paid.mjs`) in a checkout of its own, built as the
// workflow builds it. Nothing here pays, trains or reaches a provider.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";

import * as Workflows from "../../../apps/server/src/workflows/Workflows.ts";
import * as keys from "../lib/keys.ts";
import { world } from "./dispatcher-harness.ts";
import { plainSteps } from "./harness.ts";

export type Service = Workflows.Workflows["Service"];
export const PROJECT = "project-1";
export const PAID = "paid-experiment";
/** What a call had beside what the shell around the stand-in sets itself. */
export const envOf = ({ env }: Call) =>
  Object.fromEntries(
    Object.entries(env).filter(([name]) => !["PWD", "OLDPWD", "SHLVL", "_"].includes(name)),
  );
/** What the program writes to its errors on every call. */
export const SECRET = ["stderr", "never", "shown", "51be"].join("-");
export const ENDED = ["completed", "stopped", "skipped", "cancelled"];
/** The workflow's waits, short; `LOOP_TEST_PAID` gives them to the workflows' test file. */
const FAST = {
  every: 20,
  step: 300,
  same: 500,
  later: 30,
  muchLater: 40,
  // Long, as a busy machine may take seconds to start the program; a test of one gives its own.
  silent: 20_000,
  alarm: 20_000,
  answer: 15_000,
};

/** How the stand-in behaves: `fake-paid.mjs` says what each is. */
export interface Script {
  readonly bill?: "fine" | "above" | "unknown";
  readonly billed?: number;
  readonly recorded?: number;
  readonly plans?: number;
  readonly price?: number;
  readonly rule?: string;
  readonly parts?: ReadonlyArray<readonly [string, number, number, number]>;
  readonly failed?: string;
  readonly verdict?: string;
  readonly lines?: ReadonlyArray<string>;
  readonly stops?: number;
  readonly faults?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly lasts?: ReadonlyArray<string>;
}
export interface Call {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}

const SETTINGS = {
  learning_rate: { kind: "number", min: 0.00001, max: 0.01 },
  passes: { kind: "whole", min: 1, max: 4 },
  words: { kind: "choice", of: ["short", "long", "very  long"] },
  asks: { kind: "text", most: 80 },
};
/** What the stand-in is given; $2 at most. */
export const INPUT = {
  project: "example",
  title: "Try shorter answers",
  most_micro_usd: 2_000_000,
  settings: {
    learning_rate: 0.0002,
    passes: 2,
    words: "short",
    // Nothing in it may be read by a shell, an option parser or a page.
    asks: `--most 9 "Isn't" a short answer enough? \\ $(id) \`id\` été`,
  },
};

const sh = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(args[0]!, args.slice(1), { cwd, stdio: "pipe" }).toString().trim();
const AS = ["-c", "user.name=t", "-c", "user.email=t@example.com"];

/** Each test's folder: the program's checkout, what it was asked, and the runs' data. */
const project = (script: Script) => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-paid-"));
  const [checkout, control, data] = ["program", "control", "data"].map((name) =>
    NodePath.join(folder, name),
  ) as [string, string, string];
  NodeFS.mkdirSync(NodePath.join(checkout, "src"), { recursive: true });
  NodeFS.mkdirSync(control);
  const say = (next: Script) =>
    NodeFS.writeFileSync(
      NodePath.join(control, "script.json"),
      JSON.stringify({ secret: SECRET, ...next }),
    );
  say(script);
  NodeFS.copyFileSync(
    NodePath.join(import.meta.dirname, "fake-paid.mjs"),
    NodePath.join(checkout, "src", "experiment.mjs"),
  );
  // The program needs what lies beside it, so one copied out of its checkout wouldn't run.
  NodeFS.writeFileSync(
    NodePath.join(checkout, "src", "beside.mjs"),
    `export const PLAN_NAMES = ${JSON.stringify(Object.keys(SETTINGS).sort())};\n`,
  );
  NodeFS.writeFileSync(NodePath.join(checkout, "src", "control.txt"), control);
  NodeFS.writeFileSync(
    NodePath.join(checkout, "src", "experiment.sh"),
    `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/../src/experiment.mjs" "$@"\n`,
  );
  NodeFS.writeFileSync(
    NodePath.join(checkout, "Makefile"),
    `all:\n\techo built >> "${control}/builds"\n\tenv > "${control}/build-env"\n\ttest ! -e "${control}/no-build"\n\tmkdir -p build\n\tcp src/experiment.sh build/experiment\n\tchmod +x build/experiment\n`,
  );
  NodeFS.writeFileSync(NodePath.join(checkout, ".gitignore"), "build/\n");
  sh(checkout, "git", "init", "-q");
  sh(checkout, "git", "add", ".");
  sh(checkout, "git", ...AS, "commit", "-qm", "The program");
  const lines = (name: string) => {
    const file = NodePath.join(control, name);
    if (!NodeFS.existsSync(file)) return [];
    return NodeFS.readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line !== "");
  };
  return {
    folder,
    control,
    data,
    /** Changes how the program behaves from now on. */
    say,
    /** The same for a run to come, with what was asked before it forgotten. */
    next: (script: Script) => {
      say(script);
      for (const name of ["calls.jsonl", "starts", "stopped"]) {
        NodeFS.rmSync(NodePath.join(control, name), { force: true });
      }
    },
    commit: sh(checkout, "git", "rev-parse", "HEAD"),
    checkout,
    calls: () => lines("calls.jsonl").map((line) => JSON.parse(line) as Call),
    starts: () => lines("starts").length,
    /** How often the program said that all is stopped. */
    stopped: () => lines("stopped").length,
    builds: () => lines("builds").length,
    /** What `make` had for an environment, a line each. */
    buildEnv: () => lines("build-env"),
  };
};

let proposals = 0;

/** A test server with the project's paid experiments set up, its dispatcher on. */
export const paid = (
  script: Script = {},
  options: {
    readonly times?: Partial<typeof FAST>;
    readonly commit?: string;
    readonly environment?: Readonly<Record<string, string>>;
  } = {},
) => {
  const program = project(script);
  const w = world(
    { runs: 1, wakes: 60 },
    {
      experiments: [PAID],
      paid: {
        checkout: program.checkout,
        commit: options.commit ?? program.commit,
        data: program.data,
        settings: SETTINGS,
        ...(options.environment === undefined ? {} : { environment: options.environment }),
      },
    },
  );
  const settings = process.env["LOOP_PROJECTS"];
  /** Makes this test's server the one that loads next, where a test has several. */
  const use = () => {
    process.env["LOOP_PROJECTS"] = settings;
    process.env["LOOP_TEST_PAID"] = JSON.stringify({ ...FAST, ...options.times });
  };
  use();

  const ended = (workflows: Service, runId: string) =>
    workflows
      .waitFor(runId, (run) => ENDED.includes(run.status))
      .pipe(Effect.timeout("40 seconds"));
  /** Proposes the experiment as its dispatcher does; the card's run once it asks, or ended. */
  const propose = Effect.fn("test.propose")(function* (workflows: Service, input: unknown) {
    const { runId } = yield* workflows.start(
      "loop-dispatcher-experiment",
      {
        projectId: PROJECT,
        workflow: PAID,
        title: "Try shorter answers",
        body: "Short ones may win.",
        input,
      },
      {
        idempotencyKey: `${keys.dispatcherExperimentProposals(PROJECT)}${++proposals}/`,
        subject: {
          kind: "thread",
          key: "thread-1",
          address: { threadId: "thread-1", projectId: PROJECT },
          title: "",
        },
      },
    );
    return yield* workflows
      .waitFor(
        runId,
        (run) =>
          ENDED.includes(run.status) || (run.status === "waiting" && run.detail === "experiment"),
      )
      .pipe(Effect.timeout("30 seconds"));
  });
  /** The owner's Yes: how the card ended. */
  const answered = Effect.fn("test.answered")(function* (workflows: Service, card: string) {
    const { questions } = yield* workflows.get(card);
    yield* workflows.answer(
      card,
      "experiment",
      { choice: "Yes", asking: questions[0]?.asking ?? "" },
      { label: "test", sessionId: "owner-session" },
    );
    return yield* ended(workflows, card);
  });
  /** The same: the experiment's run it started. */
  const approve = Effect.fn("test.approve")(function* (workflows: Service, card: string) {
    const { detail } = yield* answered(workflows, card);
    const own = /: run (.+)$/.exec(detail ?? "")?.[1];
    if (own === undefined) {
      return yield* Effect.die(new Error(`The Yes started no run: ${detail}`));
    }
    return own;
  });
  /** Proposes it and says Yes: the run. */
  const begin = Effect.fn("test.begin")(function* (workflows: Service, input: unknown = INPUT) {
    return yield* approve(workflows, (yield* propose(workflows, input)).runId);
  });
  /** Does `body` while the program is in its call number `nth`, which only then goes on. */
  const during = <A, E, R>(nth: number, body: Effect.Effect<A, E, R>) => {
    const hold = NodePath.join(program.control, "hold");
    return Effect.sync(() => NodeFS.writeFileSync(hold, `${nth}`)).pipe(
      Effect.andThen(until((calls) => calls.length >= nth)),
      Effect.andThen(body),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(hold, { force: true }))),
    );
  };
  /** Waits until step `name` of a run is `status`, and reads it as the run's page has it. */
  const stepped = (workflows: Service, runId: string, name: string, status: string) =>
    Effect.gen(function* () {
      for (;;) {
        const found = (yield* workflows.get(runId)).steps.find((one) => one.name === name);
        if (found?.status === status) return found;
        yield* Effect.sleep("20 millis");
      }
    }).pipe(Effect.timeout("40 seconds"));
  /** Waits until `holds` of what the program was asked. */
  const until = (holds: (calls: ReadonlyArray<Call>) => boolean) =>
    Effect.gen(function* () {
      while (!holds(program.calls())) yield* Effect.sleep("10 millis");
    }).pipe(Effect.timeout("40 seconds"));
  /** Waits until the owner was told `many` things. */
  const told = (workflows: Service, many: number) =>
    Effect.gen(function* () {
      while ((yield* notices(workflows)).length < many) yield* Effect.sleep("20 millis");
    }).pipe(Effect.timeout("40 seconds"));
  /** What the owner was told, by its card's title, those taken back too, oldest first. */
  const notices = Effect.fn("test.notices")(function* (workflows: Service) {
    const all = (yield* workflows.list({ limit: 200 })).filter(
      (run) => run.workflow === "paid-experiment-notice",
    );
    return yield* Effect.forEach(all.toReversed(), ({ runId }) =>
      Effect.map(
        workflows.waitFor(runId, (run) => run.status !== "running"),
        (run) => ({ title: run.title, open: run.endedAt === null, runId }),
      ),
    );
  });
  /** The server's life in which the project's dispatcher begins; it has heard nothing yet. */
  const first = <A, E>(body: (workflows: Service) => Effect.Effect<A, E, Workflows.Workflows>) =>
    w.serve(
      Effect.gen(function* () {
        yield* w.watch;
        return yield* body(yield* Workflows.Workflows);
      }),
    );
  /** A later one, after a restart. */
  const again = <A, E>(body: (workflows: Service) => Effect.Effect<A, E, Workflows.Workflows>) =>
    w.serve(Effect.flatMap(Workflows.Workflows, body));
  /**
   * What holds after every paid run `runId`, however it ended: its program was asked to stop until
   * it said it had, last of all; it began one training at most; nothing is at work any more; and
   * no word of its errors is anywhere a page, a card or a message reads.
   */
  const left = Effect.fn("test.left")(function* (workflows: Service, runId: string) {
    while ((yield* workflows.stored("at-work/")).length > 0) yield* Effect.sleep("20 millis");
    const asked = program.calls().filter((call) => call.command !== "bill");
    if (program.calls().length > 0) {
      expect(asked.at(-1)?.command).toBe("stop");
      expect(program.stopped()).toBeGreaterThan(0);
    }
    expect(program.starts()).toBeLessThanOrEqual(1);
    expect(yield* w.kept).not.toContain(SECRET);
    expect(w.turns.filter((turn) => turn.prompt.includes(SECRET))).toEqual([]);
    const read = yield* workflows.get(runId);
    plainSteps(read.steps);
    return read;
  }, Effect.timeout("40 seconds"));
  return {
    ...w,
    ...program,
    use,
    left,
    first,
    again,
    ended,
    propose,
    approve,
    answered,
    begin,
    until,
    during,
    stepped,
    notices,
    told,
    run: <A, E>(body: Parameters<typeof w.run<A, E>>[0]) =>
      w
        .run(Effect.andThen(w.migrate, body))
        .finally(() => NodeFS.rmSync(program.folder, { recursive: true, force: true })),
  };
};

/** Runs one for each of `scripts` in turn on one server, from its card to its end, and reads it. */
export const wholes = async <K extends string>(scripts: Readonly<Record<K, Script>>) => {
  const p = paid();
  const read = Effect.fn("test.whole")(function* (workflows: Service, script: Script) {
    const told = (yield* p.notices(workflows)).length;
    p.next(script);
    const id = yield* p.begin(workflows);
    yield* p.ended(workflows, id);
    return {
      ...(yield* p.left(workflows, id)),
      notices: (yield* p.notices(workflows)).slice(told),
      calls: p.calls(),
      starts: p.starts(),
    };
  });
  const all = await p.run(
    p.first((workflows) =>
      Effect.forEach(Object.entries<Script>(scripts), ([name, script]) =>
        Effect.map(read(workflows, script), (one) => [name, one] as const),
      ),
    ),
  );
  return Object.fromEntries(all) as Record<K, (typeof all)[number][1]>;
};
export type Read = Awaited<ReturnType<typeof wholes>>[string];
/** What the program was asked, in order, by its commands. */
export const commands = (read: Read) => read.calls.map((call) => call.command);
export const count = (calls: ReadonlyArray<Call>, command: string) =>
  calls.filter((call) => call.command === command).length;
