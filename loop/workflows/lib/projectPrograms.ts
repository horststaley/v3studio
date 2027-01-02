// The programs a project's setup runs on this server: `gh` with the server's own sign-in, `git`, and
// `v3studio-project` as root. Each gets a list of words, never a shell, and what goes into a path was
// checked first. Used only inside steps.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import { Server } from "./projectSchemas.ts";

interface Ran {
  /** Null when it didn't start, or was stopped. */
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const CALL_MS = 60_000;
/** It waits 15 minutes for its moment, services restart in it, and it may make a disk of 20 GiB. */
const ADD_MS = 40 * 60_000;
/** Four images, for each of which `packages.sh` takes two hours at most, for an image file. */
const BUILD_MS = 8 * 60 * 60_000;

/** Of what a program says, the newest this many bytes are kept: a compiler's build can say more. */
const KEPT = 32 * 1024 * 1024;
const newestOf = (stream: NodeJS.ReadableStream) => {
  const parts: Array<Buffer> = [];
  let size = 0;
  stream.on("data", (part: Buffer) => {
    parts.push(part);
    size += part.length;
    while (size - parts[0]!.length >= KEPT) size -= parts.shift()!.length;
  });
  return () => Buffer.concat(parts).toString("utf8");
};

/** Runs `program` with exactly these words; it never fails, and says how it ended. */
export const run = (
  program: string,
  args: ReadonlyArray<string>,
  { input = "", ms = CALL_MS }: { readonly input?: string; readonly ms?: number } = {},
) =>
  new Promise<Ran>((resolve) => {
    const child = NodeChildProcess.spawn(program, args, {
      timeout: ms,
      env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    });
    const stdout = newestOf(child.stdout);
    const stderr = newestOf(child.stderr);
    const end = (code: number | null) => resolve({ code, stdout: stdout(), stderr: stderr() });
    child.on("error", () => end(null));
    child.on("close", end);
    // One that never reads its input closes it, which says nothing.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });

export interface Answer {
  readonly status: number;
  readonly json: unknown;
}
const jsonOf = (text: string): unknown => {
  try {
    return text.trim() === "" ? null : JSON.parse(text);
  } catch {
    return null;
  }
};

/** Asks GitHub's API as whoever this server is signed in as: its status and its JSON. */
export const gh = async (method: string, path: string, body?: object): Promise<Answer> => {
  const { code, stdout, stderr } = await run(
    "gh",
    [
      "api",
      "--hostname=github.com",
      `--method=${method}`,
      "--header=Accept: application/vnd.github+json",
      "--header=X-GitHub-Api-Version: 2022-11-28",
      ...(body === undefined ? [] : ["--input=-"]),
      path,
    ],
    { input: body === undefined ? "" : JSON.stringify(body) },
  );
  if (code === 0) return { status: 200, json: jsonOf(stdout) };
  const status = /\(HTTP (\d{3})\)/.exec(stderr)?.[1];
  if (status !== undefined) return { status: Number(status), json: jsonOf(stdout) };
  throw new Error(
    code === 4
      ? "This server isn't signed in to GitHub"
      : "GitHub couldn't be asked: its program on this server gave no answer",
  );
};

/** Whether GitHub says no to this sign-in; any other failure says nothing of what was asked. */
export const refused = ({ status, json }: Answer) => {
  const says = (json as { readonly message?: unknown } | null)?.message;
  return status === 404 || (status === 403 && !/rate limit/i.test(String(says)));
};
export const failed = ({ status }: Answer) =>
  new Error(`GitHub answered with ${status}, which says nothing of the project`);

/** Reads one thing from GitHub that has to be there. */
export const read = async <A>(path: string): Promise<A> => {
  const { status, json } = await gh("GET", path);
  if (status !== 200) throw new Error(`GitHub answered with ${status} when asked to read it`);
  return json as A;
};

/** Whether the folder is a clone, and whether that has a commit. */
export const cloneAt = async (folder: string) => {
  if (!NodeFS.existsSync(folder)) return { there: false, commits: false };
  const at = await run("git", ["-C", folder, "rev-parse", "--show-toplevel"]);
  const commits = await run("git", ["-C", folder, "rev-list", "--max-count=1", "--all"]);
  return {
    there: at.code === 0 && at.stdout.trim() === NodeFS.realpathSync(folder),
    commits: commits.code === 0 && commits.stdout.trim() !== "",
  };
};

/** Fetches what GitHub has into the clone. */
export const fetchAll = async (folder: string) => {
  const { code } = await run("git", ["-C", folder, "fetch", "--quiet", "--all"], {
    ms: 5 * CALL_MS,
  });
  // Another remote may be out of reach, which doesn't matter once the commit is here.
  if (code !== 0 && !(await cloneAt(folder)).commits) {
    throw new Error("The clone on this server couldn't fetch it from GitHub");
  }
};

const PROGRAM = "/usr/local/sbin/v3studio-project";
/** Runs one of root's own commands, which sudo lets this user run with no password. */
export const root = (program: string, args: ReadonlyArray<string>, ms = CALL_MS) =>
  run("sudo", ["-n", program, ...args], { ms });

const decodeServer = Schema.decodeUnknownOption(Server);
/** What the server has for projects to pick from; undefined when it can't say. */
export const list = async () => {
  const { code, stdout } = await root(PROGRAM, ["list"]);
  return code === 0 ? Option.getOrUndefined(decodeServer(jsonOf(stdout))) : undefined;
};

/** The Ubuntu packages a named workspace has in every image. */
export const packagesOf = async (workspace: string): Promise<ReadonlyArray<string>> => {
  const { code, stdout } = await root(PROGRAM, ["packages", workspace], 5 * CALL_MS);
  if (code !== 0) throw new Error(`The server can't say what the workspace ${workspace} has`);
  return stdout.split("\n").filter((line) => line !== "");
};

/** What the command says of the warden's App, on its line `RESULT`. */
const Said = Schema.Struct({
  app: Schema.Struct({
    id: Schema.Number,
    slug: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,100}$/)),
    lacks: Schema.Array(Schema.String),
  }),
  home: Schema.NullOr(Schema.Boolean),
});
export const Added = Schema.Union([
  Schema.Struct({ end: Schema.Literal("done"), ...Said.fields }),
  /** The warden's App has no access to the repository. */
  Schema.Struct({ end: Schema.Literal("no access"), ...Said.fields }),
  /** Something is at work; `reached` when that was found out after the App was looked at. */
  Schema.Struct({ end: Schema.Literal("busy"), reached: Schema.Boolean }),
  /** The Yes came from no device that counts, so nothing changed. */
  Schema.Struct({ end: Schema.Literal("no yes") }),
  /** `reached` unless it was the warden that failed, before or while it looked at the App. */
  Schema.Struct({
    end: Schema.Literal("failed"),
    reached: Schema.Boolean,
    why: Schema.String,
  }),
]);
export type Added = typeof Added.Type;
const decodeSaid = Schema.decodeUnknownOption(Said);

