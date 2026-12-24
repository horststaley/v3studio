// Aristotle, the proof checker, through its own CLI, whose JSON and exit codes are documented;
// it documents no HTTP API. The CLI reads the loop's key from its login folder itself and runs
// with an environment built from nothing, so the key never reaches an argument, a step's result or
// an error. Used only inside steps.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { scrub } from "./proof.ts";

export interface AristotleConfig {
  /** The `aristotle` command. */
  readonly cli: string;
  /** The folder `aristotle login` stored the loop's key under, as `XDG_CONFIG_HOME`. */
  readonly config: string;
}

/** A question Aristotle waits on, as `show --non-interactive` gives it. */
export interface Question {
  readonly id: string;
  readonly content: string;
  readonly suggestions: ReadonlyArray<string>;
}

/** One property as a run left it. */
export interface Property {
  readonly name: string;
  readonly outcome: "proved" | "refuted" | "in_progress" | "unresolved" | "unknown";
  /** Why it was refuted, or why it stayed unresolved, in Aristotle's words. */
  readonly why: string;
}

/** How a run ended: its status, its summary (with its assumptions), its page and properties. */
export interface Result {
  readonly status: string;
  readonly summary: string;
  readonly url: string | null;
  readonly properties: ReadonlyArray<Property>;
}

export type Started =
  | { readonly state: "started"; readonly project: string; readonly task: string | null }
  | { readonly state: "unknown" }
  | { readonly state: "refused"; readonly why: string };

export type Watched =
  | { readonly state: "asked"; readonly questions: ReadonlyArray<Question> }
  | { readonly state: "ended"; readonly result: Result }
  | { readonly state: "running" };

/** The statuses a task stops at: `PAUSED` waits for its owner, which the loop never is. */
const ENDED = new Set([
  "COMPLETE",
  "COMPLETE_WITH_ERRORS",
  "OUT_OF_BUDGET",
  "FAILED",
  "CANCELED",
  "PAUSED",
]);

// Long enough for any upload's reply, which the CLI itself waits up to 10 minutes for.
const CALL_MS = 15 * 60_000;
const OUTPUT_MAX = 16 * 1024 * 1024;
const SUMMARY_MAX = 6000;

