// How a dispatcher's run reads: a line for each time it was woken, with why and what it answered,
// and plain words for the steps between. By step name, so runs begun before a change here read by
// it too. Why it was woken is read back from the message the wake sent, which `wakes.ts` wrote.
type StepToName = Parameters<NonNullable<Parameters<typeof T3.workflow>[1]["steps"]>>[0];
type StepWords = ReturnType<NonNullable<Parameters<typeof T3.workflow>[1]["steps"]>>;

/** What a turn that couldn't start says when its thread is at work: the wake is tried again. */
export const BUSY = /queued or running|question or approval|background agents or commands/;

const TICKET = /^(#\d+|[A-Z][A-Z0-9_]*-\d+)\b/;
const QUOTED = String.raw`"((?:[^"\\]|\\.)*)"`;
const RUN = new RegExp(String.raw`^The run ${QUOTED}(.*)$`);
const SAID = new RegExp(String.raw`It said: ${QUOTED}\.`);
const EDITED = new RegExp(String.raw`^The ticket of the run ${QUOTED} was edited in its tracker`);
const AGAIN = new RegExp(
  String.raw`^The owner said to merge the pull request of the run ${QUOTED}, but`,
);
const REFUTED = new RegExp(
  String.raw`^Aristotle, for the run ${QUOTED}, in [^"]*? that is still going, (says it refuted|took back)`,
);
const ANSWERED = new RegExp(String.raw`^The owner answered your question ${QUOTED}`);
// A run its workflow gave no title is titled its workflow and its key, which the loop makes.
const UNTITLED = /^(\S+) loop\/\S+$/;
const NAME_KEPT = 60;

const unquoted = (quoted: string): string => {
  try {
    return String(JSON.parse(`"${quoted}"`));
  } catch {
    return quoted;
  }
};
const cut = (text: string) => (text.length <= NAME_KEPT ? text : `${text.slice(0, NAME_KEPT)}…`);
/** What a run is called: its ticket, else its title, else its workflow's name as words. */
const nameOf = (title: string): string => {
  const words = UNTITLED.exec(title)?.[1]?.replace(/[-_]+/g, " ");
  if (words !== undefined) return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
  return TICKET.exec(title)?.[1] ?? cut(title);
};

/** One numbered line of a wake's message, as why it was woken. */
const whyOf = (line: string): string | undefined => {
  const answered = ANSWERED.exec(line);
  if (answered !== null) return `You answered: ${cut(unquoted(answered[1] ?? ""))}`;
  const edited = EDITED.exec(line)?.[1];
  if (edited !== undefined) return `${nameOf(unquoted(edited))} was edited without your Yes`;
  const again = AGAIN.exec(line)?.[1];
  if (again !== undefined) {
    return `${nameOf(unquoted(again))} is reviewed once more: you changed its ticket`;
  }
  if (line.startsWith("Fewer runs are going than ")) return "Tickets wait to be started";
  if (line.startsWith("Fewer runs are going (")) return "No ticket is left to start";
  if (line.startsWith("The nightly review ")) {
    return "Aristotle's nightly review found something";
  }
  const refuted = REFUTED.exec(line);
  if (refuted !== null) {
    const name = nameOf(unquoted(refuted[1] ?? ""));
    return refuted[2] === "took back"
      ? `Aristotle took back what it refuted in ${name}`
      : `Aristotle refuted something in ${name}`;
  }
  const run = RUN.exec(line);
  if (run === null) return undefined;
  const title = unquoted(run[1] ?? "");
  const what = (run[2] ?? "").trim();
  const quoted = SAID.exec(line)?.[1];
  const said = quoted === undefined ? undefined : unquoted(quoted);
  const name = nameOf(title);
  const ended = /^(ended|stopped|was skipped|was cancelled)\b/.exec(what)?.[1];
  if (ended !== undefined) {
    if (/^Wake-up(:| for) /.test(title)) {
      return said === undefined ? "Its own reminder" : `Its own reminder: ${said}`;
    }
    // Its Yes is told with what the run may spend and its id, which are for the dispatcher.
    if (/^Experiment: /.test(title) && said?.startsWith("Started")) {
      return `Experiment started: ${cut(title.slice("Experiment: ".length))}`;
    }
    // A proposal or a site ends by saying what the owner decided.
    if (!TICKET.test(title) && ended === "ended" && said !== undefined) return said;
    return ended === "ended" && said?.startsWith("Merged") ? `${name} merged` : `${name} ${ended}`;
  }
  if (what.startsWith("paused ")) return `${name} paused: a step failed`;
  if (what.startsWith("asks ")) return `${name} asks you a question`;
  if (/^has (all )?the reviews /.test(what)) return `${name}'s reviews are in`;
  return what.startsWith("'s review ") ? `${name}'s review isn't settling` : undefined;
};

/** A batch's count and text; a long one was kept as the start of its JSON. */
const readBatch = (batch: unknown): { readonly count: number; readonly text: string } => {
  if (typeof batch === "string") {
    const start = /"text":"((?:[^"\\]|\\.)*)/.exec(batch)?.[1] ?? "";
    return { count: Number(/"count":(\d+)/.exec(batch)?.[1] ?? 1), text: unquoted(start) };
  }
  const { count, text } = (batch ?? {}) as { readonly count?: unknown; readonly text?: unknown };
  return {
    count: typeof count === "number" ? count : 1,
    text: typeof text === "string" ? text : "",
  };
};

