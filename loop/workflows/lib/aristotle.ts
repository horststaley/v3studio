// Aristotle, the proof checker, through its own CLI, whose JSON and exit codes are documented;
// it documents no HTTP API. The CLI reads the loop's key from its login folder itself and runs
// with an environment built from nothing, so the key never reaches an argument, a step's result or
// an error. Used only inside steps.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { scrub, sendable, startOf } from "./proof.ts";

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
  /** Its declaration's id, which stays the same across a project's runs. */
  readonly id: string;
  /** What a re-check would change: its status, failure reason, evidence and message. */
  readonly mark: string;
  readonly name: string;
  readonly outcome: "proved" | "refuted" | "in_progress" | "unresolved" | "unknown";
  /** Why it was refuted, or why it stayed unresolved, in Aristotle's words. */
  readonly why: string;
}

/** One property as it stands while a run goes on. */
export interface Standing {
  readonly id: string;
  readonly mark: string;
  readonly outcome: Property["outcome"];
  /** When it last changed, as an ISO time; null when the CLI doesn't say. */
  readonly updated: string | null;
}

/** A project as it stood before a proof that continues it, which tells that proof's work apart. */
export interface Before {
  readonly properties: ReadonlyArray<{ readonly id: string; readonly mark: string }>;
  /** The ids of the questions it had open; null when Aristotle didn't list them. */
  readonly questions: ReadonlyArray<string> | null;
  /** When its task last changed, where this proof has the same one: until then it shows the last run. */
  readonly updated?: string | null | undefined;
  /** The ids of those of its properties that count as this proof's all the same. */
  readonly carried?: ReadonlyArray<string> | undefined;
}

/** How a run ended: its status, its summary (with its assumptions), its page and properties. */
export interface Result {
  readonly status: string;
  /** The task's `last_updated_at`, which tells a conversation project's runs apart. */
  readonly updated: string | null;
  readonly summary: string;
  readonly url: string | null;
  readonly properties: ReadonlyArray<Property>;
  /** What it asked and got no answer to; absent only when that can't be told. */
  readonly left?: ReadonlyArray<string> | undefined;
}

/**
 * Whether the files went with the prompt: `sent` when Aristotle says it took them all, `unsure`
 * when it doesn't say, and `older` when it took the prompt without them, saying `why`.
 */
export type Files =
  | { readonly kind: "sent" }
  | { readonly kind: "unsure" }
  | { readonly kind: "older"; readonly why: string };

export type Started =
  | {
      readonly state: "started";
      readonly project: string;
      readonly task: string | null;
      readonly files: Files;
      /** The project's page on Aristotle; null when the CLI doesn't give it. */
      readonly url: string | null;
    }
  /** `said` is what the CLI said of the send. */
  | { readonly state: "unknown"; readonly said?: string }
  /** Aristotle answered, and has no such project. `short` when the account is out of credits now. */
  | { readonly state: "absent"; readonly said?: string; readonly short?: Short }
  /** `short` when it was for want of credits. */
  | { readonly state: "refused"; readonly why: string; readonly short?: Short };

/** Whose credits ran out: the organization's, or the login's own monthly budget within it. */
export type Short = "organization" | "member";

/**
 * Why Aristotle paused a run: its organization's `credits` are used up, its owner reached their
 * monthly `budget` of them, or it stopped at a `check-in`; null when the CLI doesn't say.
 */
export type Pause = "credits" | "budget" | "check-in" | null;

export type Watched =
  | { readonly state: "asked"; readonly questions: ReadonlyArray<Question> }
  | { readonly state: "ended"; readonly result: Result }
  /**
   * `result` is what it had by then, `unread` where Aristotle gave no properties. It goes on once its
   * owner says so on Aristotle's page.
   */
  | {
      readonly state: "paused";
      readonly result: Result;
      readonly why: Pause;
      readonly unread?: true;
    }
  /** `url`, the project's page, where the CLI printed it. `failed`: an error that passes, and no news. */
  | { readonly state: "running"; readonly url?: string; readonly failed?: true };

/** Whether a task works, is paused or has ended; `unknown` when the CLI doesn't tell. */
export type Stands = "working" | "ended" | "paused" | "unknown";

/** The statuses a task stops at: `PAUSED` waits for its owner, which the loop never is. */
export const ENDED = new Set([
  "COMPLETE",
  "COMPLETE_WITH_ERRORS",
  "OUT_OF_BUDGET",
  "FAILED",
  "CANCELED",
  "PAUSED",
]);

/** The statuses of a task under way. The CLI reads one it doesn't know as `UNKNOWN`. */
const WORKING = new Set(["QUEUED", "IN_PROGRESS"]);

// Long enough for any upload's reply, which the CLI itself waits up to 10 minutes for.
const CALL_MS = 15 * 60_000;
// A look at how far a run is: the run goes on without one that takes longer.
const LOOK_MS = 60_000;
// A look at whether a project has a proof's files, which come one request each.
const HOLDS_MS = 5 * 60_000;
const OUTPUT_MAX = 16 * 1024 * 1024;
const SUMMARY_MAX = 6000;
const TASK_PAGES = 20;
// The most `show --limit` takes; a run with more leaves its earlier changes reading as before.
const EVENTS = 100;
// MESSAGE, numbered as below: a prompt, among a conversation project's events. An answer isn't one.
const PROMPT_EVENT = 1;
// PROPERTY_ADDED and PROPERTY_STATUS_CHANGED, as `aristotlelib.EventType` numbers them: a property
// only modified (20), which reads the same, may not be re-checked.
const PROPERTY_EVENTS = new Set([19, 21]);

