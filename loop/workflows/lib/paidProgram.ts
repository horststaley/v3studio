// A project's own program for paid experiments, as `paidExperiment.ts` runs it: its settings on the
// server, its one built checkout a commit, and its four commands. It holds the caps, the prices and the key;
// what it writes is text to show, never to follow, and of its errors only the log gets a word. Used
// only inside steps.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as archimedes from "./archimedes.ts";
import { spelled } from "./briefs.ts";
import { loadMachine, type Paid } from "./projects.ts";

const Count = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
/** What a proposal may set a setting to; each project's settings on the server say which. */
export const Value = Schema.Union([Schema.String, Schema.Number]);
export type Values = Readonly<Record<string, typeof Value.Type>>;

export const PAID = "paid-experiment";
/** What a paid experiment is started with, by the owner's Yes to a card that shows all of it. */
export const PaidRun = Schema.Struct({
  /** The project's name in the loop's settings. */
  project: Schema.String,
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  /** The most it may cost, in whole millionths of a US dollar. */
  most_micro_usd: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
  /** What the program is given, each by its name. */
  settings: Schema.Record(Schema.String, Value),
});

// A digest goes on a command line, so nothing in one can read as an option.
const Digest = Schema.String.check(Schema.isPattern(/^[0-9A-Za-z][0-9A-Za-z:_-]{0,127}$/));
export const PHASES = ["train", "load", "score", "unload", "report"] as const;
export type Phase = (typeof PHASES)[number];

export const Bill = Schema.Struct({
  state: Schema.Literals(["fine", "above", "unknown"]),
  billed_micro_usd: Schema.optional(Schema.Json),
  recorded_micro_usd: Schema.optional(Schema.Json),
});
export type Bill = typeof Bill.Type;
export const Plan = Schema.Union([
  Schema.Struct({ state: Schema.Literal("working") }),
  Schema.Struct({
    state: Schema.Literal("ready"),
    most_micro_usd: Count,
    rule: Schema.String,
    digest: Digest,
  }),
]);
export type Plan = typeof Plan.Type;
const Report = Schema.Struct({
  verdict: Schema.Literals(["improvement", "insufficient", "worse"]),
  lines: Schema.Array(Schema.String),
  charged_micro_usd: Count,
  seconds: Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
});
export type Report = typeof Report.Type;
export const Go = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("working"),
    phase: Schema.Literals(PHASES),
    done: Count,
    of: Count,
    charged_micro_usd: Count,
  }),
  Schema.Struct({ state: Schema.Literal("done"), report: Report }),
  Schema.Struct({
    state: Schema.Literal("failed"),
    why: Schema.String,
    charged_micro_usd: Count,
  }),
]);
export type Go = typeof Go.Type;
export const Stop = Schema.Union([
  Schema.Struct({ state: Schema.Literal("working") }),
  Schema.Struct({ state: Schema.Literal("stopped"), charged_micro_usd: Count }),
]);
const Reason = Schema.Struct({ why: Schema.String });

const TEXT_MOST = 300;
/** The server keeps no more points of a step. */
const LINES_MOST = 12;
/** The program's text as it is shown: on one line, cut to length, nothing in it unseen. */
export const shown = (text: string) => {
  const line = spelled(text.toWellFormed()).replace(/\s+/g, " ").trim();
  return line.length <= TEXT_MOST ? line : `${line.slice(0, TEXT_MOST - 1).toWellFormed()}…`;
};
export const shownLines = (lines: ReadonlyArray<string>) => {
  const said = lines.map(shown).filter((line) => line !== "");
  if (said.length <= LINES_MOST) return said;
  const kept = said.slice(0, LINES_MOST - 1);
  return [...kept, `${said.length - kept.length} more lines are left out`];
};

export const failure = (error: unknown) =>
  error instanceof Error ? error : new Error(String(error));
const LOGGED_MOST = 2_000;
const NO_REASON = "it gave no reason";

/**
 * What the program at `program` answers to `args`: an `answer`; where it `refuses`, by exit 3, why
 * it was `refused`; why it is `broken`, by exit 1; or undefined when that is no answer, as it
 * didn't run or answer in time, ended any other way, or wrote what doesn't fit. Never fails. The
 * log alone gets its errors.
 */
