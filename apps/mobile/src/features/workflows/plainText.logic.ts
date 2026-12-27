const FENCE = /^[ \t]*(`{3,}|~{3,})[^`]*$/;
const HEADING = /^ {0,3}#{1,6}(?=\s|$)[ \t]*/;
// A line's inline code, between two runs of as many backticks; or a mark of Markdown's emphasis.
const MARKS = /(?<!`)(`+)(?!`)(.*?[^`])\1(?!`)|\*\*|__|`/g;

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
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    if (fence !== null) {
      if (closes(line, fence)) fence = null;
      else lines.push(line);
      continue;
    }
    fence = FENCE.exec(line)?.[1] ?? null;
    if (fence !== null) continue;
    lines.push(
      line
        .replace(HEADING, "")
        .replace(MARKS, (_mark, _ticks?: string, code?: string) => code ?? ""),
    );
  }
  return lines.join("\n");
};
