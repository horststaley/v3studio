// `v3studio-root`, which runs as root the command the owner said Yes to in a run, once. It is given
// the run's id alone and reads the rest itself. Used only inside steps.
import { root } from "./projectPrograms.ts";

const PROGRAM = "/usr/local/sbin/v3studio-root";
/** The longest a command may take, and what comes before and after it. */
const RUN_MS = 250 * 60_000;

export const Ran = Schema.Union([
  /** Its start was noted: how it ended, in systemd's words, or "unknown", as after a power cut. */
  Schema.Struct({
    end: Schema.Literal("ran"),
    result: Schema.String,
    log: Schema.String,
    output: Schema.String,
  }),
  /** The Yes came from no device that counts, so nothing ran. */
  Schema.Struct({ end: Schema.Literal("no yes") }),
  /** Nothing ran, and why. */
  Schema.Struct({ end: Schema.Literal("refused"), why: Schema.String }),
  /** It can't be told whether it started, from this that was said. */
  Schema.Struct({ end: Schema.Literal("untold"), said: Schema.String }),
]);
export type Ran = typeof Ran.Type;

/** Where all that a run's command prints is, for root alone. */
export const logOf = (runId: string) => `/var/lib/v3studio-root/runs/${runId}/output`;

/**
 * Runs it, or says how it went when it had started before: it never starts one twice, so asking again
 * is always safe. "busy" while another command is at work, and "going" while this one still is.
 */
export const run = async (runId: string): Promise<Ran | "busy" | "going"> => {
  const { stdout, stderr } = await root(PROGRAM, ["run", runId], RUN_MS);
  const said = /^RESULT (.+)\nLOG (.+)\nOUTPUT\n([^]*)$/m.exec(stdout);
  if (said !== null) {
    const [, result = "", log = "", output = ""] = said;
    return { end: "ran", result, log, output };
  }
  const waits = /^RESULT (busy|going)$/m.exec(stdout)?.[1];
  if (waits === "busy" || waits === "going") return waits;
  const all = `${stdout}\n${stderr}`;
  if (/confirmed sessions|outside the owner's apps/.test(all)) return { end: "no yes" };
  // Each refusal says so, or is sudo's own. Without that, it may have started: sudo also warns, as of a
  // host name it can't look up, and then goes on.
  const why = (
    /; nothing ran$/m.test(all)
      ? /^(?:loop-warden|v3studio-root): (.+)$/m
      : /^sudo: (a password is required|.*: command not found)$/m
  ).exec(all)?.[1];
  return why === undefined
    ? { end: "untold", said: all.trim().slice(-4000) }
    : { end: "refused", why };
};