export const answerOf = Effect.fn("paidProgram.answerOf")(function* <A, I>(
  at: {
    readonly project: string;
    readonly program: string;
    readonly cwd: string;
    readonly ms: number;
  },
  args: ReadonlyArray<string>,
  answers: Codec<A, I>,
  refuses = false,
) {
  const command = args[0];
  // Read anew for each call, so that no step keeps them.
  const env = yield* Effect.result(
    Effect.try({ try: () => paidOf(at.project).environment ?? {}, catch: failure }),
  );
  if (env._tag === "Failure") {
    yield* Effect.logWarning("The settings of a project's program couldn't be read", {
      command,
      error: env.failure.message,
    });
    // Something may be costing money, so `stop` is asked all the same.
    if (command !== "stop") return undefined;
  }
  const ran = yield* Effect.result(
    Effect.tryPromise({
      try: () =>
        archimedes.exec(at.program, args, at.cwd, at.ms, {
          home: NodeOS.homedir(),
          env: env._tag === "Success" ? env.success : {},
        }),
      catch: failure,
    }),
  );
  if (ran._tag === "Failure") {
    yield* Effect.logWarning("A project's program didn't run", {
      command,
      error: ran.failure.message,
    });
    return undefined;
  }
  const { code, stdout, stderr } = ran.success;
  if (code !== 0 || stderr !== "") {
    yield* Effect.logWarning("A project's program wrote an error", {
      command,
      code,
      stderr: stderr.slice(0, LOGGED_MOST),
    });
  }
  const read = <B, J>(schema: Codec<B, J>) =>
    Option.getOrUndefined(Schema.decodeOption(Schema.fromJsonString(schema))(stdout));
  if (code === 1) return { broken: shown(read(Reason)?.why ?? "") || NO_REASON };
  if (code === 3 && refuses) {
    const refused = read(Reason);
    return refused === undefined ? undefined : { refused: shown(refused.why) || NO_REASON };
  }
  const answer = code === 0 ? read(answers) : undefined;
  return answer === undefined ? undefined : { answer };
});

/** What `answerOf` makes of the program's word. */
export type Answered<A> =
  | { readonly answer: A }
  | { readonly refused: string }
  | { readonly broken: string }
  | undefined;

/** What project entry `name` has on the server for paid experiments. */
export const paidOf = (name: string): Paid => {
  const projects = loadMachine()?.projects ?? {};
  const paid = Object.hasOwn(projects, name) ? projects[name]?.paid : undefined;
  if (paid === undefined) {
    throw new Error(`The server's settings name no program for paid experiments of ${name}`);
  }
  return paid;
};

const takes = (setting: Paid["settings"][string]) =>
  setting.kind === "choice"
    ? `one of ${setting.of
        .filter(isLine)
        .map((one) => JSON.stringify(one))
        .join(", ")}`
    : setting.kind === "text"
      ? `one line of text, 1 to ${setting.most} characters, nothing invisible, single spaces`
      : `a ${setting.kind === "whole" ? "whole number" : "number"} from ${setting.min} to ${setting.max}`;
/** Text that a card shows just as it is: on one line, nothing invisible, no space but single ones. */
const isLine = (text: string) =>
  text !== "" &&
  text.isWellFormed() &&
  spelled(text) === text &&
  text.replace(/\s+/g, " ").trim() === text;
const fits = (setting: Paid["settings"][string], value: unknown) =>
  setting.kind === "choice"
    ? typeof value === "string" && isLine(value) && setting.of.includes(value)
    : setting.kind === "text"
      ? typeof value === "string" && isLine(value) && [...value].length <= setting.most
      : typeof value === "number" &&
        Number.isFinite(value) &&
        (setting.kind === "number" || Number.isSafeInteger(value)) &&
        value >= setting.min &&
        value <= setting.max;

/** `values`, when they are exactly the settings the project's owner lets a proposal make. */
export const checked = (paid: Paid, values: Values): Values => {
  const allowed = Object.entries(paid.settings);
  const wrong = [
    ...allowed
      .filter(
        ([name, setting]) => !fits(setting, Object.hasOwn(values, name) ? values[name] : undefined),
      )
      .map(([name]) => name),
    ...Object.keys(values).filter((name) => !Object.hasOwn(paid.settings, name)),
  ];
  if (wrong.length === 0) return values;
  throw new Error(
    `\`settings\` doesn't fit at ${wrong.map((name) => JSON.stringify(name)).join(", ")}. It takes all of these and no other: ${allowed
      .map(([name, setting]) => `${JSON.stringify(name)}, ${takes(setting)}`)
      .join("; ")}`,
  );
};

