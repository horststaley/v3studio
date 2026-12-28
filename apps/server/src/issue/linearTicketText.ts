// oxlint-disable effecttsgo/node-builtin-import -- plain functions over one ticket's text, with a hash
import * as NodeCrypto from "node:crypto";
import { SCRIPT_PUNCTUATION } from "@t3tools/shared/markdownLinks";
import { literalTextLookup } from "@t3tools/shared/markdownLiteralText";
import { type TicketFile, ticketFileUrl } from "@t3tools/shared/ticketFiles";
import type { LinearRelationKind, LinearTicket } from "@t3tools/issue-tracker-linear/server/import";

import { WEB_URL } from "./BuiltInIssueTracker.ts";

/** Some of an address: brackets are part of it in pairs, also up to three pairs in one another. */
const inPairs = (character: string, pairs: ReadonlyArray<readonly [string, string]>) => {
  let some = character;
  for (let depth = 0; depth < 3; depth++) {
    const within = pairs.map(([open, close]) => `${open}(?:${some})*${close}`);
    some = [character, ...within].join("|");
  }
  return `https?:\\/\\/(?:${some})+`;
};
const ROUND = ["\\(", "\\)"] as const;
// Not where a Markdown link begins.
const SQUARE = ["\\[", "\\](?!\\()"] as const;
// A link's address also has brackets that are escaped.
const LINKED = inPairs(/\\[!-/:-@[-`{-~]|[^\s<>()\\]/.source, [ROUND]);
const bare = (character: string) => inPairs(character, [ROUND, SQUARE]);
const BARE = /[^\s<>()"'`[\]\\]/.source;

/**
 * A web address in ticket text: where a link or picture leads, with the words shown for it, or one
 * standing bare. Full-width marks end a bare one that is ASCII up to there, as in the apps.
 */
const ADDRESS = new RegExp(
  `(?:\\[([^\\]\\n]*))?\\]\\((${LINKED})|(${bare(`(?=[!-~])${BARE}`)}(?=${SCRIPT_PUNCTUATION.source})|${bare(BARE)})`,
  "gu",
);

/** A sentence's or emphasis' marks after a bare address aren't part of it. */
const addressOf = (linked: string | undefined, bare: string | undefined) =>
  linked?.replace(/\\([!-/:-@[-`{-~])/g, "$1") ?? bare!.replace(/[.,;:!?*_~]+$/, "");

const addressesIn = (text: string) =>
  [...text.matchAll(ADDRESS)].map(([, label, linked, bare]) => ({
    label,
    address: addressOf(linked, bare),
  }));

/** The text with each address of a file that was copied leading to the copy. */
export function withFiles(text: string, files: ReadonlyMap<string, TicketFile>) {
  if (files.size === 0) return text;
  const isLiteral = literalTextLookup(text);
  return text.replace(
    ADDRESS,
    (whole, _label, linked: string | undefined, bare: string | undefined, at: number) => {
      const address = addressOf(linked, bare);
      const file = files.get(address);
      if (file === undefined) return whole;
      const url = ticketFileUrl(file);
      if (linked !== undefined) return `${whole.slice(0, -linked.length)}${url}`;
      // The apps make a link of a bare web address, but not of the server's own.
      const shown = isLiteral(at)
        ? url
        : `[${file.fileName.replace(/[&*<[\\\]_`~]/g, "\\$&")}](${url})`;
      return `${shown}${bare!.slice(address.length)}`;
    },
  );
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
