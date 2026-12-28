import type { Nodes } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

const processor = unified().use(remarkParse).use(remarkGfm);

/** Where in the text each web address starts that is shown as a link though it stands bare. */
export function bareLinkStarts(text: string): ReadonlySet<number> {
  const starts = new Set<number>();
  const visit = (node: Nodes) => {
    const at = node.position?.start.offset;
    if (node.type === "link" && at !== undefined && !"[<".includes(text[at]!)) starts.add(at);
    if ("children" in node) node.children.forEach(visit);
  };
  visit(processor.parse(text));
  return starts;
}
