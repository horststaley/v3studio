import { parse, postprocess, preprocess } from "micromark";
import { decodeString } from "micromark-util-decode-string";
import type { TokenType } from "micromark-util-types";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import type { MarkdownRange } from "./markdownRanges.ts";

const extensions = (
  unified().use(remarkParse).use(remarkGfm).freeze().data().micromarkExtensions ?? []
).flat();

const LITERAL = new Set<TokenType>([
  "autolink",
  "codeFenced",
  "codeIndented",
  "codeText",
  "definition",
  "htmlFlow",
  "htmlText",
  "image",
  "link",
]);

export interface MarkdownDestination {
  /** Where the address stands in the text, without the marks around it. */
  readonly range: MarkdownRange;
  /** The address it means, its escapes and character references read. */
  readonly address: string;
  /** Where the words of its link or picture stand, their brackets included. */
  readonly label: MarkdownRange | undefined;
}

/**
 * Where a text's links, pictures, definitions and autolinks lead, the words of its links, and where
 * the text can't take a link of its own: in any of those, in code and in a tag. An address standing
 * bare is in none of them. All are in the order they begin in.
 */
export function markdownLinkParts(text: string) {
  const destinations: MarkdownDestination[] = [];
  const labels: MarkdownRange[] = [];
  const literal: MarkdownRange[] = [];
  const labelEndingAt = new Map<number, MarkdownRange>();
  let resourceStart = -1;
  const events = postprocess(
    parse({ extensions })
      .document()
      .write(preprocess()(text, undefined, true)),
  );
  // micromark leaves a byte order mark out of its offsets.
  const bom = text.startsWith("\uFEFF") ? 1 : 0;
  for (const [kind, token] of events) {
    if (kind !== "enter") continue;
    const range = [token.start.offset + bom, token.end.offset + bom] as const;
    if (LITERAL.has(token.type)) literal.push(range);
    if (token.type === "label") {
      labels.push(range);
      labelEndingAt.set(range[1], range);
    } else if (token.type === "resource") {
      resourceStart = range[0];
    } else if (token.type === "autolinkProtocol") {
      destinations.push({ range, address: text.slice(...range), label: undefined });
    } else if (
      token.type === "resourceDestinationString" ||
      token.type === "definitionDestinationString"
    ) {
      destinations.push({
        range,
        address: decodeString(text.slice(...range)),
        label:
          token.type === "resourceDestinationString" ? labelEndingAt.get(resourceStart) : undefined,
      });
    }
  }
  return { destinations, labels, literal };
}
