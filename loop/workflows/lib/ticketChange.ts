// Whether the owner changed a ticket while its run went. The run takes a newer text only from the
// owner's Yes to it, which the dispatcher's proposal keeps, never from the tracker: an edit there
// that no one approved is only told to the project's dispatcher. Inside steps only.
import { approvalOf, reads } from "./dispatcherActions.ts";
import * as keys from "./keys.ts";
import { dispatchersOf, type Loop } from "./projects.ts";
import { queueOnce, type WakeEvent, Watched } from "./wakes.ts";

const { store, issues, signal } = T3;
type Issue = typeof T3.Issue.Type;

/** The text a run works to. */
interface Text {
  readonly url: string;
  readonly title: string;
  readonly body: string;
}

/** What a look found, which the run goes on with, also after a restart. */
export const Look = Schema.Struct({
  /**
   * The newer text the owner approved, when their Yes was kept and when they gave it; null when
   * there is none.
   */
  changed: Schema.NullOr(
    Schema.Struct({
      url: Schema.String,
      title: Schema.String,
      body: Schema.String,
      at: Schema.String,
      answered: Schema.String,
    }),
  ),
  /** The dispatcher was just told of an edit no one approved, which the run doesn't take. */
  edited: Schema.Boolean,
});
export type Look = typeof Look.Type;

/** A ticket's address without what follows its key, which on Linear changes with its title. */
const addressOf = (url: string, key: string) => {
  const end = `${url}/`.lastIndexOf(`/${key}/`);
  return end === -1 ? url : url.slice(0, end);
};

/** Queues `event` once for the dispatcher of project entry `name`, if it is on; whether it did. */
const tell = Effect.fn("ticketChange.tell")(function* (
  loop: Loop,
  name: string,
  projectId: string,
  event: WakeEvent,
) {
  let queued = false;
  let waits = false;
  yield* store.entry(keys.dispatcherWatched(name), Watched).update((state) => {
    // Before the watcher's first look there is nowhere to queue it: a later look tells it.
    if (Option.isNone(state) || state.value.project !== projectId) {
      return Option.getOrUndefined(state);
    }
    const next = queueOnce(state.value, event);
    queued = next !== state.value;
    waits = next.queue.some((one) => one.event.id === event.id);
    return next;
  });
  // Also for one queued before that still waits: the run can have died before its signal. Its id
  // wakes the dispatcher once.
  if (waits) {
    yield* signal({ workflow: "loop-dispatcher", channel: `events/${name}` }, null, {
      id: `${name}/${projectId}/${event.id}`,
    });
  }
  return queued;
});

/** Settings that can't be read now count as no dispatcher. */
const dispatcherOn = (loop: Loop, name: string, projectId: string) =>
  Effect.sync(() => {
    try {
      const entry = dispatchersOf(loop)[name];
      return entry?.on === true && entry.project === projectId;
    } catch {
      return false;
    }
  });

/**
 * The text the owner approved since `known`, the last Yes the run knows of; undefined without one,
 * or when it reads as `has`.
 */
export const approvedSince = (name: string, issue: Issue, has: Text, known: string | null) =>
  Effect.map(approvalOf(name, issue).get, (yes) =>
    Option.getOrUndefined(
      Option.filter(
        yes,
        (value) =>
          value.at !== known &&
          addressOf(value.url, issue.key) === addressOf(has.url, issue.key) &&
          !reads(value, has),
      ),
    ),
  );

/** Looks for a text newer than `has`, the one the run works to. */
export const look = Effect.fn("ticketChange.look")(function* (asked: {
  readonly loop: Loop;
  /** The project entry's name. */
  readonly name: string;
  readonly issue: Issue;
  readonly run: { readonly id: string; readonly title: string };
  readonly has: Text;
  /** When the last Yes the run knows of was kept: one from before the run changes nothing. */
  readonly known: string | null;
  /** The round whose merge the owner already said yes to, if they did. */
  readonly merging?: number | undefined;
}) {
  const { loop, name, issue, run, has } = asked;
  const newer = approvedSince(name, issue, has, asked.known);
  let approved = yield* newer;
  let edited = false;
  const on = yield* dispatcherOn(loop, name, issue.projectId);
  const news = { runId: run.id, title: run.title, detail: null, status: null, pauses: 0 };
  if (on) {
    // For an edit no one approved. A tracker that can't be read now is read again at the next look.
    const now = Option.getOrUndefined(yield* Effect.option(issues.read(issue)));
    if (now !== undefined && !reads(now, approved ?? has)) {
      // The owner may have approved it since the first read: the tracker is written before that.
      approved = yield* newer;
      if (!reads(now, approved ?? has)) {
        edited = yield* tell(loop, name, issue.projectId, {
          ...news,
          id: `${run.id}/edited/${keys.textDigest(now)}`,
          kind: "edited",
        });
      }
    }
  }
  if (approved === undefined) return { changed: null, edited };
  if (asked.merging !== undefined && on) {
    yield* tell(loop, name, issue.projectId, {
      ...news,
      id: `${run.id}/again/${asked.merging}`,
      kind: "again",
    });
  }
  const { url, title, body, at, answered = at } = approved;
  return { changed: { url, title, body, at, answered }, edited };
});
