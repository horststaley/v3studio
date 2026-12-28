// A question of a project's dispatcher's own: which of two designs, whether to go on after a
// failed run. The server's `t3_dispatch` starts one of these runs for the dispatcher's thread; its
// card asks the owner, and the watcher tells the dispatcher the answer. An answer is only told:
// nothing here starts, files, merges or permits anything.
import { spelled, written } from "./briefs.ts";
import { named } from "./cards.ts";
import * as keys from "./keys.ts";
import { dispatchersOf, type Loop, readProject, span } from "./projects.ts";
import { Answered, GOING } from "./wakes.ts";

const { workflow, step, ask, stop, store, issues } = T3;
type IssueDetail = typeof T3.IssueDetail.Type;
/** What a workflow's body runs with. */
type InRun = ReturnType<typeof T3.sleep> extends Effect.Effect<void, never, infer R> ? R : never;

const kept = { bookkeeping: true } as const;
/** The workflow of a dispatcher's own questions, whose ends the watcher tells it of. */
export const QUESTIONS = "loop-dispatcher-ask";
/** The step that asks, which taking a question back names. */
const QUESTION = "question";
/** How many of a project's questions may be open at once. */
const OPEN_MOST = 5;
/** How many runs a read lists at once, the most the server gives. */
const PAGE = 500;
/** The choice an owner's own words come with. */
const OWN_WORDS = "Answer";

const Choice = Schema.Struct({ label: Schema.String, does: Schema.String });

/** What the owner taps for the choice at `index`: the loop's words, the dispatcher's beside them. */
const button = (index: number) => (index === 0 ? "Choice 1, recommended" : `Choice ${index + 1}`);

const cut = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

/** The card's text: what it is about, then the dispatcher's words as it wrote them. */
export const questionBody = (asked: {
  readonly question: string;
  readonly choices: ReadonlyArray<typeof Choice.Type>;
  readonly about: string | null;
}) =>
  [
    ...(asked.about === null ? [] : [`About \`${named(asked.about)}\`:`]),
    written(asked.question),
    "Its choices, the one it recommends first:",
    written(
      asked.choices.map(({ label, does }, index) => `${index + 1}. ${label}\n${does}`).join("\n\n"),
    ),
  ].join("\n\n");

/**
 * Takes back every open question whose project has no dispatcher on now: turned off, moved or
 * gone. Inside a step only.
 */
export const takeBackUnowned = Effect.fn("takeBackUnowned")(function* (loop: Loop) {
  const owned = Object.values(dispatchersOf(loop))
    .filter((entry) => entry.on)
    .map((entry) => keys.dispatcherQuestions(entry.project));
  let before: string | undefined;
  for (;;) {
    const open = yield* T3.runs({ workflow: QUESTIONS, status: "waiting", before, limit: PAGE });
    for (const one of open) {
      if (owned.some((prefix) => one.key.startsWith(prefix))) continue;
      yield* T3.withdraw({ run: one.id, name: QUESTION, reason: "Its dispatcher was turned off" });
    }
    before = open.at(-1)?.id;
    if (open.length < PAGE) return;
  }
});

