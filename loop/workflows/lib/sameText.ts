// Whether a ticket reads as the owner saw it, though its tracker keeps Markdown in its own way.

const FENCE = /^(`{3,}(?!.*`)|~{3,})/;
/** A line drawn across the page, not a list: `* * *` or `---`. */
const RULE = /^([*-])(?:[ \t]*\1){2,}$/;
const ITEM = /^([*+-]|\d{1,9}[.)])([ \t]+|$)/;
/** A line that starts as HTML does, whose text Markdown may leave as it is written. */
const HTML = /^[\s>*+\-\d.)]*<(?:[a-z][a-z\d-]*(?:[\s/>]|$)|[!?/])/im;

/** A line that says where a link goes, `[a]: b`, below which text doesn't go on as elsewhere. */
const LINK = /^[\s>*+\-\d.)]*\[(?:[^\\\]]|\\[^])+\]:/m;

/** A line that quotes, also in a list. */
const QUOTE = /^[ \t]*(?:(?:[*+-]|\d{1,9}[.)])[ \t]+)*>/;
/** One that quotes what may be code, whose lines `asSeen` doesn't follow into the quote. */
const QUOTED_CODE = new RegExp(
  `${QUOTE.source}.*(?:\`{3}|~{3}|(?: {5}|\\t)[ \\t]*[^ \\t\\r\\n])`,
  "m",
);

/** A line that makes a heading of the text right above it, and is text itself under a blank line. */
const UNDERLINE = /^[ \t]*(?:(?:[*+-]|\d{1,9}[.)])[ \t]+)*(?:=+|--)[ \t]*(?:\r|$)/m;

/** The line under a table's head: a blank line that comes or goes makes or ends the table. */
const TABLE = /^(?=.*[|:])(?=.*-)(?:[ \t>*+\-|:]|\d{1,9}[.)])+$/m;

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
  /** Where the text starts of an item that a line further out may go on with. */
  let open: number | undefined;
  /** Where the text of an item would start whose mark stands alone above a blank line. */
  let left: number | undefined;
  /** The column the text of each list item the last line was in starts at, outermost first. */
  let items: ReadonlyArray<number> = [];
  let fence: { readonly mark: string; readonly under: number } | undefined;
  let last: "blank" | "text" | "code" | "mark" = "blank";
  /** Whether the last line quotes, or goes on right below one that does. */
  let quoted = false;
  for (const raw of body.split(/\r\n?|\n/)) {
    // Only what Markdown takes for space: it leaves others, as a no-break space, in the text.
    const text = raw.replace(/^[ \t]+/, "");
    const at = column(raw.slice(0, raw.length - text.length), 0);
    const said = text.replace(/[ \t]+$/, "");
    // A line further out than the list item a code block is in ends both.
    if (fence !== undefined && (said === "" || at >= fence.under)) {
      const { mark, under } = fence;
      const ends =
        at - under < 4 && said.length >= mark.length && said === mark.charAt(0).repeat(said.length);
      lines.push(ends ? raw.replace(/[ \t]+$/, "") : raw);
      if (ends) fence = undefined;
      continue;
    }
    fence = undefined;
    if (said === "") {
      // A mark alone has no text once a blank line follows it.
      if (last === "mark") {
        left = items.at(-1);
        items = items.slice(0, -1);
      }
      if (last !== "code") last = "blank";
      else {
        gap.push(raw);
        // As deep as the code, some readers keep it as a line of the code, also at its end.
        if (at - (items.at(-1) ?? 0) >= 4) lines.push(...gap.splice(0));
      }
      continue;
    }
    const inside = items.filter((start) => start <= at);
    let under = inside.at(-1) ?? 0;
    // Four further in than the item it is under, a line is code, or goes on with a paragraph.
    const code = at - under >= 4;
    let next = code || RULE.test(said) ? null : ITEM.exec(said);
    const alone = next?.[2] === "";
    if (next === null && last !== "blank" && inside.length < items.length) {
      open = items[inside.length];
    }
    if (
      // Whether that item goes on here depends on a blank line above.
      (open !== undefined && (code || at >= open)) ||
      // Which of the two, and so whether a code block starts here, depends on the lines above.
      (code && FENCE.test(said)) ||
      // Right under a line, a list that starts at another number than 1 may be that line's next.
      (next !== null &&
        last !== "blank" &&
        inside.length === items.length &&
        /^(?!1[.)])\d/.test(said)) ||
      // Right under text, a mark alone makes a heading; under code, readers differ.
      (alone && (last === "code" || (last === "text" && inside.length === items.length)))
    ) {
      return undefined;
    }
    if (next !== null || last === "blank") open = undefined;
    const quote = QUOTE.test(raw);
    const apart = last === "blank" || gap.length > 0;
    if (code && last === "code") lines.push(...gap);
    // The blank line above decides here whether this one is code, or in the item over it, or
    // what a quote beside it reads as.
    else if (
      (last === "blank" && code) ||
      (apart && (quote || quoted)) ||
      (left !== undefined && at >= left)
    ) {
      lines.push("");
    }
    quoted = quote || (quoted && !apart);
    gap = [];
    left = undefined;
    items = inside;
    last = code ? "code" : alone ? "mark" : "text";
    let rest = said;
    let line = raw;
    // An item's text can start with an item of its own, as in `- - a`.
    while (next !== null) {
      const [whole, mark = "", gap = ""] = next;
      // One mark for all three, which no line can hold.
      if (!/^\d/.test(mark)) {
        const before = raw.length - text.length + said.length - rest.length;
        line = `${line.slice(0, before)}\n${line.slice(before + 1)}`;
      }
      const from = (rest === said ? at : under) + mark.length;
      const wide = column(gap, from) - from;
      // Past four spaces, its text is code that starts one after the mark.
      under = from + (wide < 1 || wide > 4 ? 1 : wide);
      items = [...items, under];
      rest = rest.slice(whole.length);
      // An item with no text in another one's line, as `- -`: readers differ on what follows.
      if (rest === "" && whole.length < said.length) return undefined;
      if (wide > 4) last = "code";
      next = wide > 4 || RULE.test(rest) ? null : ITEM.exec(rest);
      // One that starts at another number than 1 may be text here too, as right under a line.
      if (next !== null && /^(?!1[.)])\d/.test(rest)) return undefined;
    }
    lines.push(last === "code" ? line : line.replace(/[ \t]+$/, ""));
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
  const unsure = [HTML, LINK, QUOTED_CODE, TABLE, UNDERLINE];
  if ([one, other].some((text) => unsure.some((sign) => sign.test(text)))) return false;
  const seen = asSeen(one);
  return seen !== undefined && seen === asSeen(other);
};
