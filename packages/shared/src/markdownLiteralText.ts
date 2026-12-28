import type { Nodes } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { ascendingRangeLookup, type MarkdownRange } from "./markdownRanges.ts";

const processor = unified().use(remarkParse).use(remarkGfm);

const LITERAL = new Set<Nodes["type"]>([
  "code",
  "inlineCode",
  "html",
  "definition",
  "image",
  "imageReference",
  "linkReference",
]);

/**
 * Whether an offset is where the text can't take a link of its own: in code, a tag, a definition, a
 * picture or a link, but for one the apps make of a bare address. Ask in ascending order.
 */
export function literalTextLookup(text: string): (offset: number) => boolean {
  const ranges: MarkdownRange[] = [];
  const visit = (node: Nodes) => {
    const [start, end] = [node.position?.start.offset, node.position?.end.offset];
    if (
      start !== undefined &&
      end !== undefined &&
      (LITERAL.has(node.type) || (node.type === "link" && "[<".includes(text[start]!)))
    ) {
      ranges.push([start, end]);
    } else if ("children" in node) node.children.forEach(visit);
  };
  visit(processor.parse(text));
  return ascendingRangeLookup(ranges);
}
