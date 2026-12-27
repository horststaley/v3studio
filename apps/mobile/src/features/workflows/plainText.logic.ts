// Where a line's words start: after its indent, and after the marks of the list items it opens.
// Five spaces or more after a mark are one space and indented code.
const START = /^([ \t]*)((?:(?:[-*+]|\d{1,9}[.)])(?:[ \t]{1,4}(?![ \t])|[ \t]|(?=\s*$)))*)/;
const DIVIDER = /^[ \t]*([-*])[ \t]*(?:\1[ \t]*){2,}\r?$/;
const FENCE = /^(?:`{3,}(?=[^`]*$)|~{3,})/;
const HEADING = /^#{1,6}(?=[ \t\r]|$)[ \t]*/;
// A line's inline code, between two runs of as many backticks; or a mark of Markdown's emphasis.
const MARKS = /(?<!`)(`+)(?!`)(.*?[^`])\1(?!`)|\*\*|__|`/g;

const width = (space: string) => space.replaceAll("\t", "    ").length;

const closes = (line: string, fence: string) => {
  const mark = line.trim();
  return mark.length >= fence.length && mark === fence.charAt(0).repeat(mark.length);
};

/**
 * Text without Markdown's marks, which plain text would show as number signs, asterisks and
 * backticks. What stands in a code block or in inline code stays as it is: only its fence or
 * backticks go.
 */
export const plain = (text: string) => {
  let fence: string | null = null;
  // The columns where the words of the open list items start. A fence or a heading stands at most
  // three past the innermost it's in; further in, it's indented code.
  let items: number[] = [];
  // Whether the line before is running text, which the next line can go on with.
  let running = false;
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    const [, indent = "", marks = ""] = START.exec(line) ?? [];
    const around = items.filter((column) => column <= width(indent));
    const indented = width(indent) > (around.at(-1) ?? 0) + 3;
    if (fence !== null) {
      if (!indented && closes(line, fence)) fence = null;
      else lines.push(line);
      continue;
    }
    let shown = line;
    const blank = line.trim() === "";
    if (!indented && !blank) {
      const divider = DIVIDER.test(line);
      const item = divider ? "" : marks;
      const words = line.slice(indent.length + item.length);
      const heading = HEADING.test(words);
      fence = FENCE.exec(words)?.[0] ?? null;
      // Words that go on with an item's stay in it, however little they're indented.
      if (item || !running || divider || heading || fence !== null) items = around;
      if (item) items.push(width(indent + item));
      running = !divider && !heading && fence === null;
      if (fence !== null) {
        if (item) lines.push((indent + item).trimEnd());
        continue;
      }
      if (heading) shown = (item && indent + item) + words.replace(HEADING, "");
    }
    if (blank) running = false;
    lines.push(shown.replace(MARKS, (_mark, _ticks?: string, code?: string) => code ?? ""));
  }
  return lines.join("\n");
};
