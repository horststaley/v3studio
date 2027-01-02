// What a merge card tells the owner to judge a change by: the builder's summary, from the block at
// the top of the pull request's description, and the points the reviewers' approvals named.
// Each is text an agent wrote, so the card gets it as one plain line and nothing acts on it.
import type { WorkflowMergeChange } from "@t3tools/contracts/workflow";

import { spelled } from "./briefs.ts";
import { cut } from "./cards.ts";
import { SUMMARY_END, SUMMARY_START, SUMMARY_LIMITS } from "./keys.ts";

const POINT = 2_000;

/** `text` as one line, which can't be laid out to look like the card's own words. */
const plain = (text: string, max: number) => cut(spelled(text.replace(/\s+/g, " ").trim()), max);

const heading = (words: string) =>
  new RegExp(String.raw`^[ \t]*(?:#{1,6}[ \t]*|\*\*)?${words}:?(?:\*\*)?[ \t]*\r?$`, "im");
const CHANGES = heading("What changes");
const UNSURE = heading("What isn['’]t certain");

/**
 * The builder's summary in a pull request's `description`, or null when it holds none that can be
 * read: no block, one without its end, more than one, or one that says nothing of what changes.
 */
export const readSummary = (description: string): WorkflowMergeChange["summary"] => {
  const [, block, ...more] = description.split(SUMMARY_START);
  const end = block?.indexOf(SUMMARY_END) ?? -1;
  if (block === undefined || end === -1 || more.length > 0) return null;
  const text = block.slice(0, end);
  const at = UNSURE.exec(text);
  const changes = plain(
    (at === null ? text : text.slice(0, at.index)).replace(CHANGES, ""),
    SUMMARY_LIMITS.changes,
  );
  const unsure =
    at === null ? "" : plain(text.slice(at.index + at[0].length), SUMMARY_LIMITS.unsure);
  return changes === "" ? null : { changes, unsure: unsure === "" ? null : unsure };
};

/** The reviewers' points, each after its reviewer's name, as the card lists them. */
export const cardPoints = (points: ReadonlyArray<string>) =>
  points.map((point) => plain(point, POINT));