/** The command's own words for why it did nothing, for the owner: they name no key. */
const refusalIn = (lines: ReadonlyArray<string>) => {
  const at = lines.findIndex((line) => line.startsWith("v3studio-project: "));
  const said = lines[at]?.slice("v3studio-project: ".length) ?? "";
  return said === "nothing changed" ? (lines[at - 1] ?? "") : said;
};

const NO_YES = /confirmed sessions|outside the owner's apps/;
/**
 * Has root put in what the owner said Yes to in `runId`, once nothing is at work or, with `now`, only
 * if nothing is. Run again, it goes on.
 */
export const add = async (runId: string, now = false): Promise<Added> => {
  const { code, stdout, stderr } = await root(
    PROGRAM,
    ["add", runId, ...(now ? ["--now"] : [])],
    ADD_MS,
  );
  const all = `${stdout}\n${stderr}`;
  const said = Option.getOrUndefined(decodeSaid(jsonOf(/^RESULT (.+)$/m.exec(stdout)?.[1] ?? "")));
  if (code === 0 && said !== undefined) return { end: "done", ...said };
  if (code === 3 && said !== undefined) return { end: "no access", ...said };
  if (code === 4) return { end: "busy", reached: all.includes("would cut into these") };
  if (NO_YES.test(all)) return { end: "no yes" };
  const refusal = refusalIn(all.split("\n"));
  const why = refusal.replace(/^loop-warden: /, "");
  return { end: "failed", reached: why === refusal, why };
};

/** In the words of `packages.sh`: alone when a download failed, or after its time limit. */
export const NO_ARCHIVE = "Ubuntu's archive couldn't be read";
/** Why no workspace could be built, in the words of `packages.sh`, else the command's own. */
const notBuilt = (all: string) =>
  [...all.matchAll(/^packages\.sh: (.+)$/gm)].at(-1)?.[1] ??
  refusalIn(all.split("\n")).replace(/^loop-warden: /, "");

export const Built = Schema.Union([
  Schema.Struct({ end: Schema.Literal("done") }),
  /** Another build or update of the server is going on. */
  Schema.Struct({ end: Schema.Literal("busy") }),
  Schema.Struct({ end: Schema.Literal("no yes") }),
  Schema.Struct({ end: Schema.Literal("failed"), why: Schema.String }),
]);
export type Built = typeof Built.Type;
/** Has root build and try the workspace the owner said Yes to in `runId`, and change nothing else. */
export const build = async (runId: string): Promise<Built> => {
  const { code, stdout, stderr } = await root(PROGRAM, ["build", runId], BUILD_MS);
  const all = `${stdout}\n${stderr}`;
  if (code === 0) return { end: "done" };
  if (code === 4) return { end: "busy" };
  return NO_YES.test(all) ? { end: "no yes" } : { end: "failed", why: notBuilt(all) };
};

export const Rebuilt = Schema.Union([
  /** The projects that have a workspace built again. */
  Schema.Struct({ end: Schema.Literal("done"), repos: Schema.Array(Schema.String) }),
  Schema.Struct({ end: Schema.Literal("busy") }),
  Schema.Struct({ end: Schema.Literal("failed"), why: Schema.String }),
]);
export type Rebuilt = typeof Rebuilt.Type;
/** Has root build each project's own workspace again whose standard one changed. */
export const rebuild = async (): Promise<Rebuilt> => {
  const { code, stdout, stderr } = await root(PROGRAM, ["rebuild"], BUILD_MS);
  const all = `${stdout}\n${stderr}`;
  if (code === 4) return { end: "busy" };
  // A server without the command, or with an older one, has no such workspace.
  if (code !== 0 && !/^v3studio-project: /m.test(all)) return { end: "done", repos: [] };
  if (code !== 0) return { end: "failed", why: notBuilt(all) };
  const said = /^Done: built again.*\n((?:[a-z0-9-]+\/[a-z0-9._-]+\n?)+)/m.exec(stdout)?.[1] ?? "";
  return { end: "done", repos: said.split("\n").filter((repo) => repo !== "") };
};
