// The Studio chat: the one thread that reads this server's settings and changes the simple ones.
// The server's `t3_studio` is its only tool, and the server keeps the list of what it may change. A
// change of a project's workflow settings comes here, to the owner's card.
import * as NodeUtil from "node:util";

import { named } from "./cards.ts";
import { unanswered } from "./dispatcherCards.ts";
import { BUSY } from "./dispatcherWords.ts";
import * as keys from "./keys.ts";
import { LOOP, type Loop, span } from "./projects.ts";
import { type Changed, Changes, changeBody, Model, said, titleOf } from "./studioCard.ts";

const { workflow, step, ask, agent, stop, store, sleep } = T3;

const kept = { bookkeeping: true } as const;
export const STUDIO = "loop-studio";
/** The card's workflow, which the server's `t3_studio` starts. */
export const STUDIO_CHANGE = "loop-studio-change";
const CHANGE = "change";
const YES = "Yes, change them";
const NO = "No";
/** How long a card waits for the owner. */
const WAITS = "7 days";
/** How often, a minute apart, a chat at work is tried again before it goes untold. */
const BUSY_TRIES = 24 * 60;

type Values = ReturnType<Loop["now"]>["entries"][string]["values"];

/** As a save keeps a value: without what JSON leaves out. */
const plain = (value: unknown): unknown =>
  value === undefined ? null : JSON.parse(JSON.stringify(value));
const same = (one: unknown, other: unknown) => NodeUtil.isDeepStrictEqual(plain(one), plain(other));
/**
 * The settings a card names that aren't as it says they were, by their titles, and the project they
 * are for when it is no longer `of`, the one the card is titled with.
 */
const moved = (values: Values, of: unknown, changes: ReadonlyArray<Changed>) => [
  ...(same(values["project"], of) ? [] : [LOOP.fields.project.title]),
  ...changes
    .filter(({ field, before }) => !same(values[field], before))
    .map(({ field }) => titleOf(field)),
];

/** What the chat is told of a card. */
const ended = (project: string, text: string) =>
  `The card about the workflow settings of ${JSON.stringify(project)} has ended. ${text}. Tell the owner in one short sentence, and do nothing else.`;

const entryOf = (settings: ReturnType<Loop["now"]>, project: string) =>
  Object.hasOwn(settings.entries, project) ? settings.entries[project] : undefined;

/** What the app calls `project`, with its own name where two are of one V3 Studio project. */
const calledIn = Effect.fn(function* (settings: ReturnType<Loop["now"]>, project: string) {
  const id = entryOf(settings, project)?.values.project;
  const found = typeof id === "string" ? yield* T3.project(id) : null;
  if (found === null) return project;
  const twice = Object.entries(settings.entries).some(
    ([name, { values }]) => name !== project && values.project === id,
  );
  return twice ? `${found.title} (${project})` : found.title;
});

