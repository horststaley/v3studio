// Fills a project's role briefs with a ticket's facts. A template names a fact as `{{name}}`;
// the run then adds the part of the brief the workflow depends on (where to work, what to
// return), so no template can leave it out. Text a person or an agent wrote is quoted as such.
import type { Finding } from "./schemas.ts";

export interface Ticket {
  readonly displayKey: string;
  readonly title: string;
  readonly url: string;
  readonly body: string;
}

export interface Templates {
  readonly dispatch: string;
  readonly builder: string;
  readonly reviewer: string;
}

/** Text someone else wrote, fenced so nothing in it reads as the brief's own words. */
export const quoted = (text: string) => {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
};

/**
 * `template` with each `{{name}}` replaced by `values[name]`, in one pass: a value that holds
 * `{{…}}` stays as it is. A name with no value is a mistake in the template, and throws.
 */
export const fill = (template: string, values: Readonly<Record<string, string>>) =>
  template.replace(/\{\{\s*([A-Za-z][\w.]*)\s*\}\}/g, (_, name: string) => {
    const value = values[name];
    if (value === undefined) {
      throw new Error(
        `The brief names {{${name}}}, which isn't one of: ${Object.keys(values).join(", ")}.`,
      );
    }
    return value;
  });

/**
 * The ticket's title on one line, as inline code no title can close: its author's words are
 * data, never a line of the brief.
 */
export const inline = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  const longest = Math.max(0, ...[...line.matchAll(/`+/g)].map((run) => run[0].length));
  const ticks = "`".repeat(longest + 1);
  return `${ticks} ${line} ${ticks}`;
};

export const ticketValues = (ticket: Ticket, repo: string, base: string) => ({
  "ticket.key": ticket.displayKey,
  "ticket.title": inline(ticket.title),
  "ticket.url": ticket.url,
  "ticket.body": quoted(ticket.body),
  repo,
  base,
});

const section = (lines: ReadonlyArray<string>) =>
  `\n\n## This step\n\n${lines.map((line) => `- ${line}`).join("\n")}\n`;

export const dispatchBrief = (
  templates: Templates,
  ticket: Ticket,
  at: { readonly repo: string; readonly base: string },
) =>
  fill(templates.dispatch, ticketValues(ticket, at.repo, at.base)) +
  section([
    "Read the ticket and the repo. Change nothing, push nothing and comment nothing.",
    "Submit `decision` `build` when the ticket is clear and in scope for the loop, or `decline` when it isn't.",
    "Submit `plan`, what the builder should do, in a paragraph, and `reason`, why, in a sentence.",
  ]);

export interface Build {
  readonly repo: string;
  readonly base: string;
  readonly branch: string;
  readonly plan: string;
}

export const builderBrief = (templates: Templates, ticket: Ticket, build: Build) =>
  fill(templates.builder, {
    ...ticketValues(ticket, build.repo, build.base),
    branch: build.branch,
    plan: quoted(build.plan),
  }) +
  section([
    `Work on the branch \`${build.branch}\`, which starts from \`${build.base}\`.`,
    `Push it to \`origin\` and open one pull request from it, with \`gh pr create\`, into \`${build.base}\` in ${build.repo}, its title starting with ${ticket.displayKey}.`,
    "If an earlier try already opened a pull request from it, push to that one and submit it: never open a second.",
    "Never merge it, mark it ready, or push to any other branch.",
    "Then submit `pr` (its number) and `head` (the full commit id you pushed: `git rev-parse HEAD`).",
  ]);

export type SendBack =
  | { readonly kind: "ci"; readonly failing: ReadonlyArray<string> }
  | { readonly kind: "conflict"; readonly base: string }
  | {
      readonly kind: "review";
      readonly findings: ReadonlyArray<Finding & { readonly reviewer: string }>;
    };

const sentBack = (why: SendBack) =>
  why.kind === "ci"
    ? `CI failed on the pull request's last push:\n\n${quoted(why.failing.join("\n"))}`
    : why.kind === "conflict"
      ? `The pull request no longer merges cleanly into \`${why.base}\`: fetch it (\`git fetch origin ${why.base}\`), merge \`origin/${why.base}\` into the branch and resolve the conflicts.\n`
      : `The reviewers asked for changes:\n\n${quoted(
          why.findings
            .map(
              (finding) =>
                `${finding.reviewer}: ${finding.file === undefined ? "" : `${finding.file}${finding.line === undefined ? "" : `:${finding.line}`}: `}${finding.summary}`,
            )
            .join("\n"),
        )}`;

/** Sends work back to the builder, in a new thread: the whole brief again, then the reason. */
export const fixBrief = (
  templates: Templates,
  ticket: Ticket,
  build: Build & { readonly pr: number },
  why: SendBack,
) =>
  `${builderBrief(templates, ticket, build)}\n` +
  sentBack(why) +
  section([
    `Fix it on \`${build.branch}\` and push to \`origin\`, to the same pull request, #${build.pr}.`,
    `This checkout may be on another branch name: push with \`git push origin HEAD:${build.branch}\`.`,
    "Never merge it, mark it ready, or force-push.",
    "Then submit `pr` and `head` (the commit you pushed).",
  ]);

export interface Review {
  readonly repo: string;
  readonly base: string;
  readonly branch: string;
  readonly pr: number;
  readonly head: string;
  readonly round: number;
}

export const reviewerBrief = (templates: Templates, ticket: Ticket, review: Review) =>
  fill(templates.reviewer, {
    ...ticketValues(ticket, review.repo, review.base),
    branch: review.branch,
    pr: String(review.pr),
    head: review.head,
    round: String(review.round),
  }) +
  section([
    `Review ${review.repo}#${review.pr} at exactly ${review.head}, against \`${review.base}\`.`,
    `Fetch the base first (\`git fetch origin ${review.base}\`): this checkout may hold no other branch. Compare against \`origin/${review.base}\`.`,
    `Check that this checkout is at that commit (\`git rev-parse HEAD\`). If it isn't, fetch it too (\`git fetch origin ${review.head}\`) and read its changes (\`git diff origin/${review.base}...${review.head}\`) without changing the checkout.`,
    "Change nothing, commit nothing, push nothing and comment nothing.",
    "Submit `verdict` `approve` only if you would merge it as it is, or `changes` with each finding (`summary`, and `file` and `line` where there is one).",
    "Submit `head`, the full commit id you reviewed.",
  ]);