interface Exit {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** A refusal that isn't Aristotle's, as the CLI words a proxy's or an unknown source's. */
const PROXY = /request (blocked by a proxy|refused) \(/;
/** Exits after which a read is worth trying again: an error, a proxy, a rate limit, a signal. */
const LOOK_AGAIN: ReadonlyArray<number | null> = [3, 4, 6, 130, null];
/** Aristotle's own exit 4: the login can't see the project or the run, if there is one. */
const unseen = (exit: Exit) => exit.code === 4 && !PROXY.test(exit.stderr);

// What the CLI says after any refusal for want of credits: an organization's, then a member's.
const NO_CREDITS = /\bcan buy credits (?:at|for)\b/;
const NO_BUDGET = /\bYou reached your monthly credit budget\b/;
/** That Aristotle answered, and has no project by the name or id looked for. */
const NO_PROJECT = /^(?:ERROR - )?No project (?:is named|has the id prefix or name) '/m;
/** The CLI's warning as it repeats a request that may start something: not a read, nor an upload. */
const SENT_AGAIN = /^Retrying in (?!\S+ s after \S+ on (?:GET |POST \/uploads\b))/m;
/** What the CLI says once a send went in, before it reads how that stands, which can still fail. */
const WENT_IN = /^(?:Project created: |Prompt submitted to project )/m;

const cut = (text: string, max: number) =>
  text.length <= max ? text : `${startOf(text, max - 1)}…`;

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

/** The most of an answer sent: 4 bytes a character at most keeps it well within one argument. */
const ANSWER_MAX = 20_000;

/** What the CLI says went wrong: its `Error:` line, which a hint may follow, else its last one. */
const said = (exit: Exit) => {
  const lines = exit.stderr.trim().split("\n");
  return cut(scrub(lines.findLast((line) => line.startsWith("Error:")) ?? lines.at(-1) ?? ""), 300);
};

/** The first line the CLI gave as an error, or wrote at all, as a send that failed keeps it. */
const firstSaid = (exit: Exit, reply: Record<string, unknown> | undefined) => {
  const lines = exit.stderr.split("\n").filter((line) => line.trim() !== "");
  const line =
    text(field(reply, "error")).trim().split("\n")[0] ||
    (lines.find((each) => /^(?:Error:|ERROR - |aristotle [a-z]+: error: )/.test(each)) ??
      lines[0] ??
      "");
  return cut(scrub(line.replace(/^ERROR - /, "")), 300);
};

/** Whose credits `words` of the CLI say ran out, if they do. */
export const shortIn = (words: string): Short | undefined =>
  NO_BUDGET.test(words) ? "member" : NO_CREDITS.test(words) ? "organization" : undefined;

const failure = (what: string, exit: Exit, words = said(exit)) =>
  new Error(
    `Aristotle's CLI ${what} exited ${exit.code ?? "on a signal"}${words === "" ? "" : `: ${words}`}`,
  );

const attempt = <A>(use: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: use,
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });

const projectOf = (reply: Record<string, unknown>) =>
  text(field(reply, "project_id")) || text(field(field(reply, "project"), "project_id"));
const taskOf = (reply: Record<string, unknown>) =>
  text(field(field(reply, "task"), "agent_task_id")) || null;

/** The project's page as a reply gives it, or null for anything but a web address. */
const pageOf = (reply: Record<string, unknown>) => {
  const url = cut(scrub(text(field(reply, "web_url"))), 500);
  return /^https?:$/.test(URL.parse(url)?.protocol ?? "") ? url : null;
};

const OUTCOMES = new Set(["proved", "refuted", "in_progress", "unresolved"]);
/** What `properties` gives as a number, as `aristotlelib.DeclarationStatus` numbers them. */
const STATUSES: Readonly<Record<number, Property["outcome"]>> = {
  1: "in_progress",
  2: "refuted",
  3: "proved",
  6: "unresolved",
};
/** A property Aristotle withdrew, which `show` leaves out. */
const REMOVED = 4;
/** What `properties` calls a definition, which it may list beside them. */
const DEFINITION = 2;

/** A property's id, and what a re-check of it would change, as `show` and `properties` give it. */
const marked = (declaration: unknown) => ({
  id: String(field(declaration, "declaration_id") ?? ""),
  mark: [
    field(declaration, "status"),
    field(declaration, "failure_reason"),
    field(declaration, "evidence"),
    // Only what `show` gives as well: `failure_message` is a declaration's alone.
    NodeCrypto.createHash("sha256")
      .update(text(field(declaration, "evidence_message")))
      .digest("hex")
      .slice(0, 16),
  ]
    .map((part) => String(part ?? ""))
    .join("|"),
});

const resultOf = (
  reply: Record<string, unknown>,
  listed: ReadonlyArray<unknown>,
  /** Null when it can't be told. */
  left: ReadonlyArray<string> | null,
): Result => {
  return {
    ...(left === null ? {} : { left }),
    status: text(field(field(reply, "task"), "status")) || "UNKNOWN",
    updated: text(field(field(reply, "task"), "last_updated_at")) || null,
    summary: cut(scrub(text(field(field(reply, "task"), "output_summary"))), SUMMARY_MAX),
    url: pageOf(reply),
    properties: listed.map((each): Property => {
      const outcome = text(field(each, "outcome"));
      return {
        ...marked(each),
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

/** Why `task` is paused. The CLI gives the scope of a pause for credits, and the rest in words. */
const pauseOf = (task: unknown): Pause => {
  const scope = text(field(task, "out_of_credits_scope"));
  const summary = text(field(task, "output_summary"));
  if (scope === "member" || /monthly credit budget/i.test(summary)) return "budget";
  if (scope !== "" || /out of credits/i.test(summary)) return "credits";
  return /credit check-in/i.test(summary) ? "check-in" : null;
};

const pausedAs = (reply: Record<string, unknown>, result: Result) => ({
  state: "paused" as const,
  result,
  why: pauseOf(field(reply, "task")),
});

/** What a watch makes of a task that stopped, with the `result` it has. */
const stoppedAs = (reply: Record<string, unknown>, result: Result): Watched =>
  result.status === "PAUSED" ? pausedAs(reply, result) : { state: "ended", result };

/** The prompt goes in a file beside the upload, not in an argument, for any length. */
const withPrompt = async <A>(folder: string, prompt: string, use: (file: string) => Promise<A>) => {
  const file = NodePath.join(NodePath.dirname(folder), "prompt.md");
  await NodeFSP.writeFile(file, prompt, { mode: 0o600 });
  return use(file);
};

/**
 * The paths the CLI would upload from `folder`, sending nothing, or why it would send nothing
 * (exit 2, as when no file it takes for code would go up).
 */
export const wouldUpload = (config: AristotleConfig, folder: string) =>
  attempt(async (signal): Promise<ReadonlyArray<string> | { readonly refused: string }> => {
    const exit = await exec(
      config,
      ["submit", "--dry-run", "--json", "--project-dir", folder, "Dry run"],
      CALL_MS,
      signal,
    );
    if (exit.code === 2) return { refused: said(exit) || "it would send nothing" };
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

/**
 * Sends `project` the prompt with the files of `folder`, which replace or join its own: it never
 * deletes one. The files count as sent only when Aristotle says it applied all `count` of them.
 */
export const continueProject = (
  config: AristotleConfig,
  project: string,
  sent: { readonly folder: string; readonly prompt: string; readonly count: number },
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
      const reply = json(exit);
      const task = reply === undefined ? null : taskOf(reply);
      const applied = field(reply, "files_applied");
      if (exit.code === 3 && task !== null) {
        // An older server starts the task without the folder.
        return {
          state: "started",
          project,
          task,
          files: { kind: "older", why: "Aristotle took the prompt without the files" },
          url: reply === undefined ? null : pageOf(reply),
        };
      }
      if (exit.code === 0 && task !== null) {
        const files: Files =
          typeof applied !== "number"
            ? // A conversation project doesn't say.
              { kind: "unsure" }
            : applied === sent.count
              ? { kind: "sent" }
              : { kind: "older", why: `Aristotle applied ${applied} of the ${sent.count} files` };
        return {
          state: "started",
          project,
          task,
          files,
          url: reply === undefined ? null : pageOf(reply),
        };
      }
      return notStarted(exit, reply, "continue");
    }),
  );

const startedOf = (exit: Exit, what: string): Started => {
  const reply = json(exit);
  const project = reply === undefined ? "" : projectOf(reply);
  if (reply !== undefined && project !== "" && exit.code === 0) {
    return {
      state: "started",
      project,
      task: taskOf(reply),
      files: { kind: "sent" },
      url: pageOf(reply),
    };
  }
  return notStarted(exit, reply, what);
};

/** A reply that didn't start a task: `refused` when it surely went nowhere, else `unknown`. */
const notStarted = (
  exit: Exit,
  reply: Record<string, unknown> | undefined,
  what: string,
): Started => {
  // Of a send the CLI repeated, the first try may have gone in, whatever came of the last. Once it
  // says that one went in, the exit is of a read after it.
  const open = SENT_AGAIN.test(exit.stderr) || WENT_IN.test(exit.stderr);
  const words = firstSaid(exit, reply);
  if (!open && text(field(reply, "outcome")) === "not_processed") {
    const error = text(field(reply, "error"));
    const short = shortIn(error);
    return {
      state: "refused",
      why: cut(scrub(error), 300) || what,
      ...(short === undefined ? {} : { short }),
    };
  }
  // A refusal for credits starts nothing, but exits as a rate limit does (6), and on an account of
  // conversation projects says so on stderr alone.
  const short = exit.code === 6 ? shortIn(exit.stderr) : undefined;
  // A usage error (2), a project the key can't see or an action Aristotle refused (4), or a
  // credential problem (5) sends nothing. Exit 7, or any answer that doesn't say, may have.
  if (!open && (short !== undefined || [2, 4, 5].includes(exit.code ?? 0))) {
    return {
      state: "refused",
      why: failure(what, exit, words).message,
      ...(short === undefined ? {} : { short }),
    };
  }
  return { state: "unknown", ...(words === "" ? {} : { said: words }) };
};

/** How far this machine's clock and Aristotle's may be apart. */
const CLOCKS_MS = 5 * 60_000;

/**
 * Whether a send at `since` may have made a project the lookup of `name` doesn't show: one that was
 * archived since, or one without the loop's name, as an account of conversation projects names a
 * project only after it made it, which a send cut off between never does. True too when the CLI
 * doesn't list them.
 */
const mayBeMade = async (
  config: AristotleConfig,
  name: string,
  since: string,
  signal: AbortSignal,
) => {
  const from = Date.parse(since) - CLOCKS_MS;
  const among = async (archived: boolean) => {
    let page: string | null = null;
    for (let read = 0; read < LIST_PAGES; read++) {
      const listed = await listPage(config, page, signal, archived);
      if (listed === null) return true;
      for (const each of listed.projects) {
        const made = Date.parse(text(field(each, "created_at")));
        // Newest first, so none after it is newer.
        if (made < from) return false;
        if (field(each, "read_only") === true) continue;
        const called = text(field(each, "name"));
        if (called === name || !called.startsWith(LOOP_NAMED)) return true;
      }
      page = listed.next;
      if (page === null) return false;
    }
    return true;
  };
  return (await among(false)) || (await among(true));
};

/** What the name of every project the loop makes starts with. */
export const LOOP_NAMED = "loop ";

/**
 * The project named `name`, and its latest task, if Aristotle has one by that name. `absent` only
 * when Aristotle says it has none, nor one the send at `since` may have made all the same;
 * `unknown` when it couldn't be asked, or when the time of the send isn't known.
 */
export const findByName = (config: AristotleConfig, name: string, since?: string) =>
  attempt(async (signal): Promise<Started> => {
    const exit = await exec(config, ["show", "--json", "--", name], CALL_MS, signal);
    if (exit.code === 4 && NO_PROJECT.test(exit.stderr)) {
      if (since === undefined || (await mayBeMade(config, name, since, signal))) {
        return { state: "unknown" };
      }
      return (await creditsNow(config, signal)) === "none"
        ? { state: "absent", short: "organization" }
        : { state: "absent" };
    }
    // A server error, a rate limit, a proxy's refusal or a cut-off wait: look again later.
    if (LOOK_AGAIN.includes(exit.code)) return { state: "unknown" };
    const reply = json(exit);
    const project = reply === undefined ? "" : projectOf(reply);
    if (exit.code !== 0 || reply === undefined || project === "") throw failure("show", exit);
    // Found, but nothing in the lookup says the files went up with it.
    return {
      state: "started",
      project,
      task: taskOf(reply),
      files: { kind: "unsure" },
      url: pageOf(reply),
    };
  });

/**
 * How the credits of the login's organization stand: `none` at a balance of 0, or where the CLI may
 * only say that it is out of them, and `unbilled` where it pays none; null when it doesn't tell.
 */
const creditsNow = async (
  config: AristotleConfig,
  signal: AbortSignal,
): Promise<"some" | "none" | "unbilled" | null> => {
  const reply = json(await exec(config, ["balance", "--json"], LOOK_MS, signal));
  const left = field(field(reply, "balance"), "credits");
  if (typeof left === "number") return left > 0 ? "some" : "none";
  const status = text(field(reply, "credit_status"));
  if (status === "out_of_credits") return "none";
  if (status === "disabled") return "unbilled";
  return status === "available" || status === "low" ? "some" : null;
};

/** Whether there are credits left; null also when the CLI didn't run. It starts and bills nothing. */
export const creditsLeft = (config: AristotleConfig) =>
  attempt(async (signal) => {
    const now = await creditsNow(config, signal);
    return now === "unbilled" ? null : now;
  }).pipe(Effect.orElseSucceed(() => null));

/** The same for the dispatcher, for whom one that pays no credits has them. */
export const credits = (config: AristotleConfig) =>
  attempt(async (signal) => {
    const now = await creditsNow(config, signal);
    return now === null ? "unknown" : now === "none" ? "no" : "yes";
  }).pipe(Effect.orElseSucceed(() => "unknown" as const));

/**
 * The ids of the tasks `aristotle tasks` lists for `project`, which lists a prompt once Aristotle
 * has taken it; null when it doesn't list them, as while Aristotle moves a project.
 */
export const taskIds = (config: AristotleConfig, project: string) =>
  attempt(async (signal) => {
    const ids: Array<string> = [];
    let page: string | null = null;
    for (let read = 0; read < TASK_PAGES; read++) {
      const exit = await exec(
        config,
        ["tasks", project, "--json", ...(page === null ? [] : ["--pagination-key", page])],
        CALL_MS,
        signal,
      );
      const reply = json(exit);
      const tasks = field(reply, "tasks");
      if (exit.code !== 0 || !Array.isArray(tasks)) return null;
      ids.push(
        ...tasks.map((task) => text(field(task, "agent_task_id"))).filter((id) => id !== ""),
      );
      page = text(field(reply, "pagination_key")) || null;
      if (page === null) return ids;
    }
    // More pages than it reads: it can't tell every task apart.
    return null;
  });

/** What `aristotle properties` lists, every page of it, or null. It only reads. */
const declarationsOf = async (
  config: AristotleConfig,
  project: string,
  ms: number,
  signal: AbortSignal,
): Promise<ReadonlyArray<unknown> | null> => {
  const exit = await exec(config, ["properties", project, "--json"], ms, signal);
  const listed = field(json(exit), "declarations");
  return exit.code !== 0 || !Array.isArray(listed) ? null : listed;
};

/**
 * The project's properties as they stand, each with what a re-check would change; null when the
 * CLI doesn't list them.
 */
export const propertiesOf = (config: AristotleConfig, project: string) =>
  attempt(
    async (signal) => (await declarationsOf(config, project, CALL_MS, signal))?.map(marked) ?? null,
  );

/** How the project's properties stand while a run goes on; null when Aristotle doesn't answer. */
export const standing = (config: AristotleConfig, project: string) =>
  attempt(async (signal): Promise<ReadonlyArray<Standing> | null> => {
    const listed = await declarationsOf(config, project, LOOK_MS, signal);
    return (
      listed
        ?.filter((each) => field(each, "status") !== REMOVED)
        .map((each) => {
          const updated = Date.parse(text(field(each, "last_updated")));
          return {
            ...marked(each),
            outcome: STATUSES[Number(field(each, "status"))] ?? "unknown",
            updated: Number.isFinite(updated) ? new Date(updated).toISOString() : null,
          };
        }) ?? null
    );
  }).pipe(Effect.orElseSucceed(() => null));

/** The ids of the properties `events` added or moved. */
const movedIn = (events: ReadonlyArray<unknown>) =>
  events
    .filter((event) => PROPERTY_EVENTS.has(Number(field(event, "event_type"))))
    .map((event) => String(field(event, "declaration_id") ?? ""))
    .filter((id) => id !== "");

/**
 * The properties `task` added or moved, by the events it recorded;
 * null when the CLI doesn't give them. It reads the task's latest `EVENTS` events.
 */
export const changedBy = (config: AristotleConfig, project: string, task: string) =>
  attempt(async (signal) => {
    const exit = await exec(
      config,
      ["show", project, "--task", task, "--json", "--limit", String(EVENTS)],
      CALL_MS,
      signal,
    );
    const events = field(json(exit), "events");
    if (exit.code !== 0 || !Array.isArray(events)) return null;
    return movedIn(events.filter((event) => text(field(event, "agent_task_id")) === task));
  });

/**
 * What a look at a project's files found: each as sent (`held`), one missing or another version
 * of it (`other`), or, as when refused, rate limited or cut off, no answer either way (`unread`).
 */
export type Held =
  | { readonly state: "held" }
  | { readonly state: "other" | "unread"; readonly why: string };

/** Why files couldn't be read back; what the CLI said of it follows, in brackets, for the owner. */
export const UNREAD = "Aristotle's CLI couldn't read them back";

/** Whether `project` holds each of `files` as it is here, read back with `download --artifact`. */
export const holds = (
  config: AristotleConfig,
  project: string,
  files: ReadonlyArray<{ readonly path: string; readonly content: string }>,
) =>
  attempt(async (signal): Promise<Held> => {
    const into = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loop-held-"));
    try {
      const exit = await exec(
        config,
        [
          "download",
          project,
          // Joined, so a path that starts with "-" can't read as an option.
          ...files.map((file) => `--artifact=${file.path}`),
          "--destination",
          into,
          "--json",
        ],
        HOLDS_MS,
        signal,
      );
      const missing = field(json(exit), "missing");
      if (exit.code === 4 && Array.isArray(missing)) {
        const named = missing.filter((path): path is string => typeof path === "string");
        return {
          state: "other",
          why: `Aristotle's project has no ${cut(scrub(named.join(", ")), 300) || "such file"}`,
        };
      }
      if (exit.code !== 0) {
        return {
          state: "unread",
          why: `${UNREAD} (${said(exit) || `exit ${exit.code ?? "by a signal"}`})`,
        };
      }
      for (const file of files) {
        const held = await NodeFSP.readFile(NodePath.join(into, file.path), "utf8").catch(
          () => undefined,
        );
        if (held !== file.content) {
          return { state: "other", why: `Aristotle's project holds another ${file.path}` };
        }
      }
      return { state: "held" };
    } finally {
      await NodeFSP.rm(into, { recursive: true, force: true });
    }
  });

/** A project of the login's own, as the settings offer it. */
export interface Listed {
  readonly id: string;
  readonly name: string;
  /** When it last changed, as an ISO time. */
  readonly updated: string | null;
}

// 100 a page, the most `list --limit` takes: past this many pages, `cut` says more are left out.
const LIST_PAGES = 20;

/**
 * One page of the login's projects as the CLI lists them, newest first, and the next page's key;
 * null when it doesn't. Depending on its version, it prints the list alone, with that key on
 * stderr, or an object with both.
 */
const listPage = async (
  config: AristotleConfig,
  page: string | null,
  signal: AbortSignal,
  archived = false,
) => {
  const exit = await exec(
    config,
    [
      "list",
      "--json",
      "--limit",
      "100",
      ...(archived ? ["--archived"] : []),
      ...(page === null ? [] : ["--pagination-key", page]),
    ],
    LOOK_MS,
    signal,
  );
  let reply: unknown;
  try {
    reply = JSON.parse(exit.stdout);
  } catch {
    return null;
  }
  const listed = Array.isArray(reply) ? reply : field(reply, "projects");
  if (exit.code !== 0 || !Array.isArray(listed)) return null;
  return {
    projects: listed as ReadonlyArray<unknown>,
    next:
      text(field(reply, "pagination_key")) ||
      (/^pagination key[^:\n]*:\s*(\S+)\s*$/im.exec(exit.stderr)?.[1] ?? null),
  };
};

/**
 * The login's own projects, newest first; null when the CLI doesn't list them. One that is only
 * readable takes no proof.
 */
export const listProjects = (config: AristotleConfig) =>
  attempt(
    async (
      signal,
    ): Promise<{ readonly projects: ReadonlyArray<Listed>; readonly cut: boolean } | null> => {
      const projects: Array<Listed> = [];
      let page: string | null = null;
      for (let read = 0; read < LIST_PAGES; read++) {
        const listed = await listPage(config, page, signal);
        if (listed === null) return null;
        for (const each of listed.projects) {
          const id = text(field(each, "project_id"));
          if (id === "" || field(each, "read_only") === true) continue;
          projects.push({
            id,
            name:
              cut(
                scrub(text(field(each, "name")))
                  .replace(/\s+/g, " ")
                  .trim(),
                200,
              ) || id,
            updated: text(field(each, "last_updated")) || null,
          });
        }
        page = listed.next;
        if (page === null) return { projects, cut: false };
      }
      return { projects, cut: true };
    },
  );

/** How a project stands before a proof goes to it, whoever ran something there last. */
export type ProjectNow =
  /** `seen` changes with the project; `task` is its latest, last changed at `updated`. */
  | {
      readonly state: "idle";
      readonly seen: string;
      readonly task: string | null;
      readonly updated: string | null;
      readonly url: string | null;
      readonly hasFiles: boolean;
    }
  /** Something runs in it, or waits there `paused` for its owner. */
  | { readonly state: "busy"; readonly paused: boolean; readonly url: string | null }
  /** The CLI gave no answer that tells. */
  | { readonly state: "unread"; readonly why: string }
  /** The login can't see it, or can't change it. */
  | { readonly state: "gone"; readonly why: string };

// Aristotle goes on 15 minutes after a question nobody answers, and is given a while to show it.
const GOES_ON_MS = 20 * 60_000;

export const projectNow = (config: AristotleConfig, project: string) =>
  attempt(async (signal): Promise<ProjectNow> => {
    const exit = await exec(config, ["show", project, "--json", "--limit", "0"], LOOK_MS, signal);
    const reply = json(exit);
    const about = field(reply, "project");
    if (reply === undefined || typeof about !== "object" || about === null) {
      return unseen(exit)
        ? { state: "gone", why: "Aristotle doesn't show that project to the loop's login" }
        : { state: "unread", why: said(exit) || `Aristotle's CLI exited ${exit.code ?? "early"}` };
    }
    if (field(about, "read_only") === true) {
      return { state: "gone", why: "the loop's login can only read that project" };
    }
    const task = field(reply, "task") ?? null;
    const url = pageOf(reply);
    // The latest run's, which the task shown is; a project without one has neither.
    const statuses = [text(field(task, "status")), text(field(about, "latest_run_status"))].filter(
      (status) => status !== "",
    );
    if (Number(field(about, "status")) === 1 || statuses.some((status) => WORKING.has(status))) {
      return { state: "busy", paused: false, url };
    }
    if (statuses.includes("PAUSED")) return { state: "busy", paused: true, url };
    if (Number(field(about, "status")) !== 2 || !statuses.every((status) => ENDED.has(status))) {
      return {
        state: "unread",
        why: "Aristotle didn't say whether something runs in that project",
      };
    }
    const latest = text(field(task, "agent_task_id")) || null;
    const updated = text(field(task, "last_updated_at")) || null;
    // A conversation project's run that stopped for an answer reads COMPLETE, and goes on by itself
    // without one: until then, a question it still waits on says it may. Once a run ended, its
    // questions read UNANSWERED, and any other project's has ended.
    const stopped =
      latest === text(field(reply, "project_id")) &&
      statuses.some((status) => ["COMPLETE", "COMPLETE_WITH_ERRORS"].includes(status));
    if (stopped && updated !== null && Date.now() - Date.parse(updated) < GOES_ON_MS) {
      const open = await openQuestions(config, project, latest, signal);
      if (open === null) {
        return { state: "unread", why: "Aristotle didn't list the questions open in that project" };
      }
      if (open.some(({ pending }) => pending)) return { state: "busy", paused: false, url };
    }
    return {
      state: "idle",
      seen: `${text(field(about, "last_updated"))} ${updated ?? ""}`,
      task: latest,
      updated,
      url,
      hasFiles: field(about, "has_files") !== false,
    };
  });

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

/** Each regular file under `folder`, by its path there, as git names its content. */
const blobsIn = async (folder: string) => {
  const blobs: Record<string, string> = {};
  for (const entry of await NodeFSP.readdir(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = NodePath.join(entry.parentPath, entry.name);
    const content = await NodeFSP.readFile(path);
    blobs[NodePath.relative(folder, path)] = NodeCrypto.createHash("sha1")
      .update(`blob ${content.length}\0`)
      .update(content)
      .digest("hex");
  }
  return blobs;
};

/**
 * Every file `project` holds, by its path, as git names its content, so a commit's list of files
 * tells which differ; or why it can't be told. `download` saves them all as one archive, whose
 * paths start at the project's root.
 */
export const filesHeld = (config: AristotleConfig, project: string) =>
  attempt(
    async (
      signal,
    ): Promise<
      { readonly files: Readonly<Record<string, string>> } | { readonly unread: string }
    > => {
      const top = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "loop-project-"));
      try {
        const archive = NodePath.join(top, "project.tar.gz");
        const into = NodePath.join(top, "files");
        const exit = await exec(
          config,
          ["download", project, "--destination", archive, "--json"],
          HOLDS_MS,
          signal,
        );
        if (exit.code !== 0) {
          return { unread: said(exit) || `Aristotle's CLI exited ${exit.code ?? "early"}` };
        }
        try {
          await NodeFSP.mkdir(into);
          await execFile(
            "tar",
            ["-xzf", archive, "-C", into, "--no-same-owner", "--no-same-permissions"],
            { signal, timeout: HOLDS_MS, env: { PATH: "/usr/local/bin:/usr/bin:/bin" } },
          );
          return { files: await blobsIn(into) };
        } catch {
          return { unread: "the archive of the project's files couldn't be opened" };
        }
      } finally {
        await NodeFSP.rm(top, { recursive: true, force: true });
      }
    },
  );

/** One property as a run left it, whole: what it states, and why it came out so. */
export interface Stated {
  readonly id: string;
  readonly states: string;
  readonly why: string;
  /** Where in the code it is, as `src/a.c:12`, if Aristotle says. */
  readonly at: string | null;
}

/**
 * What a run says in full, which a result cuts short: its summary, and each of the project's
 * properties; null when the CLI doesn't give both.
 */
export const inFull = (config: AristotleConfig, project: string, task: string | null) =>
  attempt(
    async (
      signal,
    ): Promise<{
      readonly summary: string;
      readonly properties: ReadonlyArray<Stated>;
    } | null> => {
      const listed = await declarationsOf(config, project, CALL_MS, signal);
      const reply = await look(config, project, task, signal);
      const summary = field(field(reply, "task"), "output_summary");
      if (listed === null || reply === undefined) return null;
      return {
        summary: scrub(text(summary)),
        properties: listed.map((each) => {
          const file = text(field(each, "source_file"));
          const line = field(each, "source_line");
          return {
            id: marked(each).id,
            states: scrub(text(field(each, "description"))),
            why: scrub(
              text(field(each, "evidence_message")) ||
                text(field(each, "failure_message")) ||
                text(field(each, "failure_reason_name")),
            ),
            at: file === "" ? null : scrub(`${file}${typeof line === "number" ? `:${line}` : ""}`),
          };
        }),
      };
    },
  );

/** One property of a run started elsewhere, as it ended. */
export interface Found {
  readonly id: string;
  readonly name: string;
  readonly outcome: Property["outcome"];
  readonly states: string;
  /** Why it came out so: for a refuted one, what shows that it doesn't hold. */
  readonly why: string;
  readonly file: string | null;
  readonly line: number | null;
  /** What that line reads. A conversation project gives this alone. */
  readonly anchor: string;
}

/** What a run that stopped short hadn't refuted when it did: how many properties, and of which files. */
export interface Unchecked {
  readonly count: number;
  readonly files: ReadonlyArray<string>;
}

/** Why a run stopped short of its results, as far as Aristotle says. */
export type Shortfall =
  | "credits"
  | "busy"
  | "billing"
  | "budget"
  | "failed"
  | "cancelled"
  | "paused";

/** A run started elsewhere, looked up by its project's name. */
export type Elsewhere =
  | {
      readonly state: "ended";
      readonly url: string | null;
      readonly properties: ReadonlyArray<Found>;
      readonly summary: string;
      /** Whether Aristotle stopped it for decisions only its owner can make. */
      readonly asks: boolean;
      /**
       * How its run broke off, if it did: then it holds only what was refuted by then, which counts,
       * as the CLI has it, where its proofs don't.
       */
      readonly cut: Shortfall | null;
      readonly paused?: true;
      readonly unchecked?: Unchecked;
    }
  /** It stopped short of results that count, `why` as far as Aristotle says. */
  | {
      readonly state: "short";
      readonly why: Shortfall | null;
      /** Whether its owner can still resume it. */
      readonly paused?: true;
      readonly url: string | null;
      readonly unchecked?: Unchecked;
    }
  /** No project has the name, or more than one has. */
  | { readonly state: "none" }
  | { readonly state: "several" }
  /**
   * Someone wrote in it or ran it again since, which the CLI shows alike, as a later run. But a message to
   * a run still at work joins that one, unless the project is a conversation.
   */
  | { readonly state: "continued" }
  /** No answer, or, with `going`, none yet, as its run is still at work. */
  | {
      readonly state: "unread";
      readonly why: string;
      readonly going: boolean;
      /** With `going`: when its run began, in epoch milliseconds, as far as Aristotle says. */
      readonly since?: number | undefined;
    };

/** What Aristotle ends the summary of a run with that it stopped for its owner's decisions. */
const STOPPED_TO_ASK = /(?:^|\n)## Aristotle stopped before finishing\n/;
/** Why a run stopped short, by the status it ended at. */
const SHORT = {
  OUT_OF_BUDGET: "budget",
  FAILED: "failed",
  CANCELED: "cancelled",
} as const;
/** The same of one it paused, by why: each until its owner does something about it. */
const SHORT_PAUSED = { credits: "credits", budget: "budget", "check-in": "paused" } as const;
/** Why billing stopped a run, which then ends as out of budget. */
const BILLED = {
  OUT_OF_CREDITS: "credits",
  TRIAL_CREDIT_CONCURRENCY_LIMIT: "busy",
  BILLING_UNAVAILABLE: "billing",
} as const;

/** What the run in the project named `name` came to, which something else started. It only reads. */
export const endedNamed = (config: AristotleConfig, name: string) =>
  attempt(async (signal): Promise<Elsewhere> => {
    const show = () => exec(config, ["show", "--json", "--", name], LOOK_MS, signal);
    const exit = await show();
    if (exit.code === 2) return { state: "several" };
    if (exit.code === 4 && NO_PROJECT.test(exit.stderr)) return { state: "none" };
    const reply = json(exit);
    const unread = (why: string) => ({ state: "unread" as const, why, going: false });
    const project = reply === undefined ? "" : projectOf(reply);
    if (exit.code !== 0 || reply === undefined || project === "") {
      return unread(said(exit) || `Aristotle's CLI exited ${exit.code ?? "early"}`);
    }
    // Where none has the name, the CLI takes one that has it in another case.
    if (text(field(field(reply, "project"), "name")) !== name) return { state: "none" };
    if (madeAfter(reply) > FIRST_MS) return { state: "continued" };
    const task = field(reply, "task");
    const status = text(field(task, "status"));
    const url = pageOf(reply);
    if (!ENDED.has(status)) {
      // One that waits for its turn has used nothing of its time yet.
      return status === "QUEUED"
        ? { ...unread("it still waits for its turn on Aristotle"), going: true, since: Date.now() }
        : { ...unread("Aristotle still shows it at work"), going: true, since: beganAt(task) };
    }
    const paused = status === "PAUSED" ? { paused: true as const } : {};
    const billed = text(field(task, "budget_failure_reason_name"));
    const cutBy =
      status === "PAUSED"
        ? SHORT_PAUSED[pauseOf(task) ?? "check-in"]
        : text(field(task, "out_of_credits_scope")) !== ""
          ? "credits"
          : billed in BILLED
            ? BILLED[billed as keyof typeof BILLED]
            : status in SHORT
              ? SHORT[status as keyof typeof SHORT]
              : null;
    const whole = ["COMPLETE", "COMPLETE_WITH_ERRORS"].includes(status);
    if (!whole && cutBy === null) return { state: "short", why: null, url };
    const listed = await declarationsOf(config, project, CALL_MS, signal);
    if (listed === null) return unread("Aristotle didn't list its properties");
    // Those are the project's, of whichever run: one that began since the look may have some among them.
    const after = await show();
    if (after.code !== 0) {
      return unread(said(after) || `Aristotle's CLI exited ${after.code ?? "early"}`);
    }
    if (madeAfter(json(after)) > FIRST_MS) return { state: "continued" };
    const properties = listed
      .filter(
        (each) =>
          field(each, "status") !== REMOVED && field(each, "declaration_type") !== DEFINITION,
      )
      .map((each) => {
        const line = field(each, "source_line");
        return {
          id: marked(each).id,
          name: cut(scrub(text(field(each, "name"))), 200),
          outcome: STATUSES[Number(field(each, "status"))] ?? "unknown",
          states: cut(scrub(text(field(each, "description"))), 1000),
          why: cut(
            scrub(
              text(field(each, "evidence_message")) || text(field(each, "failure_reason_name")),
            ),
            1000,
          ),
          file: scrub(text(field(each, "source_file"))) || null,
          line: typeof line === "number" ? line : null,
          anchor: text(field(each, "source_anchor")),
        };
      });
    const refuted = properties.filter(({ outcome }) => outcome === "refuted");
    const rest = properties.filter(({ outcome }) => outcome !== "refuted");
    const unchecked = {
      count: rest.length,
      files: [...new Set(rest.flatMap(({ file }) => (file === null ? [] : [file])))],
    };
    if (!whole && refuted.length === 0)
      return { state: "short", why: cutBy, ...paused, url, unchecked };
    return {
      state: "ended",
      url,
      cut: whole ? null : cutBy,
      ...paused,
      ...(whole ? {} : { unchecked }),
      asks:
        status === "COMPLETE_WITH_ERRORS" &&
        STOPPED_TO_ASK.test(text(field(task, "output_summary"))),
      summary: cut(scrub(text(field(task, "output_summary"))), SUMMARY_MAX),
      properties: whole ? properties : refuted,
    };
  });

/** When a task began to work, or else was made, in epoch milliseconds. A conversation's shows no wait for its turn. */
const beganAt = (task: unknown) => {
  const at = Date.parse(text(field(task, "started_at")) || text(field(task, "created_at")));
  return Number.isNaN(at) ? undefined : at;
};

/** How long after its project a run can be made and still be the one the project was made for. */
const FIRST_MS = 10 * 60_000;
/** How long after its project the latest run was made; NaN where Aristotle doesn't say. */
const madeAfter = (reply: unknown) =>
  Date.parse(text(field(field(reply, "task"), "created_at"))) -
  Date.parse(text(field(field(reply, "project"), "created_at")));

/** What came of stopping a run, or why it goes on. */
export type Stopped =
  | { readonly state: "stopped" | "over" }
  | { readonly state: "refused"; readonly why: string };

/**
 * Stops the run the project named `name` was made for, if that is its latest and it is still at work:
 * "over" if it ended before. Call it for one just seen at work: one cancelled since counts as stopped
 * here, as by this step before a restart. The CLI cancels whatever a conversation project is at, so one
 * begun there between the look and the cancel is stopped in its place.
 */
export const stopNamed = (config: AristotleConfig, name: string) =>
  attempt(async (signal): Promise<Stopped> => {
    const refused = (why: string) => ({ state: "refused" as const, why });
    const read = async () => {
      const exit = await exec(config, ["show", "--json", "--", name], LOOK_MS, signal);
      return { exit, reply: exit.code === 0 ? json(exit) : undefined };
    };
    const { exit, reply } = await read();
    const about = field(reply, "project");
    const task = field(reply, "task");
    const id = text(field(task, "agent_task_id"));
    if (reply === undefined || id === "") {
      return refused(said(exit) || "Aristotle didn't show the run");
    }
    // The CLI also finds a project by the start of its id.
    if (text(field(about, "name")) !== name) return refused("Aristotle shows another project");
    const status = text(field(task, "status"));
    if (status === "CANCELED") return { state: "stopped" };
    if (ENDED.has(status)) return { state: "over" };
    if (!(madeAfter(reply) <= FIRST_MS)) {
      return refused("someone has written or started another run in its project since");
    }
    const cancelled = await exec(config, ["cancel", "--json", "--", id], LOOK_MS, signal);
    if (cancelled.code === 0) return { state: "stopped" };
    // It can have ended just before, or the answer alone have been lost.
    const now = text(field(field((await read()).reply, "task"), "status"));
    if (now === "CANCELED") return { state: "stopped" };
    return ENDED.has(now)
      ? { state: "over" }
      : refused(said(cancelled) || `Aristotle's CLI exited ${cancelled.code ?? "early"}`);
  });

/** How a proof stands now, whoever set it going or paused it since its run looked last. */
export interface Live {
  readonly stands: "going" | "paused" | "ended" | "unknown";
  /** Why it is paused, if it is and Aristotle says. */
  readonly paused: Pause;
  /**
   * As it is now: its own properties, past `before`, and in `left` its open questions, unless they
   * can't be told: not listed, or maybe an earlier proof's.
   */
  readonly result: Result;
  /** Whether its properties can't be told, as the CLI gave the task without them. */
  readonly unread: boolean;
}

/** The task as it stands, only reading; null when the CLI doesn't give it. */
export const liveNow = (
  config: AristotleConfig,
  project: string,
  task: string | null,
  before?: Before,
) =>
  attempt(async (signal): Promise<Live | null> => {
    const reply = await look(config, project, task, signal, before === undefined ? 0 : EVENTS);
    if (reply === undefined) return null;
    const listed = field(reply, "properties");
    const asked = await openQuestions(config, project, task, signal);
    // A conversation project lists every prompt's questions under its one task.
    const open =
      before?.questions === null && task === project && asked?.length !== 0
        ? undefined
        : asked?.filter(({ id }) => before?.questions?.includes(id) !== true);
    const stands = standOf(reply, before, open?.length !== 0);
    const all = Array.isArray(listed) ? listed : [];
    const own = new Set(
      before === undefined ? all : changedSince(before, all, field(reply, "events")),
    );
    return {
      stands: stands === "working" ? "going" : stands,
      paused: stands === "paused" ? pauseOf(field(reply, "task")) : null,
      result: resultOf(
        reply,
        all.filter((each) => own.has(each) || before?.carried?.includes(marked(each).id) === true),
        open?.map(({ content }) => content) ?? null,
      ),
      unread: !Array.isArray(listed),
    };
  }).pipe(Effect.orElseSucceed(() => null));

/** What each of the project's properties states now, with its mark; null when it isn't listed. */
export const statedNow = (config: AristotleConfig, project: string) =>
  attempt(
    async (signal) =>
      (await declarationsOf(config, project, LOOK_MS, signal))?.map((each) => ({
        ...marked(each),
        states: cut(scrub(text(field(each, "description"))), 1000),
      })) ?? null,
  ).pipe(Effect.orElseSucceed(() => null));

/** Whether `updated` is surely later than `than`: a missing time never shows it moved. */
export const newer = (updated: string | null, than: string | null) =>
  updated !== null && than !== null && updated > than;

const taskArgs = (task: string | null) => (task === null ? [] : ["--task", task]);
const questionText = (question: unknown) => cut(scrub(text(field(question, "content"))), 4000);

/** How the CLI shows the task as it stands, with its latest `events`, waiting for nothing. */
const shown = (
  config: AristotleConfig,
  project: string,
  task: string | null,
  signal: AbortSignal,
  events = 0,
) =>
  exec(
    config,
    ["show", project, ...taskArgs(task), "--json", "--limit", String(events)],
    LOOK_MS,
    signal,
  );
/** The same read, or undefined when the CLI doesn't give it. */
const look = async (...asked: Parameters<typeof shown>) => json(await shown(...asked));

/**
 * Those of a conversation project's `listed` properties that its latest prompt stated or reopened:
 * new since `before`, reading otherwise, or moved and back by the `events` since that prompt.
 */
const changedSince = (before: Before, listed: ReadonlyArray<unknown>, events: unknown) => {
  const marks = new Map(before.properties.map((property) => [property.id, property.mark]));
  const all: ReadonlyArray<unknown> = Array.isArray(events) ? events : [];
  const prompt = all.findLastIndex((event) => Number(field(event, "event_type")) === PROMPT_EVENT);
  const moved = new Set(movedIn(all.slice(prompt + 1)));
  return listed.filter((each) => {
    const { id, mark } = marked(each);
    return id === "" || marks.get(id) !== mark || moved.has(id);
  });
};

/**
 * Whether a task with a question open still works or has ended. The CLI says COMPLETE also of a
 * conversation project (its task has the project's id) that stopped for an answer, without results:
 * past `before`, only the properties it changed itself count, and one that `asks` nothing ended.
 * The status goes first: one set going again keeps its old results.
 */
const standOf = (
  reply: Record<string, unknown> | undefined,
  before: Before | undefined,
  asks = true,
): Stands => {
  const task = field(reply, "task");
  const status = text(field(task, "status"));
  if (WORKING.has(status)) return "working";
  if (!ENDED.has(status)) return "unknown";
  const updated = text(field(task, "last_updated_at")) || null;
  if (before?.updated !== undefined && !newer(updated, before.updated)) return "unknown";
  if (status === "PAUSED") return "paused";
  const conversation = field(task, "agent_task_id") === field(reply, "project_id");
  if (status !== "COMPLETE" || !conversation || !asks) return "ended";
  const listed = field(reply, "properties");
  if (!Array.isArray(listed)) return "unknown";
  const own = before === undefined ? listed : changedSince(before, listed, field(reply, "events"));
  const outcomes = own.map((each) => text(field(each, "outcome")));
  const replied = text(field(task, "output_summary")).trim() !== "";
  const decided = outcomes.every((outcome) => OUTCOMES.has(outcome));
  return outcomes.length > 0 && !outcomes.includes("in_progress") && (replied || decided)
    ? "ended"
    : "working";
};

/**
 * Whether the task works or has ended, with its page, waiting for nothing. `since` is when a
 * conversation project's one task last changed before this proof, and `earlier` the questions it
 * had open then, null if unknown.
 */
export const standsNow = (
  config: AristotleConfig,
  project: string,
  task: string | null,
  since: { readonly updated: string | null } | undefined,
  earlier: ReadonlyArray<string> | null,
) =>
  attempt(async (signal): Promise<{ readonly stands: Stands; readonly url: string | null }> => {
    const reply = await look(config, project, task, signal);
    const url = reply === undefined ? null : pageOf(reply);
    const status = text(field(field(reply, "task"), "status"));
    if (WORKING.has(status)) return { stands: "working", url };
    const updated = text(field(field(reply, "task"), "last_updated_at")) || null;
    // One that hasn't moved past `since` still shows its last run.
    if (!ENDED.has(status) || (since !== undefined && !newer(updated, since.updated))) {
      return { stands: "unknown", url };
    }
    if (status === "PAUSED") return { stands: "paused", url };
    // The CLI also says a conversation project's task completed when it stopped for an answer. This
    // look doesn't tell its properties from the earlier proofs', so an open question decides.
    const conversation =
      field(field(reply, "task"), "agent_task_id") === field(reply, "project_id");
    if (!conversation || !["COMPLETE", "COMPLETE_WITH_ERRORS"].includes(status)) {
      return { stands: "ended", url };
    }
    const open = await openQuestions(config, project, task, signal);
    const answered = open?.every(({ id }) => earlier?.includes(id) === true) === true;
    return { stands: answered ? "ended" : "unknown", url };
  }).pipe(Effect.orElseSucceed(() => ({ stands: "unknown" as const, url: null })));

/** Whether an answer to a question can still reach Aristotle, as where it doesn't say. */
const isPending = (question: unknown) => ["", "PENDING"].includes(text(field(question, "state")));

/** The questions of the task with no answer, or null when the CLI doesn't list them. */
const openQuestions = async (
  config: AristotleConfig,
  project: string,
  task: string | null,
  signal: AbortSignal,
) => {
  const exit = await exec(
    config,
    ["questions", project, ...taskArgs(task), "--json"],
    LOOK_MS,
    signal,
  );
  const asked = field(json(exit), "questions");
  if (!Array.isArray(asked)) return null;
  return asked
    .filter((question) => isPending(question) || field(question, "state") === "UNANSWERED")
    .map((question) => ({
      id: text(field(question, "question_id")),
      content: questionText(question),
      pending: isPending(question),
    }));
};

/** The ids of the questions `task` leaves open now; null when the CLI doesn't list them. */
export const openIds = (config: AristotleConfig, project: string, task: string | null) =>
  attempt(
    async (signal) =>
      (await openQuestions(config, project, task, signal))?.map(({ id }) => id) ?? null,
  );

/**
 * Follows the task for at most `ms`, only reading, until Aristotle waits on questions or it ends.
 * `before` is the project a proof continues, as it stood: it keeps every proof's properties and
 * questions, with none told apart. A run not `known` to be there may only not be listed yet.
 */
export const watch = (
  config: AristotleConfig,
  project: string,
  task: string | null,
  ms: number,
  before?: Before,
  known = false,
) =>
  attempt(async (signal): Promise<Watched> => {
    const earlier = before === undefined ? [] : before.questions;
    const exit = await exec(
      config,
      ["show", project, ...taskArgs(task), "--non-interactive", "--json"],
      ms,
      signal,
    );
    const reply = json(exit);
    // An error (3), a rate limit (6), a proxy's refusal (4), or the wait's end, by its own
    // handler (130) or before it (a signal): look again later.
    if (reply === undefined && LOOK_AGAIN.includes(exit.code) && !(known && unseen(exit))) {
      return { state: "running", failed: true };
    }
    if (reply === undefined) throw failure("show", exit);
    const status = text(field(field(reply, "task"), "status"));
    const asked = field(reply, "questions");
    if (exit.code === 10 && Array.isArray(asked) && status !== "PAUSED") {
      const questions = asked
        .filter(isPending)
        .map((question) => ({
          id: text(field(question, "question_id")),
          content: questionText(question),
          suggestions: (Array.isArray(field(question, "suggestions"))
            ? (field(question, "suggestions") as ReadonlyArray<unknown>)
            : []
          )
            .filter((each): each is string => typeof each === "string")
            .slice(0, 3)
            .map((each) => cut(scrub(each), 500)),
        }))
        .filter((question) => question.id !== "" && earlier?.includes(question.id) !== true);
      if (WORKING.has(status)) return { state: "asked", questions };
      if (!ENDED.has(status)) return { state: "running" };
      // Its questions come without its properties, so those take a look of their own.
      const now = await look(config, project, task, signal, before === undefined ? 0 : EVENTS);
      const stands = standOf(now, before, before === undefined || questions.length > 0);
      if (stands === "working") return { state: "asked", questions };
      const found = field(now, "properties");
      return now !== undefined &&
        (stands === "ended" || stands === "paused") &&
        Array.isArray(found)
        ? stoppedAs(
            now,
            resultOf(
              now,
              found,
              questions.map((question) => question.content),
            ),
          )
        : { state: "running" };
    }
    const listed = field(reply, "properties");
    if (ENDED.has(status) && Array.isArray(listed)) {
      const open = await openQuestions(config, project, task, signal);
      // Of several in a conversation project, which are an earlier proof's isn't known.
      const left =
        earlier === null && task === project && open?.length !== 0
          ? null
          : (open?.filter(({ id }) => earlier?.includes(id) !== true) ?? null);
      return stoppedAs(reply, resultOf(reply, listed, left?.map(({ content }) => content) ?? null));
    }
    if (status === "PAUSED") return { ...pausedAs(reply, resultOf(reply, [], null)), unread: true };
    // Still going, or ended with its properties unread (null, after an error), or not listed yet
    // (`task` null, as after a submit that couldn't list it, however the wait ended): look again
    // later.
    const unlisted = field(reply, "task") === null;
    if ((status !== "" || unlisted) && exit.code !== 2 && exit.code !== 5) {
      const url = pageOf(reply);
      return { state: "running", ...(url === null ? {} : { url }) };
    }
    throw failure("show", exit);
  });

/**
 * Whether a task Aristotle paused, last changed at `updated`, went on since, also where it has
 * paused again, or ended. An error that passes, such as a rate limit, reads as still paused; null is
 * for one that lasts, such as a login or a project that is gone, and on which `watch` fails for a run
 * it knows. It only reads.
 */
export const wentOn = (
  config: AristotleConfig,
  project: string,
  task: string | null,
  updated: string | null,
) =>
  attempt(async (signal) => {
    const exit = await shown(config, project, task, signal);
    const reply = json(exit);
    const now = field(reply, "task");
    const status = text(field(now, "status"));
    if (status === "PAUSED") return newer(text(field(now, "last_updated_at")) || null, updated);
    if (WORKING.has(status) || ENDED.has(status)) return true;
    const passes =
      reply === undefined
        ? LOOK_AGAIN.includes(exit.code) && !unseen(exit)
        : (status !== "" || now === null) && exit.code !== 2 && exit.code !== 5;
    return passes ? false : null;
  }).pipe(Effect.orElseSucceed(() => null));

/**
 * What the next `watch` of a run under way would find: that it `ended` or `paused`, or `asked`
 * something not `handled` yet; null while it works on, or Aristotle doesn't say. `watch` itself
 * decides, as only it learns whether the CLI waits for an answer. It is asked only where a look that
 * waits for nothing leaves it something to find, as it waits for as long as a run works.
 */
export const newsOf = Effect.fn("newsOf")(
  function* (
    config: AristotleConfig,
    project: string,
    task: string | null,
    before: Before | undefined,
    handled: ReadonlyArray<string>,
  ) {
    const maybe = yield* attempt(async (signal) => {
      const now = field(await look(config, project, task, signal), "task");
      const status = text(field(now, "status"));
      if (WORKING.has(status)) {
        const open = await openQuestions(config, project, task, signal);
        return open?.some(({ id, pending }) => pending && !handled.includes(id)) === true;
      }
      // One that hasn't moved past `before` still shows its last run.
      const updated = text(field(now, "last_updated_at")) || null;
      return ENDED.has(status) && (before?.updated === undefined || newer(updated, before.updated));
    });
    if (!maybe) return null;
    const found = yield* watch(config, project, task, LOOK_MS, before);
    if (found.state === "ended" || found.state === "paused") return found.state;
    const fresh =
      found.state === "asked" && found.questions.some(({ id }) => !handled.includes(id));
    return fresh ? ("asked" as const) : null;
  },
  Effect.orElseSucceed(() => null),
);

/**
 * Sends one answer, if a look right before it finds the task still working: `ended` or `paused` when
 * it isn't, and `unsent` when Aristotle doesn't say. Otherwise as `answer`.
 */
export const answerWorking = (
  config: AristotleConfig,
  project: string,
  task: string | null,
  question: string,
  reply: string,
  before?: Before,
) =>
  Effect.flatMap(
    attempt(async (signal) =>
      standOf(await look(config, project, task, signal, before === undefined ? 0 : EVENTS), before),
    ),
    (stands) =>
      stands === "working"
        ? answer(config, project, question, reply)
        : Effect.succeed(stands === "unknown" ? ("unsent" as const) : stands),
  );

/**
 * Sends one answer: `closed` when Aristotle takes no answer to the question any more, `unsure`
 * when the reply was lost after it may have gone in, and `unsent` when it surely didn't go.
 */
export const answer = (config: AristotleConfig, project: string, question: string, reply: string) =>
  attempt(async (signal) => {
    // One argument holds at most 128 KiB on Linux, and none holds a NUL (`proof.sendable` drops
    // them before the secret scan; this keeps the call safe on its own).
    const sent = cut(sendable(reply), ANSWER_MAX);
    const exit = await exec(
      config,
      ["questions", project, "--answer", `${question}=${sent}`, "--json"],
      CALL_MS,
      signal,
    );
    if (exit.code === 0) return "answered" as const;
    // Its lookup failed before it sent anything: exit 3, 6, or 4 where a proxy refused it.
    if (text(field(json(exit), "outcome")) === "not_processed") return "unsent" as const;
    // A refusal that isn't Aristotle's, as the CLI words a proxy's or an unknown source's: nothing
    // reached Aristotle, so it can go again. Any other exit 4 is Aristotle's: the question closed.
    if (exit.code === 4 && PROXY.test(exit.stderr)) {
      return "unsent" as const;
    }
    if (exit.code === 4) return "closed" as const;
    // Anything else may or may not have gone in: lost after it was sent (7), cut off by the timer
    // or a signal, or the answer's own request failing (3, or 6 when rate limited).
    return "unsure" as const;
  });
