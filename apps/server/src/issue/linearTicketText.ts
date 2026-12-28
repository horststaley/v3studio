// oxlint-disable effecttsgo/node-builtin-import -- plain functions over one ticket's text, with a hash
import * as NodeCrypto from "node:crypto";
import { SCRIPT_PUNCTUATION } from "@t3tools/shared/markdownLinks";
import { markdownLinkParts } from "@t3tools/shared/markdownLiteralText";
import { ascendingRangeLookup } from "@t3tools/shared/markdownRanges";
import { type TicketFile, ticketFileUrl } from "@t3tools/shared/ticketFiles";
import type { LinearRelationKind, LinearTicket } from "@t3tools/issue-tracker-linear/server/import";

import { WEB_URL } from "./BuiltInIssueTracker.ts";

/** Some of an address: brackets are part of it in pairs, also up to three pairs in one another. */
const inPairs = (character: string) => {
  let some = character;
  for (let depth = 0; depth < 3; depth++) {
    // A square one isn't where a Markdown link begins.
    some = `${character}|\\((?:${some})*\\)|\\[(?:${some})*\\](?!\\()`;
  }
  return `https?:\\/\\/(?:${some})+`;
};
const CHARACTER = /[^\s<>()"'`[\]\\]/.source;

/** A web address standing bare. Full-width marks end one that is ASCII up to there, as in the apps. */
const BARE = new RegExp(
  `${inPairs(`(?=[!-~])${CHARACTER}`)}(?=${SCRIPT_PUNCTUATION.source})|${inPairs(CHARACTER)}`,
  "giu",
);

interface Address {
  readonly start: number;
  readonly end: number;
  readonly address: string;
  /** The words shown for it. */
  readonly label?: string;
  /** Whether it stands where the apps could make a link of it. */
  readonly bare: boolean;
}

/** The web addresses in ticket text: where its links and pictures lead, and those standing bare. */
function addressesIn(text: string): ReadonlyArray<Address> {
  if (!/https?:\/\//i.test(text)) return [];
  const { destinations, labels, literal } = markdownLinkParts(text);
  const isLabel = ascendingRangeLookup(labels);
  const isLiteral = ascendingRangeLookup(literal);
  const found: Address[] = [];
  let from = 0;
  const bareUntil = (until: number) => {
    for (const match of text.slice(from, until).matchAll(BARE)) {
      const start = from + match.index;
      // The words of a link stay as they are.
      if (isLabel(start)) continue;
      const inCode = isLiteral(start);
      // One run together with the address before it isn't a link to Markdown.
      const bare = !inCode && !text.startsWith("](", start - 2);
      // A sentence's or emphasis' marks after it aren't part of it. Code and tags have no emphasis,
      // and quotes there hold just the address.
      const after = !inCode
        ? /[.,;:!?*_~]+$/
        : /["'`]/.test(text.charAt(start + match[0].length))
          ? ""
          : /[.,;:!?]+$/;
      const address = match[0].replace(after, "");
      found.push({ start, end: start + address.length, address, bare });
    }
  };
  for (const { range, address, label } of destinations) {
    if (!/^https?:\/\//i.test(address)) continue;
    const [start, end] = range;
    bareUntil(start);
    const words = label === undefined ? "" : text.slice(...label).replace(/^!?\[|\]$/g, "");
    found.push({
      start,
      end,
      address,
      bare: false,
      ...(/[[\]]/.test(words) ? {} : { label: words }),
    });
    from = end;
  }
  bareUntil(text.length);
  return found;
}

/** The text with each address of a file that was copied leading to the copy. */
export function withFiles(text: string, files: ReadonlyMap<string, TicketFile>) {
  if (files.size === 0) return text;
  let result = "";
  let from = 0;
  for (const { start, end, address, bare } of addressesIn(text)) {
    const file = files.get(address);
    if (file === undefined) continue;
    const url = ticketFileUrl(file);
    // The apps make a link of a bare web address, but not of the server's own.
    const shown = bare ? `[${file.fileName.replace(/[&*<[\\\]_`~]/g, "\\$&")}](${url})` : url;
    result += `${text.slice(from, start)}${shown}`;
    from = end;
  }
  return result + text.slice(from);
}

const SAID: Record<LinearRelationKind, string> = {
  blockedBy: "Blocked by",
  blocks: "Blocks",
  partOf: "Part of",
  has: "Contains",
  duplicateOf: "Duplicate of",
  duplicatedBy: "Duplicated by",
  related: "Related to",
};

/**
 * What Linear keeps beside a ticket's text and the text doesn't name: its links, which is how a
 * pull request is found, and the tickets it hangs together with.
 */
export function besideOf(ticket: LinearTicket): LinearTicket["comments"] {
  // Whole addresses, as the tracker finds a pull request by: `/pull/45` doesn't name `/pull/4`.
  const said = new Set(
    [ticket.body, ...ticket.comments.map((comment) => comment.body)].flatMap(
      (text) => text.match(WEB_URL) ?? [],
    ),
  );
  const lines = [
    ...ticket.links
      .filter((link) => !said.has(link.url))
      .map((link) => {
        const title = link.title
          .replace(/\s+/g, " ")
          .replace(/[[\]\\]/g, "\\$&")
          .trim();
        return title === "" ? link.url : `[${title}](${link.url})`;
      }),
    ...ticket.relations.map((relation) => `${SAID[relation.kind]} ${relation.key}`),
  ];
  if (lines.length === 0) return [];
  return [
    {
      body: `Linked in Linear:\n\n${lines.map((line) => `- ${line}`).join("\n")}`,
      by: { kind: "linear-app", name: "Linear", ref: null },
      createdAt: ticket.updatedAt,
    },
  ];
}

/** Everything of a ticket that comes over, so a second look sees what changed in Linear since. */
export const contentOf = (ticket: LinearTicket) =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        ticket.key,
        ticket.formerKeys,
        ticket.title,
        ticket.body,
        ticket.state,
        ticket.labels,
        ticket.by,
        ticket.createdAt,
        ticket.closedAt,
        ticket.comments,
        ticket.history,
        ticket.links,
        ticket.relations,
      ]),
    )
    .digest("hex");

/** A file's name of at most 200 characters, without half of one that the cut goes through. */
const nameOf = (text: string) =>
  text
    .replace(/[/\\\p{Cc}]/gu, " ")
    .slice(0, 200)
    .replace(/\p{Cs}/gu, "")
    .trim();

/** The files a ticket's text shows, with what the text calls each. */
export function filesOf(texts: ReadonlyArray<string>, isFile: (address: string) => boolean) {
  const files = new Map<string, string>();
  for (const text of texts) {
    for (const { label, address } of addressesIn(text)) {
      if (!isFile(address) || files.has(address)) continue;
      const last = new URL(address).pathname.split("/").at(-1) ?? "";
      files.set(address, nameOf(label ?? "") || nameOf(last) || "file");
    }
  }
  return files;
}
