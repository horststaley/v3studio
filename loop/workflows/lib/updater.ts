// `v3studio-update`, root's command that puts a version of V3 Studio on this server: starts it as it is,
// and reads how an update ended from the log it keeps. The server stops in the middle of one, so a run
// that started it has only that log to go by afterwards. Used only inside steps, but for `isOwn`.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { root, run } from "./projectPrograms.ts";

const PROGRAM = "/usr/local/sbin/v3studio-update";
const UNIT = "v3studio-update.service";
/** Where root keeps its files; another folder only in tests. */
const at = (path: string) => NodePath.join(process.env["LOOP_UPDATER_ROOT"] ?? "/", path);
const COMMIT = /^[0-9a-f]{40}$/;

const textAt = (path: string) => {
  try {
    return NodeFS.readFileSync(at(path), "utf8");
  } catch {
    return undefined;
  }
};

/** Whether `repo` is the one whose `main` the updater puts on this server, by its config, which is shell. */
export const isOwn = ({ repo, base }: { readonly repo: string; readonly base: string }) => {
  const named = [
    ...(textAt("/etc/v3studio-update.conf") ?? "").matchAll(
      /^[ \t]*(?:export[ \t]+)?REPO=(["']?)([\w.-]+\/[\w.-]+)\1[ \t]*(?:;.*|[ \t]#.*)?$/gm,
    ),
  ].at(-1)?.[2];
  return base === "main" && named !== undefined && named.toLowerCase() === repo.toLowerCase();
};

/** The commit the server runs, or undefined where the updater was never set up. */
export const installed = () => {
  try {
    const commit = NodePath.basename(NodeFS.readlinkSync(at("/opt/v3studio/current")));
    return COMMIT.test(commit) ? commit : undefined;
  } catch {
    return undefined;
  }
};

/** A file under `loop/` the updater never installs: one that changed needs the server's password. */
export const isUnit = (path: string) =>
  /^loop\/.*\.(?:service|socket|timer|mount|sudoers)$/.test(path);
export const digestOf = (content: string | Buffer) =>
  NodeCrypto.createHash("sha256").update(content).digest("hex");

/**
 * The unit and sudo files this server was last set up with, each with its digest. A setup from before
 * it left that list set up those of the version that runs.
 */
export const unitsHere = (): ReadonlyMap<string, string> => {
  const noted = textAt("/opt/v3studio/units");
  if (noted !== undefined) {
    return new Map(
      [...noted.matchAll(/^([0-9a-f]{64}) [ *]\.\/(.+)$/gm)].map(([, digest, path]) => [
        `loop/${path}`,
        digest!,
      ]),
    );
  }
  const folder = at("/opt/v3studio/current/loop");
  return new Map(
    NodeFS.readdirSync(folder, { recursive: true, withFileTypes: true }).flatMap((file) => {
      const full = NodePath.join(file.parentPath, file.name);
      const path = `loop/${NodePath.relative(folder, full)}`;
      return file.isFile() && isUnit(path)
        ? [[path, digestOf(NodeFS.readFileSync(full))] as const]
        : [];
    }),
  );
};

/** A build takes an hour at most and a start a quarter, beside the wait. */
const WORK_MS = 2 * 60 * 60_000;
/** Has root update the server to `commit`, and gives all it said. This server may end before it does. */
export const update = async (commit: string, wait: number) => {
  const { stdout, stderr } = await root(
    PROGRAM,
    ["--wait", String(wait), commit],
    wait * 60_000 + WORK_MS,
  );
  return `${stdout}\n${stderr}`;
};

/** Whether an update is going on, whoever started it. */
export const going = async () => {
  const words = ["show", "--property", "ActiveState", "--value", UNIT];
  const { code, stdout } = await run("systemctl", words);
  if (code !== 0) throw new Error("This server can't say whether an update is going on");
  return !["inactive", "failed"].includes(stdout.trim());
};

const LOGS = "/var/log/v3studio-update";
/** The names of the updates' logs, oldest first. */
export const logs = (): ReadonlyArray<string> => {
  try {
    return NodeFS.readdirSync(at(LOGS))
      .filter((name) => /^\d{8}T\d{6}Z-\d+\.log$/.test(name))
      .toSorted();
  } catch {
    return [];
  }
};
const textsSince = (before: ReadonlyArray<string>) =>
  logs()
    .filter((name) => !before.includes(name))
    .map((name) => textAt(`${LOGS}/${name}`) ?? "");
/**
 * What the first update to `commit` logged that isn't among the logs `before`; undefined when there is
 * none. A log's name has its time in whole seconds, too coarse to tell it from one just before.
 */
export const logOf = (commit: string, before: ReadonlyArray<string>) =>
  textsSince(before).find((text) => text.includes(commit));
/**
 * Whether an update that logged since `before` ended before it said what for: cut off while it put right
 * what an earlier one left, say. Not so for one that only found another at work.
 */
export const endedUnnamed = (before: ReadonlyArray<string>) =>
  textsSince(before).some(
    (text) =>
      !/^(?:Asking GitHub about \S+|\S+ is what is installed|Done: .+|No update is unfinished)$/m.test(
        text,
      ) && !text.includes("another update is at work"),
  );

const Why = { why: Schema.String };
/** How an update ended, in the updater's words where it gave some. */
export const Ended = Schema.Union([
  Schema.Struct({ end: Schema.Literals(["done", "there", "busy", "older"]) }),
  /** GitHub didn't answer the updater, or doesn't know the commit: the updater can't tell which. */
  Schema.Struct({ end: Schema.Literal("unanswered"), ...Why }),
  /** The new version is in and answers, but its workflows don't load. */
  Schema.Struct({ end: Schema.Literal("odd"), ...Why }),
  /** What was still at work when the wait ended. */
  Schema.Struct({ end: Schema.Literal("waited"), names: Schema.Array(Schema.String) }),
  Schema.Struct({ end: Schema.Literal("password"), files: Schema.Array(Schema.String) }),
  /** Nothing changed. */
  Schema.Struct({ end: Schema.Literal("refused"), ...Why }),
  /** It had stopped the server, and put the old version back, or couldn't. */
  Schema.Struct({ end: Schema.Literal("back"), ...Why }),
  Schema.Struct({ end: Schema.Literal("stuck"), ...Why }),
  /** Its log doesn't say: a power cut, say. `runs` is the commit that is in now. */
  Schema.Struct({ end: Schema.Literal("cut"), runs: Schema.NullOr(Schema.String) }),
]);
export type Ended = typeof Ended.Type;

const UNSAID = "it didn't say why";
/** How the update to `commit` ended, by what it logged: the last thing it said of itself counts. */
export const endOf = (said: string, commit: string): Ended => {
  const lines = said.split("\n");
  // Before this it may have put right what an earlier update left.
  const began = lines.findIndex((line) => line === `Asking GitHub about ${commit}`);
  let end: Ended | undefined;
  let why = UNSAID;
  let stopped = false;
  lines.slice(Math.max(0, began)).forEach((line, nth, all) => {
    const after = (own: RegExp) => {
      const rest = all.slice(nth + 1);
      const over = rest.findIndex((next) => !own.test(next));
      return over === -1 ? rest : rest.slice(0, over);
    };
    if (/^Stop \S+\.service$/.test(line)) stopped = true;
    else if (/so the server starts again:$/.test(line)) stopped = false;
    else if (line.startsWith(`Done: the server runs ${commit}`)) end = { end: "done" };
    else if (line === `${commit} is what is installed`) end = { end: "there" };
    else if (line.startsWith(`The server answers after all, so ${commit} stays`)) {
      end = { end: "done" };
    } else if (/^The server runs \S+ again, with its database as it was$/.test(line)) {
      end = { end: "back", why };
    }
    const own = /^v3studio-update: (.+)$/.exec(line)?.[1];
    if (own === undefined) return;
    if (own.includes("BUT ITS WORKFLOWS DON'T WORK")) {
      end = { end: "odd", why: after(/./)[0] ?? why };
    } else if (own.startsWith("THE SERVER IS NOT BACK")) {
      // Where no line before it said why, it says where to look.
      const look = /^THE SERVER IS NOT BACK\. The (.+?)\.(?: sudo \S+ --recover .*)?$/.exec(
        own,
      )?.[1];
      end = { end: "stuck", why: why === UNSAID && look !== undefined ? `the ${look}` : why };
    } else if (own.startsWith("these are still at work after ")) {
      end = { end: "waited", names: after(/^(?:workflow step|thread|run|box) /) };
    } else if (own.includes("has other unit or sudo files than those set up here")) {
      end = { end: "password", files: after(/^loop\//) };
    } else if (own.startsWith("another update is at work")) end = { end: "busy" };
    else if (own.startsWith("the server has to be back first")) {
      end = end?.end === "stuck" ? end : { end: "stuck", why };
    } else if (/^GitHub .*didn't answer$/.test(own)) {
      end = { end: "unanswered", why: own.replace(/no such commit in \S+,/, "no such version,") };
    } else if (own.includes("is older than what is installed")) end = { end: "older" };
    else {
      why = own.replace(/[;,] nothing changed$|[.:]$/g, "").replaceAll(commit, "the new version");
      // Once the server was stopped, only its word that it is back says what came of it.
      end = stopped ? undefined : { end: "refused", why };
    }
  });
  // `sudo` warns and goes on, or refuses: then the updater says nothing, and its last word is why.
  const spoken = lines.filter((line) => line.trim() !== "");
  const refusal = /^sudo: (.+)$/.exec(spoken.at(-1) ?? "")?.[1];
  if (refusal !== undefined && spoken.every((line) => line.startsWith("sudo: "))) {
    return { end: "refused", why: refusal.replaceAll(commit, "the new version") };
  }
  return end ?? { end: "cut", runs: installed() ?? null };
};
