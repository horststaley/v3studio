// Where a line's words start: after its indent, and after the marks of the list items it opens.
const START = /^([ \t]*)((?:(?:[-*+]|\d{1,9}[.)])(?:[ \t]{1,4}|(?=\s*$)))*)/;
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
  // The column where the current list item's words start. A fence or a heading stands at most three
  // past it; further in, it's indented code.
  let column = 0;
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    const [start = "", indent = "", item = ""] = START.exec(line) ?? [];
    const indented = width(indent) > column + 3;
    if (fence !== null) {
      if (!indented && closes(line, fence)) fence = null;
      else lines.push(line);
      continue;
    }
    let shown = line;
    if (!indented && line.trim() !== "") {
      column = item ? width(start) : Math.min(column, width(indent));
      const words = line.slice(start.length);
      fence = FENCE.exec(words)?.[0] ?? null;
      if (fence !== null) {
        if (item) lines.push(start.trimEnd());
        continue;
      }
      if (HEADING.test(words)) shown = (item && start) + words.replace(HEADING, "");
    }
    lines.push(shown.replace(MARKS, (_mark, _ticks?: string, code?: string) => code ?? ""));
  }
  return lines.join("\n");
};