export const dispatcherQuestions = (
  loop: Loop,
  /** The entry whose dispatcher is on and going for a V3 Studio project, as a step. */
  acting: (asked: {
    readonly projectId: string;
  }) => Effect.Effect<{ readonly name: string; readonly project: string } | null, never, InRun>,
  ownTicket: (
    who: { readonly project: string },
    ticket: { readonly project: string; readonly url: string },
    detail: IssueDetail,
  ) => ReturnType<typeof issues.bound>,
) =>
  workflow(
    QUESTIONS,
    {
      version: 1,
      title: "A dispatcher's question",
      description:
        "Asks the owner a question a project's dispatcher wrote, and tells it the answer.",
      outcome: (done: { readonly text: string }) => done.text,
      payload: Schema.Struct({
        /** The V3 Studio project of the dispatcher's thread. */
        projectId: Schema.String,
        title: Schema.String,
        question: Schema.String,
        /** Two to four, the one it recommends first. */
        choices: Schema.Array(Choice).check(Schema.isMinLength(2), Schema.isMaxLength(4)),
        /** The ticket it is about, by its web address. */
        ticket: Schema.optional(Schema.String),
        /** The title of the project's run it is about, as the server has it. */
        run: Schema.optional(Schema.String),
      }),
      asks: { question: "Answer a dispatcher" },
      listed: "background",
    },
    Effect.fn(function* (asked, run) {
      yield* T3.title(`Question: ${cut(spelled(asked.title), 120)}`);
      const who = yield* acting(asked);
      if (who === null) {
        return yield* stop("Only a project's dispatcher, while it is on, asks its questions");
      }
      const ready = yield* step(
        "ready",
        {
          returns: Schema.Union([
            Schema.Struct({ refused: Schema.String }),
            Schema.Struct({
              at: Schema.Number,
              waits: Schema.String,
              about: Schema.NullOr(Schema.String),
              link: Schema.NullOr(Schema.Struct({ label: Schema.String, url: Schema.String })),
            }),
          ]),
          label: { title: "Getting the question ready", ...kept },
        },
        Effect.gen(function* () {
          const listed = yield* T3.runs({
            workflow: QUESTIONS,
            keyPrefix: keys.dispatcherQuestions(asked.projectId),
            status: GOING,
          });
          // Only those started before this one count, newest first in the list: of two asked at
          // once, the later sees the earlier, so no more than the limit ever pass.
          const mine = listed.findIndex((one) => one.id === run.id);
          if (mine === -1) return { refused: "Only a project's dispatcher asks its questions" };
          if (listed.length - mine - 1 >= OPEN_MOST) {
            return {
              refused: `${OPEN_MOST} of your questions are open, the most at once: wait for an answer, or take one back`,
            };
          }
          const p = yield* readProject(loop, who.name);
          const waits = p.timeouts.question;
          // Read last, as the card goes up then: a slow ticket read isn't part of its wait.
          const at = Effect.sync(Date.now);
          if (asked.ticket === undefined) {
            return { at: yield* at, waits, about: asked.run ?? null, link: null };
          }
          const ticket = { project: who.project, url: asked.ticket };
          const detail = yield* issues.read(ticket);
          if (!(yield* ownTicket(who, ticket, detail))) {
            return { refused: `${detail.displayKey} isn't one of your project's tickets` };
          }
          return {
            at: yield* at,
            waits,
            about: `${detail.displayKey} ${detail.title}`,
            link: /^https?:\/\//.test(detail.url)
              ? { label: detail.displayKey, url: detail.url }
              : null,
          };
        }).pipe(
          // Paused on a failure, it would keep a place among the open questions with no card.
          Effect.catch((error) =>
            Effect.succeed({ refused: `Couldn't get the question ready: ${error.message}` }),
          ),
        ),
      );
      if ("refused" in ready) return yield* stop(ready.refused);
      const answer = yield* ask(QUESTION, {
        kind: "question",
        label: { title: "Asking the owner" },
        title: cut(`The dispatcher asks: ${spelled(asked.title)}`, 200),
        choices: [
          ...asked.choices.map(({ label }, index) => ({
            value: button(index),
            description: spelled(label),
          })),
          { value: OWN_WORDS, description: "Type your own answer.", requireReason: true },
        ],
        data: { body: questionBody({ ...asked, about: ready.about }) },
        links: ready.link === null ? [] : [ready.link],
        timeout: span(ready.waits),
      });
      if (Option.isNone(answer)) {
        // Taken back, a question ends as one that ran out does, only sooner.
        const ranOut = yield* step(
          "ran-out",
          {
            returns: Schema.Boolean,
            label: { title: "Checking whether the question ran out", ...kept },
          },
          Effect.map(
            Effect.sync(Date.now),
            (now) =>
              now >= ready.at + Duration.toMillis(Duration.fromInputUnsafe(span(ready.waits))),
          ),
        );
        return {
          text: ranOut
            ? `The owner didn't answer within ${ready.waits}, which counts as no`
            : "The question was taken back before the owner answered",
        };
      }
      const { choice, reason, answeredBySession: session } = answer.value;
      // Only an app the owner signed in to records a session: an answer from the CLI, an MCP
      // client or a thread is no one's, and its words are told to no one.
      if (typeof session !== "string" || session === "") {
        return {
          text: "The answer came from no app the owner signed in to, so it counts as no",
        };
      }
      const chosen = asked.choices.find((_, index) => button(index) === choice) ?? null;
      const words = reason === undefined || reason.trim() === "" ? null : reason;
      // Kept whole for the watcher, as a run's list entry holds its outcome cut short.
      yield* step(
        "answered",
        { returns: Schema.Void, label: { title: "Keeping the answer", ...kept } },
        store.entry(keys.dispatcherAnswer(run.id), Answered).set({
          title: asked.title,
          question: asked.question,
          about: ready.about,
          choice: chosen,
          words,
        }),
      );
      return {
        text:
          chosen === null
            ? `The owner answered: ${spelled(words ?? "")}`
            : `The owner chose: ${spelled(chosen.label)}${words === null ? "" : `. They wrote: ${spelled(words)}`}`,
      };
    }),
  );
