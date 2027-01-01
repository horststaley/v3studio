// Which function a line of C, C++, Rust or Verilog is in, by its braces or its `end…` words. It knows
// no macro and no type, so it is a best effort: what it can't tell has no name, rather than a wrong one.

/** What is no code: comments, and what is in quotes. */
const NO_CODE =
  /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|\b[bc]?r(#*)"[\s\S]*?"\1|\bR"([^\s(]*)\([\s\S]*?\)\2"|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[^\n']+|\\'|[^\\'\n])'/g;
const bare = (text: string) => text.replace(NO_CODE, (found) => found.replace(/[^\n]/g, " "));

/**
 * C without its preprocessor's lines, and with one branch of each condition of its: the one line `wanted`
 * is in, else the first that isn't `#if 0`. Two of them can each begin the same function.
 */
const unconditioned = (code: string, wanted: number) => {
  const open: Array<{ readonly condition: number; branch: number }> = [];
  const taken: Array<number> = [];
  let goesOn = false;
  const lines = code.split("\n").map((line, at) => {
    const word = /^\s*#\s*(\w+)/.exec(line)?.[1];
    const directive = word !== undefined || goesOn;
    goesOn = directive && line.trimEnd().endsWith("\\");
    const last = open.at(-1);
    if (word?.startsWith("if")) {
      open.push({ condition: taken.length, branch: 0 });
      taken.push(/^\s*#\s*if\s+0\s*$/.test(line) ? 1 : 0);
    } else if (word?.startsWith("el") && last !== undefined) last.branch++;
    else if (word === "endif") open.pop();
    if (at + 1 === wanted) for (const { condition, branch } of open) taken[condition] = branch;
    return { text: directive ? "" : line, within: open.map((one) => ({ ...one })) };
  });
  return lines
    .map(({ text, within }) =>
      within.every(({ condition, branch }) => taken[condition] === branch) ? text : "",
    )
    .join("\n");
};

interface Named {
  readonly name: string;
  readonly from: number;
  to: number;
}

/** The functions of code in braces. `nameOf` tells one by what stands before its brace. */
const braced = (code: string, nameOf: (header: string) => string | null, nests: boolean) => {
  const found: Array<Named> = [];
  const open: Array<{ readonly named: Named | undefined; readonly brackets: number }> = [];
  let brackets = 0;
  let start = 0;
  let line = 1;
  for (let at = 0; at < code.length; at++) {
    const char = code[at]!;
    if (char === "\n") line++;
    else if (char === "(" || char === "[") brackets++;
    else if (char === ")" || char === "]") brackets = Math.max(0, brackets - 1);
    else if (char === ";" && brackets === 0) start = at + 1;
    else if (char === "{") {
      const header = code.slice(start, at).trimStart();
      // In brackets it is an argument, as a closure is.
      const inner = brackets > 0 || (!nests && open.some(({ named }) => named !== undefined));
      const name = inner ? null : nameOf(header);
      const named =
        name === null
          ? undefined
          : { name, from: line - header.split("\n").length + 1, to: Number.POSITIVE_INFINITY };
      if (named !== undefined) found.push(named);
      open.push({ named, brackets });
      brackets = 0;
      start = at + 1;
    } else if (char === "}") {
      const last = open.pop();
      if (last?.named !== undefined) last.named.to = line;
      brackets = last?.brackets ?? 0;
      start = at + 1;
    }
  }
  return found;
};

const inRust = (header: string) => /\bfn\s+([A-Za-z_]\w*)/.exec(header)?.[1] ?? null;

/** What is in brackets, up to three deep. */
const BRACKETS = String.raw`\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)`;
const SPECIFIER = new RegExp(
  String.raw`\b(?:alignas|decltype|noexcept|requires|throw|__attribute__|__declspec)\s*${BRACKETS}`,
  "g",
);
const LEADING = /^(?:\s+|(?:public|private|protected)\s*:|\[\[[^\]]*\]\]|template\s*<[^()]*>)+/;
const NO_FUNCTION =
  /^(?:if|else|for|while|switch|do|try|catch|return|case|default|namespace|enum|class|co_\w+)\b|^(?:struct|union)\b[^:()]*:(?!:)/;
const inC = (header: string) => {
  const given = header
    .replace(SPECIFIER, " ")
    .replace(LEADING, "")
    .replaceAll(new RegExp(BRACKETS, "g"), "()");
  // Not what follows it: a type after an arrow, or what a constructor sets.
  const own = given.replace(/->[\s\S]*$/, "").replace(/(\)[\w\s&]*):(?!:)[\s\S]*$/, "$1");
  if (NO_FUNCTION.test(own)) return null;
  // The last one, as a macro can stand before it.
  const found = /(operator\s*(?:\(\)|[^\s\w()]+|[\w\s:*&<>]+?)|~?[A-Za-z_]\w*)\s*\(\)[^()]*$/.exec(
    own,
  );
  const before = own.slice(0, found?.index);
  return found === null || !/^(?:[A-Za-z_][\w\s*&:<>,()]*)?$/.test(before)
    ? null
    : found[1]!.replace(/\s+/g, " ");
};

/** The modules, tasks and functions of Verilog. */
const inVerilog = (code: string) => {
  const found: Array<Named> = [];
  const open: Array<{ readonly kind: string; readonly named: Named }> = [];
  for (const { 1: end, 2: kind = "", index } of code.matchAll(
    /\b(end)?(module|task|function)\b/g,
  )) {
    const line = code.slice(0, index).split("\n").length;
    if (end !== undefined) {
      const at = open.findLastIndex((one) => one.kind === kind);
      for (const { named } of at === -1 ? [] : open.splice(at)) named.to = line;
      continue;
    }
    // One declared for elsewhere has no end.
    if (/\b(?:extern|import|pure)\b[^;]*$/.test(code.slice(0, index))) continue;
    const header = code.slice(index + kind.length);
    const name = (
      kind === "module"
        ? /^\s+(?:(?:automatic|static)\s+)?([A-Za-z_]\w*)/
        : /^[^(;]*?([A-Za-z_]\w*)\s*[(;]/
    ).exec(header)?.[1];
    if (name === undefined) continue;
    const named = { name, from: line, to: Number.POSITIVE_INFINITY };
    found.push(named);
    open.push({ kind, named });
  }
  return found;
};

/** The name of the function that line `line` of `file` is in, or null where none is known. */
export const functionAt = (file: string, text: string, line: number): string | null => {
  const code = bare(text);
  const functions = /\.rs$/i.test(file)
    ? braced(code, inRust, true)
    : /\.s?vh?$/i.test(file)
      ? inVerilog(code)
      : braced(unconditioned(code, line), inC, false);
  return functions.findLast(({ from, to }) => from <= line && line <= to)?.name ?? null;
};
