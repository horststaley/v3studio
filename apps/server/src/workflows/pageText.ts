import { type Token, Tokenizer, TokenizerMode } from "parse5";

/** Elements whose text starts and ends on lines of its own. */
const BLOCKS: ReadonlySet<string> = new Set(
  (
    "address article aside blockquote body caption dd details dialog div dl dt fieldset figcaption " +
    "figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol option p pre section summary " +
    "table tbody tfoot thead title tr ul"
  ).split(" "),
);
/** Elements set apart by an empty line. */
const APART: ReadonlySet<string> = new Set(
  "blockquote dl h1 h2 h3 h4 h5 h6 ol p pre table title ul".split(" "),
);
/** Elements that hold no text for a reader, and may hold elements of their own. */
const UNREAD: ReadonlySet<string> = new Set(["svg", "template"]);
/** Elements whose content is no markup, and none of a page's text. */
const RAW: ReadonlySet<string> = new Set(["iframe", "noembed", "noframes", "style"]);

/** Keeps no attributes: parse5 compares each with every one before it, which many in a tag make slow. */
class TextTokenizer extends Tokenizer {
  protected override _leaveAttrName(): void {}
}

/**
 * The text of an HTML page, at most `limit` characters, with its lines, lists, table cells and
 * headings kept apart. It reads the page's tokens in one pass and builds no tree, whose rules for
 * broken markup can take a hostile page minutes.
 */
export const pageText = (
  html: string,
  limit: number,
): { readonly text: string; readonly cut: boolean } => {
  let text = "";
  /** What stands between the text so far and what comes next: 0 nothing, 1 a space, 2 a line, 3 an empty line. */
  let gap = 0;
  let mark = "";
  let pre = 0;
  let raw = false;
  let unread: { readonly name: string; depth: number } | undefined;

  const part = (least: number) => {
    gap = Math.max(gap, least);
  };
  const write = (chars: string) => {
    if (raw || unread !== undefined || text.length > limit) return;
    if (text !== "") text += ["", " ", "\n", "\n\n"][gap]!;
    text += mark + chars;
    gap = 0;
    mark = "";
  };
  const edge = (name: string) => {
    if (BLOCKS.has(name)) part(APART.has(name) ? 3 : 2);
  };

  const tokenizer = new TextTokenizer(
    {},
    {
      onComment: () => {},
      onDoctype: () => {},
      onEof: () => {},
      onNullCharacter: () => {},
      onCharacter: ({ chars }: Token.CharacterToken) => write(chars),
      onWhitespaceCharacter: ({ chars }: Token.CharacterToken) => {
        if (pre === 0) part(1);
        // The line end right after `<pre>` is not part of its text.
        else write(gap === 3 && chars.startsWith("\n") ? chars.slice(1) : chars);
      },
      onStartTag: ({ tagName, selfClosing }: Token.TagToken) => {
        if ((tagName === "script" || RAW.has(tagName)) && !(unread !== undefined && selfClosing)) {
          raw = true;
          tokenizer.state =
            tagName === "script" ? TokenizerMode.SCRIPT_DATA : TokenizerMode.RAWTEXT;
          return;
        }
        if (unread !== undefined) {
          if (tagName === unread.name && !selfClosing) unread.depth++;
          return;
        }
        if (UNREAD.has(tagName)) {
          if (!selfClosing) unread = { name: tagName, depth: 1 };
          return;
        }
        if (tagName === "title" || tagName === "textarea") tokenizer.state = TokenizerMode.RCDATA;
        edge(tagName);
        if (tagName === "br") part(2);
        else if (tagName === "pre") pre++;
        else if (tagName === "li") mark = "- ";
        else if (tagName === "td" || tagName === "th") {
          if (gap < 2) {
            gap = 0;
            mark = " | ";
          }
        } else if (/^h[1-6]$/.test(tagName)) mark = `${"#".repeat(Number(tagName[1]))} `;
      },
      onEndTag: ({ tagName }: Token.TagToken) => {
        raw = false;
        if (unread !== undefined) {
          if (tagName === unread.name && --unread.depth === 0) unread = undefined;
          return;
        }
        if (tagName === "pre" && pre > 0) pre--;
        if (BLOCKS.has(tagName)) mark = "";
        edge(tagName);
      },
    },
  );
  tokenizer.write(html, true);
  return {
    text: text
      .slice(0, limit)
      .replace(/\n{3,}/g, "\n\n")
      .trimEnd(),
    cut: text.length > limit,
  };
};
