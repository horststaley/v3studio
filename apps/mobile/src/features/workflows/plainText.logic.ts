// A fenced block, a line's inline code, or a mark of Markdown's emphasis.
const MARKS = /^(`{3,})[^\n`]*\n([\s\S]*?)\n\1[ \t]*$|`([^`\n]+)`|\*\*|__|`/gm;

/**
 * Text without Markdown's marks, which plain text would show as asterisks and backticks. What
 * stands in a code block or in inline code stays as it is: only its fence or backticks go.
 */
export const plain = (text: string) =>
  text.replace(MARKS, (_mark, _fence, block?: string, code?: string) => block ?? code ?? "");