interface Exit {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const cut = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

/**
 * Runs the CLI with `args`, never through a shell, with only what it needs: its login folder, a
 * PATH, a language. After `ms` it gets SIGTERM, on which a wait prints where it stood: this sends
 * it, as Node's own timeout would throw that output away. SIGKILL follows if it doesn't end.
 */
const exec = (
  config: AristotleConfig,
  args: ReadonlyArray<string>,
  ms: number,
  signal?: AbortSignal,
) =>
  new Promise<Exit>((resolve, reject) => {
    let hard: ReturnType<typeof setTimeout> | undefined;
    const child = NodeChildProcess.execFile(
      config.cli,
      args,
      {
        env: {
          PATH: "/usr/local/bin:/usr/bin:/bin",
          HOME: config.config,
          XDG_CONFIG_HOME: config.config,
          LANG: "C.UTF-8",
          NO_COLOR: "1",
        },
        cwd: config.config,
        maxBuffer: OUTPUT_MAX,
        windowsHide: true,
        ...(signal === undefined ? {} : { signal }),
      },
      (error, stdout, stderr) => {
        clearTimeout(soft);
        clearTimeout(hard);
        if (error !== null && typeof error.code === "string") {
          // It didn't start, or its output outgrew the buffer.
          return reject(
            new Error(`Aristotle's CLI didn't run: ${scrub(error.message).slice(0, 200)}`),
          );
        }
        resolve({
          code: error === null ? 0 : typeof error.code === "number" ? error.code : null,
          stdout: String(stdout),
          stderr: String(stderr),
        });
      },
    );
    // oxlint-disable-next-line effecttsgo/global-timers -- The child's own Promise callback, outside a fiber.
    const soft = setTimeout(() => {
      child.kill("SIGTERM");
      // oxlint-disable-next-line effecttsgo/global-timers -- As above.
      hard = setTimeout(() => child.kill("SIGKILL"), 30_000);
    }, ms);
  });

const json = (exit: Exit): Record<string, unknown> | undefined => {
  try {
    const value: unknown = JSON.parse(exit.stdout);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

const field = (from: unknown, key: string): unknown =>
  typeof from === "object" && from !== null ? (from as Record<string, unknown>)[key] : undefined;
const text = (value: unknown) => (typeof value === "string" ? value : "");

/** What went wrong, in the CLI's last words on stderr, with anything shaped like a secret gone. */
const failure = (what: string, exit: Exit) => {
  const last = exit.stderr.trim().split("\n").at(-1) ?? "";
  return new Error(
    `Aristotle's CLI ${what} exited ${exit.code ?? "on a signal"}${last === "" ? "" : `: ${cut(scrub(last), 300)}`}`,
  );
};

const attempt = <A>(use: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: use,
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });

const projectOf = (reply: Record<string, unknown>) =>
  text(field(reply, "project_id")) || text(field(field(reply, "project"), "project_id"));
const taskOf = (reply: Record<string, unknown>) =>
  text(field(field(reply, "task"), "agent_task_id")) || null;

const OUTCOMES = new Set(["proved", "refuted", "in_progress", "unresolved"]);

const resultOf = (reply: Record<string, unknown>): Result => {
  const listed = field(reply, "properties");
  return {
    status: text(field(field(reply, "task"), "status")) || "UNKNOWN",
    summary: cut(scrub(text(field(field(reply, "task"), "output_summary"))), SUMMARY_MAX),
    url: text(field(reply, "web_url")) || null,
    properties: (Array.isArray(listed) ? listed : []).map((each): Property => {
      const outcome = text(field(each, "outcome"));
      return {
        name: cut(scrub(text(field(each, "name"))), 200),
        outcome: OUTCOMES.has(outcome) ? (outcome as Property["outcome"]) : "unknown",
        why: cut(
          scrub(
            text(field(each, "evidence_message")) ||
              text(field(each, "failure_message")) ||
              text(field(each, "failure_reason_name")),
          ),
          1000,
        ),
      };
    }),
  };
};

/** The prompt goes in a file beside the upload, not in an argument, for any length. */
const withPrompt = async <A>(folder: string, prompt: string, use: (file: string) => Promise<A>) => {
  const file = NodePath.join(NodePath.dirname(folder), "prompt.md");
  await NodeFSP.writeFile(file, prompt, { mode: 0o600 });
  return use(file);
};

/** The paths the CLI would upload from `folder`, sending nothing. */
export const wouldUpload = (config: AristotleConfig, folder: string) =>
  attempt(async (signal) => {
    const exit = await exec(
      config,
      ["submit", "--dry-run", "--json", "--project-dir", folder, "Dry run"],
      CALL_MS,
      signal,
    );
    const listed = field(json(exit), "paths");
    if (exit.code !== 0 || !Array.isArray(listed)) throw failure("dry run", exit);
    return listed.filter((path): path is string => typeof path === "string");
  });

/**
 * A new project of `folder`, named `name`, without waiting. `unknown` when the CLI can't say
 * whether it went through, which a lookup by `name` settles; `refused` when it surely didn't.
 */
export const submit = (
  config: AristotleConfig,
  sent: { readonly folder: string; readonly prompt: string; readonly name: string },
) =>
  attempt((signal) =>
    withPrompt(sent.folder, sent.prompt, async (file): Promise<Started> => {
      const exit = await exec(
        config,
        [
          "submit",
          "--prompt-file",
          file,
          "--project-dir",
          sent.folder,
          "--name",
          sent.name,
          "--json",
        ],
        CALL_MS,
        signal,
      );
      return startedOf(exit, "submit");
    }),
  );

/** Another task of `project` with the files of `folder`, as the owner's yes asked for. */
export const continueProject = (
  config: AristotleConfig,
  project: string,
  sent: { readonly folder: string; readonly prompt: string },
) =>
  attempt((signal) =>
    withPrompt(sent.folder, sent.prompt, async (file): Promise<Started> => {
      const exit = await exec(
        config,
        [
          "continue",
          project,
          "--prompt-file",
          file,
          "--project-dir",
          sent.folder,
          "--send-folder",
          "--json",
        ],
        CALL_MS,
        signal,
      );
      const started = startedOf(exit, "continue");
      return started.state === "started" ? { ...started, project } : started;
    }),
  );

const startedOf = (exit: Exit, what: string): Started => {
  const reply = json(exit);
  if (reply !== undefined && text(field(reply, "outcome")) === "not_processed") {
    return { state: "refused", why: cut(scrub(text(field(reply, "error"))), 300) || what };
  }
  const project = reply === undefined ? "" : projectOf(reply);
  if (reply !== undefined && project !== "" && (exit.code === 0 || taskOf(reply) !== null)) {
    return { state: "started", project, task: taskOf(reply) };
  }
  // Exit 7, or any answer that doesn't say: the request may have gone through.
  if (exit.code === 2 || exit.code === 5)
    return { state: "refused", why: failure(what, exit).message };
  return { state: "unknown" };
};

/** The project named `name`, and its latest task, if Aristotle has one by that name. */
export const findByName = (config: AristotleConfig, name: string) =>
  attempt(async (signal): Promise<Started> => {
    const exit = await exec(config, ["show", "--json", "--", name], CALL_MS, signal);
    if (exit.code === 4) return { state: "unknown" };
    const reply = json(exit);
    const project = reply === undefined ? "" : projectOf(reply);
    if (exit.code !== 0 || reply === undefined || project === "") throw failure("show", exit);
    return { state: "started", project, task: taskOf(reply) };
  });

/** The project's newest task, or null before its first. */
export const latestTask = (config: AristotleConfig, project: string) =>
  attempt(async (signal) => {
    const exit = await exec(config, ["tasks", project, "--json"], CALL_MS, signal);
    const tasks = field(json(exit), "tasks");
    if (exit.code !== 0 || !Array.isArray(tasks)) throw failure("tasks", exit);
    return text(field(tasks[0], "agent_task_id")) || null;
  });

/**
 * Follows the task for at most `ms`: it returns at once when Aristotle waits on questions or the
 * task ends, and otherwise says it's still running. It only reads, so running it again is safe.
 */
export const watch = (config: AristotleConfig, project: string, task: string | null, ms: number) =>
  attempt(async (signal): Promise<Watched> => {
    const exit = await exec(
      config,
      ["show", project, ...(task === null ? [] : ["--task", task]), "--non-interactive", "--json"],
      ms,
      signal,
    );
    const reply = json(exit);
    if (reply === undefined) throw failure("show", exit);
    const status = text(field(field(reply, "task"), "status"));
    const asked = field(reply, "questions");
    if (exit.code === 10 && Array.isArray(asked) && status !== "PAUSED") {
      return {
        state: "asked",
        questions: asked
          .filter((question) => {
            const state = text(field(question, "state"));
            return state === "" || state === "PENDING";
          })
          .map((question) => ({
            id: text(field(question, "question_id")),
            content: cut(scrub(text(field(question, "content"))), 4000),
            suggestions: (Array.isArray(field(question, "suggestions"))
              ? (field(question, "suggestions") as ReadonlyArray<unknown>)
              : []
            )
              .filter((each): each is string => typeof each === "string")
              .slice(0, 3)
              .map((each) => cut(scrub(each), 500)),
          }))
          .filter((question) => question.id !== ""),
      };
    }
    if (ENDED.has(status)) return { state: "ended", result: resultOf(reply) };
    // Cut short by its time (130), or broken off with the task still going (3).
    if (exit.code === 130 || exit.code === 3) return { state: "running" };
    throw failure("show", exit);
  });

/** Sends one answer. `closed` when the question takes no answer any more. */
export const answer = (config: AristotleConfig, project: string, question: string, reply: string) =>
  attempt(async (signal) => {
    const exit = await exec(
      config,
      ["questions", project, "--answer", `${question}=${reply}`, "--json"],
      CALL_MS,
      signal,
    );
    if (exit.code === 0) return "answered" as const;
    if (exit.code === 4) return "closed" as const;
    throw failure("questions --answer", exit);
  });