/** Why a batch's message woke the dispatcher: its first news, and how much more came with it. */
export const whyWoken = (batch: unknown): string => {
  const { count, text } = readBatch(batch);
  // Looked for after the opening words, which hold the project's name.
  const report = /, not from the owner\. .*?\b(daily digest|weekly report)\b/.exec(
    text.split("\n")[0] ?? "",
  )?.[1];
  if (report !== undefined) return report === "daily digest" ? "Daily digest" : "Weekly report";
  const first = /^1\. (.*)$/m.exec(text)?.[1];
  const more = count - 1;
  const why = (first === undefined ? undefined : whyOf(first)) ?? "News for it";
  return more <= 0 ? why : `${why}, and ${more} more ${more === 1 ? "thing" : "things"}`;
};

/** The first line of what an agent answered, without the marks of its heading or list. */
const answerOf = (reply: unknown): string | undefined => {
  if (typeof reply !== "string") return undefined;
  const line = reply.split("\n").find((one) => one.trim() !== "");
  return line?.replace(/^[\s>]*(?:(?:#{1,6}|[-*+])\s+)?/, "").replace(/\*\*|`/g, "") || undefined;
};

/** Steps by the end of their name, all of them bookkeeping. */
const KEPT: ReadonlyArray<readonly [RegExp, string]> = [
  [/^ours$/, "Checking who started it"],
  [/^dispatcher$/, "Reading the dispatcher's settings"],
  [/^thread\/earlier$/, "Looking for its earlier chat"],
  [/^thread\/brief$/, "Writing its first message"],
  [/^thread\/kept$/, "Keeping its chat for later runs"],
  [/^events\/\d+$/, "Waiting for news"],
  [/^batch\/\d+$/, "Gathering the news"],
  [/\/news$/, "Leaving out questions it has advised on"],
  [/\/sends$/, "Noting that its message goes out"],
  [/\/unsent$/, "Noting that its message didn't go out"],
  [/(^|\/)sent(\/\d+)?$/, "Counting the message sent"],
  [/(^|\/)still(\/\d+)?$/, "Checking that it is still on"],
  [/\/clock$/, "Counting the last hour's messages"],
  [/\/cap$/, "Waiting for its next message this hour"],
  [/\/busy$/, "Waiting until its chat is free"],
  [/\/rest$/, "Resting before it tries again"],
];

/** How each step of a dispatcher's run reads. */
export const dispatcherSteps = (step: StepToName): StepWords => {
  const wake = /^wake\/(\d+)\/\d+$/.exec(step.name);
  if (wake !== null || /^thread(\/\d+|\/new)?$/.test(step.name)) {
    // Never sent: the next try is a step of its own.
    const unsent = step.status === "failed" && BUSY.test(step.detail ?? "");
    const outcome = answerOf(step.resultOf(step.name));
    // As it went, when that left out some of its batch.
    const news = step.resultOf(`${step.name}/news`);
    return {
      title: wake === null ? "Started" : whyWoken(news ?? step.resultOf(`batch/${wake[1]}`)),
      bookkeeping: unsent,
      ...(outcome === undefined ? {} : { outcome }),
    };
  }
  const title = KEPT.find(([name]) => name.test(step.name))?.[1];
  return title === undefined ? undefined : { title, bookkeeping: true };
};
