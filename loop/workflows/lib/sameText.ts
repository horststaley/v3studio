// Whether a ticket reads as the owner saw it, though its tracker keeps Markdown in its own way.

const FENCE = /^\s*(`{3,}(?!.*`)|~{3,})/;
/** A line drawn across the page, not a list: `* * *` or `---`. */
const RULE = /^\s*([*-])(?:[ \t]*\1){2,}$/;
const ITEM = /^([ \t]*)(?:[*+-]|\d+[.)])[ \t]+\S/;

const width = (indent: string) => indent.replaceAll("\t", "    ").length;

/**
 * `body` without what a tracker may change: spaces at a line's end, blank lines, and which of
 * `*`, `-` and `+` marks a list. A code block stays as it is, one made by indenting too.
 */
const asSeen = (body: string) => {
  const lines: Array<string> = [];
  let fence: string | undefined;
  let inList = false;
  for (const raw of body.split("\n")) {
    if (fence !== undefined) {
      lines.push(raw);
      const end = raw.trim();
      if (end.length >= fence.length && end === fence.charAt(0).repeat(end.length)) {
        fence = undefined;
      }
      continue;
    }
    const line = raw.replace(/[ \t\r]+$/, "");
    if (line === "") continue;
    fence = FENCE.exec(line)?.[1];
    const indent = ITEM.exec(line)?.[1];
    // Four spaces in, a line is an item only of a list it is under: else it is code.
    const item = indent !== undefined && !RULE.test(line) && (inList || width(indent) < 4);
    if (item) inList = true;
    else if (/^\S/.test(line)) inList = false;
    // One mark for all three, which no text has.
    lines.push(item ? line.replace(/^([ \t]*)[*+-]/, "$1\0") : line);
  }
  return lines.join("\n");
};

export const sameText = (one: string, other: string) =>
  one === other || asSeen(one) === asSeen(other);
