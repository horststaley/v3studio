// What a project's dispatcher told a run's builder while none was at work: the server keeps each
// message in the run's entry (`Workflows.keepMessage`), and the run's next builder step is given
// every one that waits. Each is an agent's word, which only a builder reads. Inside steps only.
import * as keys from "./keys.ts";

const { store } = T3;

/** A run's messages, in the order they came, as the server writes them too (`RunMessages`). */
const Kept = Schema.Struct({
  /** The run is at its merge, or asks for it: nothing more can be fixed before. */
  merging: Schema.Boolean,
  /** The run's key, which the server notes with a message. */
  key: Schema.optional(Schema.String),
  messages: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      at: Schema.String,
      text: Schema.String,
      /** Must be fixed before a merge. */
      beforeMerge: Schema.Boolean,
      /** The builder step it was given to, and leaves with once that is done; null while it waits. */
      given: Schema.NullOr(Schema.Struct({ step: Schema.String, at: Schema.String })),
    }),
  ),
});
type Kept = typeof Kept.Type;

export const Message = Schema.Struct({ text: Schema.String, beforeMerge: Schema.Boolean });
export type Message = typeof Message.Type;

const keptOf = (runId: string) => store.entry(keys.runMessages(runId), Kept);
const now = Effect.map(Effect.sync(Date.now), (at) => new Date(at).toISOString());
/** Whether a message waits that must be fixed before a merge. */
const holds = (kept: Kept) =>
  kept.messages.some((message) => message.given === null && message.beforeMerge);

/** Changes a run's entry, if it has one: a run from before there were any has none. */
const change = (runId: string, how: (kept: Kept) => Kept | undefined) =>
  Effect.asVoid(
    keptOf(runId).update((kept) => (Option.isNone(kept) ? undefined : how(kept.value))),
  );

/** Lets the server keep messages for the run from now on. */
export const open = (runId: string) =>
  Effect.asVoid(
    keptOf(runId).update((kept) =>
      Option.getOrElse(kept, (): Kept => ({ merging: false, messages: [] })),
    ),
  );

/** Every message kept, now given to builder step `name`: the same ones, and any new, if it is run again. */
export const give = Effect.fn("messages.give")(function* (runId: string, name: string) {
  const at = yield* now;
  let given: ReadonlyArray<Message> = [];
  yield* change(runId, (kept) => {
    const messages = kept.messages.map((message) => ({
      ...message,
      given: message.given ?? { step: name, at },
    }));
    given = messages
      .filter((message) => message.given.step === name)
      .map(({ text, beforeMerge }) => ({ text, beforeMerge }));
    return { ...kept, messages };
  });
  return given;
});

/** Whether a message waits that must be fixed before a merge. */
export const holdsMerge = (runId: string) =>
  Effect.map(keptOf(runId).get, (kept) => Option.exists(kept, holds));

/**
 * As `holdsMerge`, and when none waits the run is at its merge from here on, in the same write: the
 * server then keeps none that must be fixed first, so no merge is asked while one waits.
 */
export const beginMerge = Effect.fn("messages.beginMerge")(function* (runId: string) {
  let held = false;
  yield* change(runId, (kept) => {
    held = holds(kept);
    return held ? kept : { ...kept, merging: true };
  });
  return held;
});

/** The run left its merge without one. */
export const leaveMerge = (runId: string) => change(runId, (kept) => ({ ...kept, merging: false }));

/** Builder step `name` is done, and so are the messages it was given. */
export const finish = (runId: string, name: string) =>
  change(runId, (kept) => ({
    ...kept,
    messages: kept.messages.filter((message) => message.given?.step !== name),
  }));

/** The messages no builder step was done with, for the dispatcher to hear of once the run ended. */
export const undone = (runId: string) =>
  Effect.map(keptOf(runId).get, (kept) =>
    Option.match(kept, {
      onNone: (): ReadonlyArray<string> => [],
      onSome: (value) => value.messages.map((message) => message.text),
    }),
  );

/** The runs, by id and key, that have messages no builder step was done with yet. */
export const unfinished = Effect.map(store.entries(keys.RUN_MESSAGES, Kept), (all) =>
  all.flatMap(({ key: at, value: { key, messages } }) =>
    key === undefined || messages.length === 0
      ? []
      : [{ id: at.slice(keys.RUN_MESSAGES.length, -1), key }],
  ),
);

/** At a run's end: its entry stays only for what is undone, until the dispatcher was sent it. */
export const atEnd = (runId: string) =>
  change(runId, (kept) => (kept.messages.length === 0 ? undefined : kept));

export const forget = (runId: string) => keptOf(runId).delete;
