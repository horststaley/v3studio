/**
 * What the launcher of an agent's box (`loop/boxes`) says when it starts none, and what each means.
 * A rule that looks for a word reads only up to the first path, which can hold any word.
 */
const REASONS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /^the warden refused credentials\b.*: the step is failed\b/u,
    "its workflow step has already failed",
  ],
  [/^the warden refused credentials\b.*: the step is \w/u, "its workflow step isn't running"],
  [/^the warden refused credentials\b.*: the run is paused\b/u, "its workflow run is paused"],
  [/^the warden refused credentials\b.*: the run is \w/u, "its workflow run is already over"],
  [
    /^the warden refused credentials\b/u,
    "the warden, which guards what the loop's agents may do, refused it",
  ],
  [
    /\bnames no image for the role\b|\bwith no role\b|^no provider\b|\bisn't a worktree of a project\b/u,
    "the loop isn't set up to run this kind of agent here",
  ],
  [
    /^can't (?:get|tell whether podman has) the image\b/u,
    "the system image it runs on couldn't be loaded",
  ],
  [
    /^the dispatcher's home isn't ready\b/u,
    "the folder the dispatcher keeps its files in isn't ready",
  ],
  [
    /^the repository at\b|^the worktree's repository\b|^git\b|^can't (?:start|write to|read) git\b|^can't make the box's checkout\b|\bhas submodules\b|\bin Git LFS\b|\bgit worktree's \.git file\b/u,
    "its copy of the project couldn't be made",
  ],
  [/^can't start the program\b/u, "the agent's program couldn't be started in it"],
  // Last, as the names and other programs' words in the messages above can hold either word.
  [
    /^[^/]*\bwarden\b/u,
    "the warden, which guards what the loop's agents may do, didn't give a proper answer",
  ],
  [/^[^/]*\bproxy\b/u, "the loop's proxy, its only way to the internet, didn't let it in"],
];

/** The launcher, the first program inside the box, and podman each name themselves. */
const BOX_LINE = /^(loop-box|loop-box-relay|Error): (.*)$/u;
/** Codex's stderr comes as an excerpt, which joins lines with a bar. */
const LINE_BREAK = /\r?\n| \| /u;
/** How the launcher, that first program and podman exit when the box itself didn't start. */
const BOX_NOT_STARTED = 125;
/** What that first program, or podman without it, says when the agent's program didn't start. */
const PROGRAM_NOT_STARTED =
  /^(?:loop-box-relay: can't start the program\b|Error: .*\bOCI runtime\b)/u;
/** How they then exit, as a shell does. Programs of any kind do too, so those words must be there. */
const PROGRAM_EXITS: ReadonlyArray<unknown> = [126, 127];

/**
 * Why an agent's box didn't start, as a sentence for its thread. Undefined when `output` and
 * `exitCode` aren't a box's. Only fixed words: the output can hold paths, and stays in the log.
 */
export function boxStartFailure(output: unknown, exitCode: unknown): string | undefined {
  if (typeof output !== "string") return undefined;
  const line = BOX_LINE.exec(
    output.split(LINE_BREAK).findLast((candidate) => BOX_LINE.test(candidate)) ?? "",
  );
  if (line === null) return undefined;
  const programExit = PROGRAM_EXITS.includes(exitCode) && PROGRAM_NOT_STARTED.test(line[0]);
  if (exitCode !== BOX_NOT_STARTED && !programExit) return undefined;
  const [, program, said = ""] = line;
  const reason =
    program === "Error" ? undefined : REASONS.find(([pattern]) => pattern.test(said))?.[1];
  return reason === undefined
    ? "This agent's box didn't start. The server's log says why."
    : `This agent's box didn't start: ${reason}. The server's log has the details.`;
}
