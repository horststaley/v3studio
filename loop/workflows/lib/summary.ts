// What a merge card tells the owner to judge a change by: the builder's summary, from the block at
// the top of the pull request's description, and the points the reviewers' approvals named.
// Each is text an agent wrote, so the card gets it as one plain line and nothing acts on it.
import type { WorkflowMergeChange } from "@t3tools/contracts/workflow";

import { spelled } from "./briefs.ts";
import { cut } from "./cards.ts";
import { SUMMARY_END, SUMMARY_START, SUMMARY_LIMITS } from "./keys.ts";

const POINT = 2_000;
/** What all the points may take, as the warden reads no step larger than it allows. */
const POINTS = 30_000;

/** `text` as one line, which can't be laid out to look like the card's own words. */
const plain = (text: string, max: number) => cut(spelled(text.replace(/\s+/g, " ").trim()), max);

const heading = (words: string) =>
  new RegExp(String.raw`^(?:#{1,6}[ \t]*|\*\*)?${words}:?(?:\*\*)?$`, "im");
const CHANGES = heading("What changes");
const UNSURE = heading("What isn['’]t certain");

/**
 * The builder's summary in a pull request's `description`, or null when it holds none that can be
 * read. It stands at the very top, each mark on a line of its own, so an example of one further
 * down is never taken for it. One without its end is none, nor is one that says nothing of what
 * changes.
 */
export const readSummary = (description: string): WorkflowMergeChange["summary"] => {
  const [first, ...lines] = description
    .trimStart()
    .split("\n")
    .map((line) => line.trim());
  const end = lines.indexOf(SUMMARY_END);
  const inside = lines.slice(0, Math.max(end, 0));
  if (first !== SUMMARY_START || inside.includes(SUMMARY_START)) return null;
  const text = inside.join("\n");
  const at = UNSURE.exec(text);
  const changes = plain(
    (at === null ? text : text.slice(0, at.index)).replace(CHANGES, ""),
    SUMMARY_LIMITS.changes,
  );
  const unsure =
    at === null ? "" : plain(text.slice(at.index + at[0].length), SUMMARY_LIMITS.unsure);
  return changes === "" ? null : { changes, unsure: unsure === "" ? null : unsure };
};

/**
 * The reviewers' points, each after its reviewer's name, as the card lists them: whole, unless
 * there are so many that each has to be cut.
 */
export const cardPoints = (points: ReadonlyArray<string>) =>
  points.map((point) => plain(point, Math.min(POINT, Math.floor(POINTS / points.length))));
