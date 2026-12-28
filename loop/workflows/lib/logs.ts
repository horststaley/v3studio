// The end of a failed CI job's log, as a fix step's brief quotes it. A pull request's own code
// can print anything into it, so it is cleaned and cut here, and only ever quoted.
import * as NodeUtil from "node:util";

import { scrub, sendable } from "./proof.ts";

/** How much of a log's end is read, before what looks like a secret is taken out and it is cut. */
export const LOG_READ_BYTES = 64 * 1024;
/** The most characters a brief gets of one job's log, and of all of them. */
export const LOG_LIMIT = 10_000;
export const LOGS_LIMIT = 60_000;

/** Each job's share of `LOGS_LIMIT` when `jobs` of them failed. */
export const logShare = (jobs: number) => Math.min(LOG_LIMIT, Math.floor(LOGS_LIMIT / jobs));

const BASE64 = /[A-Za-z0-9+/]{41,}/g;
/** `text` without each line that has long base64 and no other letter or digit: most likely a key's. */
const dropBase64 = (text: string) =>
  text.replace(/^.+$/gm, (line) => {
    const rest = line.replace(BASE64, "");
    return rest === line || /[A-Za-z0-9]/.test(rest) ? line : "[removed]";
  });

// The rest of a key whose first line was before what was read.
const KEY_END = /^[\s\S]*?-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/;

// Shapes a log prints that a file sent to Aristotle isn't refused for. Each repeat is bounded, so
// no log can make one slow.
const PRINTED: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(npm_|pypi-|hf_|lin_api_|lin_oauth_)[A-Za-z0-9_-]{20,}/g, "[removed]"],
  [/(\bauthorization["']?[ \t]{0,4}[:=][ \t]{0,4})[^\r\n]+/gi, "$1[removed]"],
  [/(\b(?:bearer|basic)[ \t]{1,4})[A-Za-z0-9._~+/=-]{16,}/gi, "$1[removed]"],
  [/(:\/\/)[^\s/@:]{0,200}:[^\s/@]{1,500}@/g, "$1[removed]@"],
  // A value of 12 characters or more with a digit, so a type or a name in an error stays.
  [
    /((?:password|passwd|secret|token|credential|(?:api|access|private|secret)[_-]?key)s?["']?[ \t]{0,4}[:=][ \t]{0,4}["']?)(?=[^\s"',;]{0,200}\d)[^\s"',;]{12,}/gi,
    "$1[removed]",
  ],
  // One set as a variable, such as `DB_PASSWORD=…`, needs no digit.
  [
    /(\b[A-Z0-9_]{0,60}(?:PASSWORD|PASSWD|SECRET|TOKEN|CREDENTIALS?|(?:_|API|ACCESS|PRIVATE|SECRET)KEY)=["']?)[^\s"',;]{12,}/g,
    "$1[removed]",
  ],
];

/**
 * The last `limit` characters of `read`, a job's log's end, from a line's start, without colours,
 * times and, as a best effort, secrets: GitHub's own masking is the real guard. `whole` says nothing
 * came before `read`; `cut`, whether something was left out. The line `read` starts in the middle
 * of goes, since a secret without its start isn't known as one: `end` is empty if it is the only one.
 */
export const logEnd = (read: string, whole: boolean, limit: number) => {
  const from = whole ? 0 : read.indexOf("\n") + 1 || read.length;
  // Cleaned before it is looked through and looked through before it is cut, so neither a colour
  // nor the cut can split a secret past the patterns.
  const lines = NodeUtil.stripVTControlCharacters(read.slice(from))
    .replace(/\r\n?/g, "\n")
    .replace(/^\ufeff?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+Z ?/gm, "");
  // Before `scrub`, which could take a secret's shape out of such a line and leave the rest.
  const scrubbed = scrub(dropBase64(sendable(lines)));
  const clean = PRINTED.reduce(
    (left, [pattern, by]) => left.replace(pattern, by),
    whole ? scrubbed : scrubbed.replace(KEY_END, "[removed]"),
  ).trimEnd();
  if (clean.length <= limit) return { end: clean, cut: !whole };
  const last = clean.slice(-limit).replace(/^[\udc00-\udfff]/, "");
  const line = last.indexOf("\n");
  // A last line longer than half of it is kept from its middle.
  return { end: line !== -1 && line < limit / 2 ? last.slice(line + 1) : last, cut: true };
};
