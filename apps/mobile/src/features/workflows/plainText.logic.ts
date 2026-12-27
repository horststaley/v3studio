// A fenced block, which a fence as long or longer closes; a line's inline code, between two runs of
// as many backticks; or a mark of a heading or of Markdown's emphasis.
const MARKS =
  /^(`{3,})[^\n`]*\n([\s\S]*?)\n\1`*[ \t]*$|(?<!`)(`+)(?!`)([^\n]*?[^\n`])\3(?!`)|^ {0,3}#{1,6}(?:[ \t]+|(?=\r?$))|\*\*|__|`/gm;

/**
 * Text without Markdown's marks, which plain text would show as number signs, asterisks and
 * backticks. What stands in a code block or in inline code stays as it is: only its fence or
 * backticks go.
 */
export const plain = (text: string) =>
  text.replace(
    MARKS,
    (_mark, _fence, block?: string, _ticks?: string, code?: string) => block ?? code ?? "",
  );
