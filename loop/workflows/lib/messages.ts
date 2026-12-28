// What a project's dispatcher told a run's builder while none was at work: the server keeps each
// message in the run's entry (`Workflows.keepMessage`), and the run's next builder step is given
// every one that waits. Each is an agent's word, which only a builder reads. Inside steps only.
import * as keys from "./keys.ts";

const { store } = T3;

/** A run's messages, in the order they came, as the server writes them too (`RunMessages`). */
const Kept = Schema.Struct({
  /** The run is at its merge, or asks for it: nothing more can be fixed before. */
  merging: Schema.Boolean,
  messages: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      at: Schema.String,
      text: Schema.String,
      /** Must be fixed before a merge. */
      beforeMerge: Schema.Boolean,
      /** The builder step it was given to; null while it waits. */
      given: Schema.NullOr(Schema.Struct({ step: Schema.String, at: Schema.String })),
    }),
  ),
});
type Kept = typeof Kept.Type;

export const Message = Schema.Struct({ text: Schema.String, beforeMerge: Schema.Boolean });
export type Message = typeof Message.Type;

const keptOf = (runId: string) => store.entry(keys.runMessages(runId), Kept);
const now = Effect.map(Effect.sync(Date.now), (at) => new Date(at).toISOString());
const waiting = (kept: Kept) => kept.messages.filter((message) => message.given === null);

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

/**
 * Every message that waits, now given to builder step `name`, after those it was given before: the
 * same ones if it is run again. What an earlier step was given is dropped, as its brief has it.
 */
export const give = Effect.fn("messages.give")(function* (runId: string, name: string) {
  const at = yield* now;
  let given: ReadonlyArray<Message> = [];
  yield* change(runId, (kept) => {
    const messages = kept.messages
      .filter((message) => message.given === null || message.given.step === name)
      .map((message) => ({ ...message, given: message.given ?? { step: name, at } }));
    given = messages.map(({ text, beforeMerge }) => ({ text, beforeMerge }));
    return { ...kept, messages };
  });
  return given;
});

/** Whether a message waits that must be fixed before a merge. */
export const holdsMerge = (runId: string) =>
  Effect.map(keptOf(runId).get, (kept) =>
    Option.exists(kept, (value) => waiting(value).some((message) => message.beforeMerge)),
  );

/**
 * As `holdsMerge`, and when none waits the run is at its merge from here on, in the same write: the
 * server then keeps none that must be fixed first, so no merge is asked while one waits.
 */
export const beginMerge = Effect.fn("messages.beginMerge")(function* (runId: string) {
  let held = false;
  yield* change(runId, (kept) => {
    held = waiting(kept).some((message) => message.beforeMerge);
    return held ? kept : { ...kept, merging: true };
  });
  return held;
});

/** The run left its merge without one. */
export const leaveMerge = (runId: string) => change(runId, (kept) => ({ ...kept, merging: false }));

/** What a run never gave its builder, for the dispatcher to hear of once the run ended. */
export const neverGiven = (runId: string) =>
  Effect.map(keptOf(runId).get, (kept) =>
    Option.match(kept, {
      onNone: (): ReadonlyArray<string> => [],
      onSome: (value) => waiting(value).map((message) => message.text),
    }),
  );

/** At a run's end: only what it never gave stays, until the dispatcher is told. */
export const atEnd = (runId: string) =>
  change(runId, (kept) => {
    const messages = waiting(kept);
    return messages.length === 0 ? undefined : { ...kept, messages };
  });

export const forget = (runId: string) => keptOf(runId).delete;