export const studioWorkflows = (loop: Loop) => {
  const studioThread = store.entry(keys.STUDIO_THREAD, Schema.String);

  workflow(
    STUDIO,
    {
      version: 1,
      title: "The Studio chat",
      description: "Opens the chat that reads this server's settings and changes the simple ones.",
      payload: Schema.Struct({
        /** The V3 Studio project for chats that belong to none. */
        project: Schema.String,
        model: Model,
      }),
      listed: "background",
    },
    Effect.fn(function* ({ project, model }) {
      yield* T3.title("The Studio chat");
      // The server finds a chat still opening by this.
      yield* T3.tags([STUDIO]);
      const opened = yield* agent.try("chat", {
        role: "studio",
        project,
        model,
        title: "Studio",
        // The owner is in the thread by then, and a second one would be a second chat.
        retry: false,
        brief:
          "The owner has just opened this chat. Say in one or two short sentences what you can do here, without reading anything first.",
        headline: "The Studio chat was opened",
        label: { title: "Opening the Studio chat" },
      });
      // A first turn that failed still made the chat, and the owner can write in it.
      const thread = opened.thread?.threadId;
      if (thread === undefined) {
        return yield* stop(
          opened.outcome === "failed" ? opened.reason : "The Studio chat couldn't be opened",
        );
      }
      yield* step("kept", { returns: Schema.Void, label: kept }, studioThread.set(thread));
    }),
  );

  workflow(
    STUDIO_CHANGE,
    {
      version: 1,
      title: "A change of a project's settings",
      description:
        "Asks the owner for a change of a project's workflow settings that the Studio chat was asked for, and makes it on a Yes.",
      outcome: (done: { readonly text: string }) => done.text,
      payload: Schema.Struct({
        /** The project, by its name in the loop's settings. */
        project: Schema.String,
        changes: Changes,
        /** The thread of the chat that asks, which is told how the card ended. */
        chat: Schema.optional(Schema.String),
      }),
      asks: { settings: "Change a project's settings" },
      listed: "background",
    },
    Effect.fn(function* ({ project, changes, chat }, run) {
      // Read here and not taken from who asks, as the owner goes by it.
      const { called, of } = yield* step(
        "called",
        {
          returns: Schema.Struct({ called: Schema.String, of: Schema.Json }),
          label: { title: "Reading the project's name", ...kept },
        },
        Effect.suspend(() => {
          const now = loop.now();
          return Effect.map(calledIn(now, project), (called) => ({
            called,
            of: entryOf(now, project)?.values["project"] ?? null,
          }));
        }),
      );
      yield* T3.title(`Settings of ${named(called)}`);
      const problem = yield* step(
        "ready",
        {
          returns: Schema.NullOr(Schema.String),
          label: { title: "Reading the settings as they are now", ...kept },
        },
        Effect.sync(() => {
          const entry = entryOf(loop.now(), project);
          if (entry === undefined) return "There is no such project in the workflow settings";
          if (new Set(changes.map(({ field }) => field)).size !== changes.length) {
            return "A setting is there twice";
          }
          // What no card can show is no change the owner can say yes to.
          if (
            changes.some(({ field, before, after }) => said(field, before) === said(field, after))
          )
            return "A card couldn't show what one of these changes";
          const since = moved(entry.values, of, changes);
          return since.length === 0 ? null : `Changed meanwhile: ${since.join(", ")}`;
        }),
      );
      if (problem !== null) return yield* stop(problem);

      const answer = yield* ask(CHANGE, {
        kind: "settings",
        label: { title: "Asking the owner" },
        title: `Change the workflow settings of ${named(called)}?`,
        choices: [
          { value: YES, description: "Saved at once. Runs under way keep what they started with." },
          { value: NO, description: "Nothing changes." },
        ],
        data: { body: changeBody(changes) },
        timeout: span(WAITS),
      });
      const settled = Effect.gen(function* () {
        if (Option.isNone(answer)) {
          return yield* unanswered(run, CHANGE, {
            ranOut: `Nothing was changed: the owner didn't answer within ${WAITS}`,
            takenBack: "Nothing was changed: the card was taken back before the owner answered",
          });
        }
        const by = answer.value;
        // Only an app the owner signed in to records a session.
        if (typeof by.answeredBySession !== "string" || by.answeredBySession === "") {
          return {
            text: "Nothing was changed: the answer came from no app the owner signed in to",
          };
        }
        if (by.choice !== YES) return { text: "Nothing was changed: the owner said no" };
        const stale = (since: ReadonlyArray<string>) =>
          `${since.join(", ")} changed after this card was made. Ask the Studio chat again`;
        // A step of its own, so the save can tell its own change from one made meanwhile.
        const since = yield* step(
          "again",
          {
            returns: Schema.Array(Schema.String),
            label: { title: "Reading the settings again", ...kept },
          },
          Effect.sync(() => {
            const entry = entryOf(loop.now(), project);
            return entry === undefined ? [] : moved(entry.values, of, changes);
          }),
        );
        if (since.length > 0) return { text: `Nothing was changed: ${stale(since)}` };
        const refused = yield* step(
          "save",
          {
            returns: Schema.NullOr(Schema.String),
            label: { title: "Saving the change" },
          },
          Effect.gen(function* () {
            const found: { why: string | null } = { why: null };
            // Looked at again as the save is made, so nothing can change in between.
            yield* loop.save(
              (now) => {
                const entry = entryOf(now, project);
                const since = entry === undefined ? [] : moved(entry.values, of, changes);
                const made =
                  entry !== undefined &&
                  same(entry.values["project"], of) &&
                  changes.every(({ field, after }) => same(entry.values[field], after));
                found.why =
                  entry === undefined
                    ? "the project is no longer in the workflow settings"
                    : since.length > 0 && !made
                      ? stale(since)
                      : null;
                // Made already: this step was run again after its save.
                if (entry === undefined || since.length > 0) return now;
                const values: Record<string, Values[string]> = { ...entry.values };
                for (const { field, after } of changes) {
                  if (after === null) delete values[field];
                  else values[field] = after;
                }
                return {
                  shared: now.shared,
                  entries: { ...now.entries, [project]: { ...entry, values } },
                };
              },
              by,
              "Asked for in the Studio chat",
            );
            return found.why;
          }).pipe(
            // A value the settings no longer take, such as a model that is gone.
            Effect.catch((error) => Effect.succeed(error.message)),
          ),
        );
        return {
          text:
            refused === null
              ? `Changed: ${changes.map(({ field }) => titleOf(field)).join(", ")}`
              : `Nothing was changed: ${refused}`,
        };
      });
      const done = yield* settled;
      yield* T3.title(`Settings of ${named(called)}: ${done.text}`);

      for (let k = 0; chat !== undefined && k < BUSY_TRIES; k++) {
        // Named again, as a step that continues a thread without a role gives it every tool.
        const told = yield* agent.try(`tell/${k}`, {
          role: "studio",
          thread: { threadId: chat },
          brief: ended(called, done.text),
          headline: done.text,
          label: { title: "Telling the Studio chat", ...kept },
        });
        // A turn that started has the message, however it ended.
        if (told.outcome === "done" || told.thread !== undefined || !BUSY.test(told.reason)) break;
        yield* sleep(`tell/${k}/busy`, "1 minute");
      }
      return done;
    }),
  );
};
