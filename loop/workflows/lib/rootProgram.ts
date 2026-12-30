// `v3studio-root`, which runs as root the command the owner said Yes to in a run, once. It is given
// the run's id alone and reads the rest itself. Used only inside steps.
import { root } from "./projectPrograms.ts";

const PROGRAM = "/usr/local/sbin/v3studio-root";
/** The longest a command may take, and what comes before and after it. */
const RUN_MS = 250 * 60_000;

export const Ran = Schema.Union([
  /** It started: how it ended, in systemd's words, or "unknown", as after a crash. */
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
]);
export type Ran = typeof Ran.Type;

/**
 * Runs it, or says how it went when it had started before: it never starts one twice. "busy" while
 * another command is at work, and "going" while this one still is.
 */
export const run = async (runId: string): Promise<Ran | "busy" | "going"> => {
  const { code, stdout, stderr } = await root(PROGRAM, ["run", runId], RUN_MS);
  const said = /^RESULT (.+)\nLOG (.+)\nOUTPUT\n([^]*)$/m.exec(stdout);
  if (said !== null) {
    const [, result = "", log = "", output = ""] = said;
    return { end: "ran", result, log, output };
  }
  const waits = /^RESULT (busy|going)$/m.exec(stdout)?.[1];
  if (waits === "busy" || waits === "going") return waits;
  const all = `${stdout}\n${stderr}`;
  if (/confirmed sessions|outside the owner's apps/.test(all)) return { end: "no yes" };
  // Each refusal says so. Without one, it may have started.
  const why = /^(?:loop-warden|v3studio-root|sudo): (.+)$/m.exec(all)?.[1];
  return why !== undefined && (/nothing ran/.test(all) || /^sudo: /m.test(all))
    ? { end: "refused", why }
    : { end: "ran", result: "unknown", log: "", output: code === 2 ? "" : all.slice(-4000) };
};
