// Whether a ticket reads as the owner saw it, though its tracker keeps Markdown in its own way.

const FENCE = /^(`{3,}(?!.*`)|~{3,})/;
/** A line drawn across the page, not a list: `* * *` or `---`. */
const RULE = /^([*-])(?:[ \t]*\1){2,}$/;
const ITEM = /^([*+-]|\d{1,9}[.)])([ \t]+|$)/;
/** A line that starts as HTML does, whose text Markdown may leave as it is written. */
const HTML = /^[\s>*+\-\d.)]*<(?:[a-z][a-z\d-]*(?:[\s/>]|$)|[!?/])/im;

/** The column `space` ends at when it starts at column `from`: a tab goes to the next fourth. */
const column = (space: string, from: number) =>
  [...space].reduce((at, char) => (char === "\t" ? at + 4 - (at % 4) : at + 1), from);

/**
 * `body` without what a tracker may change: spaces at a line's end, blank lines, and which of
 * `*`, `-` and `+` marks a list. A code block stays as it is, also in a list or by indenting.
 * Undefined when it can't be told what is code.
 */
const asSeen = (body: string) => {
  const lines: Array<string> = [];
  /** Blank lines since a line of code, which are the code's own if more of it follows. */
  let gap: Array<string> = [];
  /** The column the text of each list item the last line was in starts at, outermost first. */
  let items: ReadonlyArray<number> = [];
  let fence: { readonly mark: string; readonly under: number } | undefined;
  let last: "blank" | "text" | "code" | "mark" = "blank";
  for (const raw of body.split("\n")) {
    const text = raw.trimStart();
    const at = column(raw.slice(0, raw.length - text.length), 0);
    const said = text.trimEnd();
    // A line further out than the list item a code block is in ends both.
    if (fence !== undefined && (said === "" || at >= fence.under)) {
      lines.push(raw);
      const { mark, under } = fence;
      const ends = said.length >= mark.length && said === mark.charAt(0).repeat(said.length);
      if (ends && at - under < 4) fence = undefined;
      continue;
    }
    fence = undefined;
    if (said === "") {
      // A mark alone has no text once a blank line follows it.
      if (last === "mark") items = items.slice(0, -1);
      if (last === "code") gap.push(raw);
      else last = "blank";
      continue;
    }
    const inside = items.filter((start) => start <= at);
    let under = inside.at(-1) ?? 0;
    // Four further in than the item it is under, a line is code, or goes on with a paragraph.
    const code = at - under >= 4;
    let next = code || RULE.test(said) ? null : ITEM.exec(said);
    const alone = next?.[2] === "";
    if (
      // Which of the two, and so whether a code block starts here, depends on the lines above.
      (code && FENCE.test(said)) ||
      // Right under text, a mark alone makes a heading; under code, readers differ.
      (alone && (last === "code" || (last === "text" && inside.length === items.length)))
    ) {
      return undefined;
    }
    if (code) lines.push(...gap);
    gap = [];
    const line = code ? raw : raw.replace(/[ \t\r]+$/, "");
    // One mark for all three, which no line can hold.
    lines.push(next === null || /^\d/.test(said) ? line : line.replace(/[*+-]/, "\n"));
    items = inside;
    last = code ? "code" : alone ? "mark" : "text";
    let rest = said;
    // An item's text can start with an item of its own, as in `- - a`.
    while (next !== null) {
      const [whole, mark = "", gap = ""] = next;
      const from = (rest === said ? at : under) + mark.length;
      const wide = column(gap, from) - from;
      // Past four spaces, its text is code that starts one after the mark.
      under = from + (wide < 1 || wide > 4 ? 1 : wide);
      items = [...items, under];
      rest = rest.slice(whole.length);
      if (wide > 4) last = "code";
      next = wide > 4 || RULE.test(rest) ? null : ITEM.exec(rest);
    }
    const mark = last === "code" ? undefined : FENCE.exec(rest)?.[1];
    if (mark !== undefined) {
      fence = { mark, under };
      last = "blank";
    }
  }
  return JSON.stringify(lines);
};

export const sameText = (one: string, other: string) => {
  if (one === other) return true;
  if (HTML.test(one) || HTML.test(other)) return false;
  const seen = asSeen(one);
  return seen !== undefined && seen === asSeen(other);
};
