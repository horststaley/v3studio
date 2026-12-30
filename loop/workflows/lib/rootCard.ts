// What the owner's Yes to one command as root covers, and the one text that shows it. The warden has
// the same rules in Rust (`loop/warden/src/root.rs`) and takes a Yes only when the card's text is this
// one for its command, to the letter: `loop/warden/tests/root-cards.json` holds both to it.
import * as NodeCrypto from "node:crypto";

import { block, fencedAsWritten, isWord, showsAsWritten, unlike } from "./projectCard.ts";

export interface RootCommand {
  /** What it does and why, in the agent's words. */
  readonly does: string;
  readonly reason: string;
  /** The server it is for, by its host name. */
  readonly machine: string;
  /** The program and its arguments. */
  readonly words: ReadonlyArray<string>;
  /** The files put into the folder it starts in. */
  readonly scripts: ReadonlyArray<{ readonly name: string; readonly text: string }>;
  readonly minutes: number;
}

const MOST = {
  sentence: 300,
  words: 100,
  command: 1000,
  scripts: 5,
  name: 64,
  /** All scripts' texts together. */
  texts: 8000,
  minutes: 240,
} as const;

/** A word as a shell would take it: in single quotes unless every sign in it is a plain one. */
const quoted = (word: string) =>
  /^[A-Za-z0-9./_+:=@%,-]+$/.test(word) ? word : `'${word.replaceAll("'", String.raw`'\''`)}'`;
/** The command as the card shows it. No two lists of words read the same. */
const shown = (words: ReadonlyArray<string>) => words.map(quoted).join(" ");

const SIGNS = "plain English letters and signs, without `, ** or __";

/** Why a command can't be shown on a card, with the part it is about; undefined when it can. */
export const rootProblem = ({
  does,
  reason,
  machine,
  words,
  scripts,
  minutes,
}: RootCommand):
  | { readonly part: keyof RootCommand | "command"; readonly text: string }
  | undefined => {
  const sentence = `can have letters, digits, spaces and . / # , ( ) : + @ = ' & _ - only, on one line, ${MOST.sentence} characters at most.`;
  if (!showsAsWritten(does, MOST.sentence)) return { part: "does", text: `\`does\` ${sentence}` };
  if (!showsAsWritten(reason, MOST.sentence)) {
    return { part: "reason", text: `\`reason\` ${sentence}` };
  }
  if (!/^[A-Za-z0-9.-]{1,64}$/.test(machine)) {
    return { part: "machine", text: "This server's name can't be shown on a card." };
  }
  if (
    words.length > MOST.words ||
    !/^[A-Za-z0-9./_+][A-Za-z0-9./_+-]*$/.test(words[0] ?? "") ||
    words.some((word) => /[\t\n]/.test(word)) ||
    !fencedAsWritten(shown(words), MOST.command)
  ) {
    return {
      part: "command",
      text: `\`command\` is a list: a program, then its arguments, one line each, in ${SIGNS}. It can have ${MOST.words} words and ${MOST.command} characters at most, and is never cut to fit. Put more into a script.`,
    };
  }
  if (
    scripts.length > MOST.scripts ||
    !unlike(scripts.map(({ name }) => name)) ||
    scripts.reduce((sum, { text }) => sum + text.length, 0) > MOST.texts ||
    scripts.some(
      ({ name, text }) =>
        name.length > MOST.name ||
        !/^[A-Za-z0-9]/.test(name) ||
        !isWord(name) ||
        !fencedAsWritten(text, MOST.texts),
    )
  ) {
    return {
      part: "scripts",
      text: `\`scripts\` can be ${MOST.scripts} at most, each with a plain file name of its own and a text in ${SIGNS}. Together they can have ${MOST.texts} characters at most, and are never cut to fit.`,
    };
  }
  return Number.isInteger(minutes) && minutes >= 1 && minutes <= MOST.minutes
    ? undefined
    : { part: "minutes", text: `\`minutes\` is from 1 to ${MOST.minutes}.` };
};

const digest = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const fence = (text: string) => block(text).join("\n");

/**
 * The card's text for a command `rootProblem` finds nothing in. No two commands have one text.
 * Never change a word here alone.
 */
export const rootBody = ({ does, reason, machine, words, scripts, minutes }: RootCommand) =>
  [
    `What it does, in the agent's words: ${does}`,
    `Why, in the agent's words: ${reason}`,
    `On ${machine}, once, exactly this:`,
    fence(shown(words)),
    ...scripts.flatMap(({ name, text }) => [
      `The script ${name}, whole, with SHA-256 ${digest(text)}:`,
      fence(text),
    ]),
    `It starts in a new folder that only root can change, ${
      scripts.length === 0 ? "with nothing in it" : "with only the above in it"
    }. It gets no input, and is stopped after ${
      minutes === 1 ? "1 minute" : `${minutes} minutes`
    }. The agent then sees how it ended and at most the last 4000 characters it printed, so a secret in them reaches the agent. Your Yes counts for 15 minutes, for one start.`,
    "This has all of the server's rights.",
  ].join("\n\n");
