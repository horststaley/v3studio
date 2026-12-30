// What a phone shows on a signed question, and the bytes its key signs for an answer: exactly the
// texts shown. The loop's warden builds the same bytes from the question it reads
// (`loop/warden/src/signed.rs`); `loop/warden/tests/signed-yes.json` holds both to one format.
import type { WorkflowQuestion } from "@t3tools/contracts/workflow";
import * as DateTime from "effect/DateTime";

/** A part of a body as the phone draws it: a line of words, or what a fenced block holds. */
export interface SignedBlock {
  readonly kind: "words" | "code";
  readonly text: string;
}

/** Everything a signed question shows and its answer signs. Drawn and signed from this alone. */
export interface SignedQuestion {
  readonly server: string;
  readonly run: string;
  readonly question: string;
  readonly asking: string;
  readonly title: string;
  readonly body: string;
  /** `body`, whole, as it is drawn. */
  readonly blocks: ReadonlyArray<SignedBlock>;
  readonly choices: ReadonlyArray<{ readonly value: string; readonly description: string }>;
}

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)[key]
    : undefined;

/** One line of plain signs, which a text on the phone shows as they are. */
const isLine = (text: string) => /^[\x21-\x7e]+(?: [\x21-\x7e]+)*$/.test(text);
/** The warden's rule for words in a body (`line` in `project.rs`): signs no Markdown reads. */
const isWords = (text: string) =>
  /^[A-Za-z0-9./#,():+@='&_-]+(?: [A-Za-z0-9./#,():+@='&_-]+)*$/.test(text) &&
  !/(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])|(?<![A-Za-z0-9._-])\/(?=[^ ])/.test(text);
/** The warden's rule for what a fenced block holds (`fenced` in `project.rs`). */
const isCode = (text: string) =>
  text.trim() !== "" && /^[\t\n\x20-\x7e]*$/.test(text) && !/`|\*\*|__/.test(text);

const OPENS = "```text\n";
const CLOSES = "\n```";

/** The body's blocks, a blank line between two, or null when any of it could show as other text. */
function readBlocks(body: string): ReadonlyArray<SignedBlock> | null {
  const blocks: SignedBlock[] = [];
  for (let at = 0; ;) {
    const code = body.startsWith(OPENS, at);
    const start = code ? at + OPENS.length : at;
    const found = body.indexOf(code ? CLOSES : "\n\n", start);
    if (code && found === -1) return null;
    const end = found === -1 ? body.length : found;
    const text = body.slice(start, end);
    if (!(code ? isCode(text) : isWords(text))) return null;
    blocks.push({ kind: code ? "code" : "words", text });
    at = code ? end + CLOSES.length : end;
    if (at === body.length) return blocks;
    if (!body.startsWith("\n\n", at)) return null;
    at += 2;
  }
}

/**
 * The question as a phone shows and signs it; null when it isn't marked as signed, or holds a
 * text that could show as something else than it is, which nobody can sign.
 */
export function readSignedQuestion(question: WorkflowQuestion): SignedQuestion | null {
  const { request, signed, asking } = question;
  const title = field(request, "title");
  const body = field(field(request, "data"), "body");
  const values = field(request, "choices");
  const details = field(request, "choiceDetails");
  if (signed === undefined || !asking || typeof title !== "string" || typeof body !== "string") {
    return null;
  }
  if (!Array.isArray(values) || values.length === 0) return null;
  const choices = values.map((value: unknown) => {
    const detail = Array.isArray(details)
      ? details.find((one) => field(one, "value") === value)
      : undefined;
    const description = field(detail, "description");
    return { value, description: typeof description === "string" ? description : "" };
  });
  const isShown = (choice: (typeof choices)[number]): choice is SignedQuestion["choices"][number] =>
    typeof choice.value === "string" &&
    isLine(choice.value) &&
    (choice.description === "" || isLine(choice.description));
  const blocks = readBlocks(body);
  if (blocks === null || !isLine(title) || !isLine(signed.server) || !choices.every(isShown)) {
    return null;
  }
  return {
    server: signed.server,
    run: question.runId,
    question: question.name,
    asking,
    title,
    body,
    blocks,
    choices,
  };
}

/** The time that an answer signs, from milliseconds since 1970: whole seconds, in UTC. */
export const signedAtText = (now: number): string =>
  `${DateTime.formatIso(DateTime.makeUnsafe(now)).slice(0, "2026-12-29T10:00:00".length)}Z`;

/**
 * The bytes that sign `choice` at `signedAt`: the format's name, then each text after its length in
 * bytes.
 */
export function signedAnswerBytes(
  question: SignedQuestion,
  choice: string,
  signedAt: string,
): Uint8Array {
  const encoder = new TextEncoder();
  const texts = [
    question.server,
    question.run,
    question.question,
    question.asking,
    choice,
    signedAt,
    question.title,
    question.body,
    ...question.choices.flatMap(({ value, description }) => [value, description]),
  ];
  return encoder.encode(
    `v3studio signed yes 1\n${texts.map((text) => `${encoder.encode(text).length}:${text}\n`).join("")}`,
  );
}

/** What a phone key's code is the start of the SHA-256 of. */
export function phoneKeyCodeBytes(publicKey: Uint8Array): Uint8Array {
  return new Uint8Array([...new TextEncoder().encode("v3studio phone key 1\n"), ...publicKey]);
}

const CODE_SIGNS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** The code people compare a phone's key by: 100 bits, too many to find another key that fits. */
export function phoneKeyCode(digest: Uint8Array): string {
  const bits = Array.from(digest.subarray(0, 13), (byte) => byte.toString(2).padStart(8, "0")).join(
    "",
  );
  const signs = Array.from({ length: 20 }, (_, at) =>
    CODE_SIGNS.charAt(Number.parseInt(bits.slice(at * 5, at * 5 + 5), 2)),
  ).join("");
  return (signs.match(/.{4}/g) ?? []).join("-");
}
