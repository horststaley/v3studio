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
  /** The newer text the owner approved, and when their Yes was kept; null when there is none. */
  changed: Schema.NullOr(
    Schema.Struct({
      url: Schema.String,
      title: Schema.String,
      body: Schema.String,
      at: Schema.String,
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
  let seq: number | undefined;
  yield* store.entry(keys.dispatcherWatched(name), Watched).update((state) => {
    // Before the watcher's first look there is nowhere to queue it: a later look tells it.
    if (Option.isNone(state) || state.value.project !== projectId) {
      return Option.getOrUndefined(state);
    }
    const next = queueOnce(state.value, event);
    seq = next === state.value ? undefined : state.value.next;
    return next;
  });
  if (seq === undefined) return false;
  yield* signal({ workflow: "loop-dispatcher", channel: `events/${name}` }, null, {
    id: `${name}/${projectId}/${event.id}`,
  });
  return true;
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
  /** Whether to read the tracker too, for an edit no one approved. */
  readonly tracker: boolean;
  /** The round whose merge the owner already said yes to, if they did. */
  readonly merging?: number | undefined;
}) {
  const { loop, name, issue, run, has } = asked;
  const newer = approvedSince(name, issue, has, asked.known);
  let approved = yield* newer;
  let edited = false;
  const on = yield* dispatcherOn(loop, name, issue.projectId);
  const news = { runId: run.id, title: run.title, detail: null, status: null, pauses: 0 };
  if (asked.tracker && on) {
    // One that can't be read now is looked at again before the next step.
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
  const { url, title, body, at } = approved;
  return { changed: { url, title, body, at }, edited };
});
