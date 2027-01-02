// What a ticket's run queues for its project's dispatcher itself, as no look of the watcher's at the
// run shows it: each event once, in the watcher's own queue. Inside steps only.
import * as keys from "./keys.ts";
import { dispatchersOf, type Loop } from "./projects.ts";
import type { Verdict } from "./schemas.ts";
import { queueOnce, type WakeEvent, Watched } from "./wakes.ts";
import { verdictOutcome } from "./words.ts";

const { store, signal } = T3;

/**
 * Queues `event` once for the dispatcher of project entry `name`: whether it did, whether it still
 * waits, and whether it was `told`, by this call or an earlier one.
 */
export const queue = Effect.fn("tellDispatcher.queue")(function* (
  name: string,
  projectId: string,
  event: WakeEvent,
) {
  let queued = false;
  let waits = false;
  let told = false;
  yield* store.entry(keys.dispatcherWatched(name), Watched).update((state) => {
    // Before the watcher's first look there is nowhere to queue it.
    if (Option.isNone(state) || state.value.project !== projectId) {
      return Option.getOrUndefined(state);
    }
    const next = queueOnce(state.value, event);
    queued = next !== state.value;
    waits = next.queue.some((one) => one.event.id === event.id);
    told = next.told.includes(event.id);
    return next;
  });
  return { queued, waits, told };
});

/** Wakes the dispatcher with what is queued for it: once for the event `id`, however often it is called. */
export const wake = (name: string, projectId: string, id: string) =>
  signal({ workflow: "loop-dispatcher", channel: `events/${name}` }, null, {
    id: `${name}/${projectId}/${id}`,
  });

/** Queues `event` once and wakes the dispatcher with it now; whether it queued it. */
export const tell = Effect.fn("tellDispatcher.tell")(function* (
  name: string,
  projectId: string,
  event: WakeEvent,
) {
  const { queued, waits } = yield* queue(name, projectId, event);
  // Also for one queued before that still waits: the run can have died before its signal.
  if (waits) yield* wake(name, projectId, event.id);
  return queued;
});

/** Settings that can't be read now count as no dispatcher. */
export const dispatcherOn = (loop: Loop, name: string, projectId: string) =>
  Effect.sync(() => {
    try {
      const entry = dispatchersOf(loop)[name];
      return entry?.on === true && entry.project === projectId;
    } catch {
      return false;
    }
  });

/**
 * Queues that the reviews of `round` are in, with what each found and who wasn't asked. The
 * watcher's next look wakes the dispatcher, so a question the run asks before that look comes in the
 * same message. One asked later is news of its own.
 */
export const reviewsIn = Effect.fn("tellDispatcher.reviewsIn")(function* (asked: {
  readonly loop: Loop;
  /** The project entry's name. */
  readonly name: string;
  readonly projectId: string;
  readonly run: { readonly id: string; readonly title: string };
  readonly round: number;
  readonly head: string;
  readonly verdicts: ReadonlyArray<{ readonly who: string; readonly verdict: Verdict }>;
  /** The reviewers whose turn didn't come. */
  readonly unasked: ReadonlyArray<string>;
}) {
  const { loop, name, projectId, run, round, head, verdicts, unasked } = asked;
  if (!(yield* dispatcherOn(loop, name, projectId))) return;
  yield* queue(name, projectId, {
    id: `${run.id}/reviewed/${round}`,
    kind: "reviewed",
    runId: run.id,
    title: run.title,
    detail: null,
    status: null,
    pauses: 0,
    reviews: {
      round,
      found: verdicts.map(({ who, verdict }) => {
        const outcome = verdictOutcome(who, head)(verdict);
        return typeof outcome === "string"
          ? { said: outcome, points: [] }
          : { said: outcome.text, points: outcome.points };
      }),
      ...(unasked.length === 0 ? {} : { unasked }),
    },
  });
});