/** A file that is there whole or not at all, also after a power cut. */
const putFile = (file: string, mode: number, write: (partial: string) => void) => {
  const partial = `${file}.${NodeCrypto.randomUUID()}.partial`;
  write(partial);
  NodeFS.chmodSync(partial, mode);
  const open = NodeFS.openSync(partial, "r");
  try {
    NodeFS.fsyncSync(open);
  } finally {
    NodeFS.closeSync(open);
  }
  NodeFS.renameSync(partial, file);
};

/** A run's folder under `data`, by a digest of its id, which may hold any character. */
export const folderOf = (paid: Paid, runId: string) =>
  NodePath.join(
    paid.data,
    `paid-${NodeCrypto.createHash("sha256").update(runId).digest("hex").slice(0, 24)}`,
  );

/** Writes a run's settings where the program reads them, the one place they go. */
export const writePlan = (folder: string, values: Values) => {
  NodeFS.mkdirSync(folder, { recursive: true, mode: 0o700 });
  putFile(NodePath.join(folder, "plan.json"), 0o600, (partial) =>
    NodeFS.writeFileSync(partial, `${JSON.stringify(values, null, 2)}\n`),
  );
};

const GIT_MS = 5 * 60_000;
const BUILD_MS = 30 * 60_000;
const BUILD_OUTPUT_MAX = 64 << 20;
/**
 * The program at the pinned commit, in a worktree of the project's checkout made and built once
 * and shared by all runs: it needs what lies beside it, and a run keeps its path, so nothing here
 * changes one that is done. A mark written last says so; without it no run was given that one, and
 * it is made again. One caller at a time.
 */
export const built = Effect.fn("paidProgram.built")(function* (paid: Paid) {
  const tree = NodePath.join(paid.data, `program-${paid.commit}`);
  const done = `${tree}.built`;
  const program = NodePath.join(tree, "build", "experiment");
  if (NodeFS.existsSync(done)) return program;
  const run = Effect.fn("paidProgram.built.run")(function* (
    wrong: string,
    cwd: string,
    ms: number,
    file: string,
    ...args: ReadonlyArray<string>
  ) {
    const ran = yield* Effect.result(
      Effect.tryPromise({
        try: () =>
          archimedes.exec(file, args, cwd, ms, {
            home: NodeOS.homedir(),
            outputMax: BUILD_OUTPUT_MAX,
          }),
        catch: failure,
      }),
    );
    if (ran._tag === "Success" && ran.success.code === 0) return;
    yield* Effect.logWarning(
      "A project's program couldn't be built",
      ran._tag === "Failure"
        ? { file, error: ran.failure.message }
        : { file, code: ran.success.code, stderr: ran.success.stderr.slice(-LOGGED_MOST) },
    );
    return yield* Effect.fail(new Error(wrong));
  });
  const files = (change: () => void) =>
    Effect.try({ try: change, catch: failure }).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("A project's program couldn't be built", { error: error.message }),
      ),
      Effect.mapError(() => new Error("its folder on the server couldn't be written")),
    );
  yield* files(() => {
    NodeFS.mkdirSync(paid.data, { recursive: true, mode: 0o700 });
    NodeFS.rmSync(tree, { recursive: true, force: true });
  });
  // Forced twice, as a kill can leave git with a worktree there that it calls locked.
  yield* run(
    "its pinned commit couldn't be checked out on the server",
    paid.checkout,
    GIT_MS,
    "git",
    "worktree",
    "add",
    "--force",
    "--force",
    "--detach",
    tree,
    paid.commit,
  );
  yield* run("it didn't build on the server", tree, BUILD_MS, "make");
  if (!NodeFS.existsSync(program)) {
    return yield* Effect.fail(new Error("its build on the server made no `build/experiment`"));
  }
  // All of it is on the disk before the mark is, so a power cut can't leave a part that passes.
  yield* run("it couldn't be kept on the server", tree, GIT_MS, "sync", "-f", tree);
  yield* files(() =>
    putFile(done, 0o600, (partial) => NodeFS.writeFileSync(partial, `${paid.commit}\n`)),
  );
  return program;
});
