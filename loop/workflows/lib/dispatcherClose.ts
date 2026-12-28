// A project's dispatcher asks the owner to close one of its tickets, as done or as cancelled. The
// server's `t3_dispatch` starts one of these runs for the dispatcher's thread; its card asks the
// owner, and only their Yes moves the ticket.
import { inline, spelled } from "./briefs.ts";
import * as keys from "./keys.ts";
import { type Loop, readProject } from "./projects.ts";

const { workflow, step, ask, stop, issues, within } = T3;
type IssueDetail = typeof T3.IssueDetail.Type;
/** What a workflow's body runs with. */
type InRun = ReturnType<typeof T3.sleep> extends Effect.Effect<void, never, infer R> ? R : never;
/** What a step's own code may use. */
type InStep =
  Parameters<typeof T3.step>[2] extends Effect.Effect<unknown, unknown, infer R> ? R : never;
type Acting = { readonly name: string; readonly project: string };

/** The workflow of a dispatcher's requests to close a ticket, whose ends the watcher tells it of. */
export const CLOSES = "loop-dispatcher-close";
const WAITS = "7 days";

/** What the trackers call the state of a ticket that won't be done, and why it closed. */
const CANCELLED = /^(cancell?ed|not[ -]planned)$/i;

/** The tracker's own state for `as`, or undefined when it has none. */
export const closedState = (
  states: ReadonlyArray<{
    readonly category: string;
    readonly name: string;
    readonly closeReason?: string | undefined;
  }>,
  as: "Done" | "Cancelled",
  /** The state the project's settings call done. */
  done: string,
) => {
  const closed = states.filter((state) => state.category === "closed" && state.name !== done);
  return as === "Done"
    ? states.find((state) => state.category === "closed" && state.name === done)?.name
    : (
        closed.find((state) => CANCELLED.test(state.name)) ??
        // A team may name it in its own words. Linear counts its duplicates as cancelled too.
        closed.find(
          (state) => CANCELLED.test(state.closeReason ?? "") && !/^duplicate$/i.test(state.name),
        )
      )?.name;
};

export const dispatcherClose = (
  loop: Loop,
  /** The entry whose dispatcher is on and going for a V3 Studio project, as a step. */
  acting: (asked: { readonly projectId: string }) => Effect.Effect<Acting | null, never, InRun>,
  the: {
    /** The same, read inside a step. */
    readonly actingNow: (projectId: string) => Effect.Effect<Acting | null, never, InStep>;
    readonly ownTicket: (
      who: Acting,
      ticket: { readonly project: string; readonly url: string },
      detail: IssueDetail,
    ) => ReturnType<typeof issues.bound>;
    /** Whether a run of the ticket is going. */
    readonly isGoing: (name: string, issue: IssueDetail) => Effect.Effect<boolean, never, InStep>;
    /** Said when the dispatcher was turned off since the run began. */
    readonly off: string;
  },
) => {
  /** The ticket at `url` with the state it would move to, or why it can't be closed now. */
  const closable = Effect.fn("closable")(function* (
    who: Acting,
    url: string,
    as: "Done" | "Cancelled",
    moving: boolean,
  ) {
    const ticket = { project: who.project, url };
    const detail = yield* issues.read(ticket);
    if (!(yield* the.ownTicket(who, ticket, detail))) {
      return { refused: `${detail.displayKey} isn't one of your project's tickets` };
    }
    const { done } = yield* readProject(loop, who.name);
    const state = closedState(detail.states, as, done);
    if (detail.state.category === "closed") {
      // The step that moves it may have, before it was run again.
      return moving && detail.state.name === state
        ? { detail, state }
        : { refused: `${detail.displayKey} is closed` };
    }
    if (state === undefined) {
      return { refused: `${detail.displayKey}'s tracker has no closed state for ${as}` };
    }
    // Its run would move it again, to started or to done.
    if (yield* the.isGoing(who.name, detail)) {
      return { refused: `${detail.displayKey}'s run is still going: end the run first` };
    }
    return { detail, state };
  });

  return workflow(
    CLOSES,
    {
      version: 1,
      title: "A ticket to close",
      description: "Asks the owner to close a ticket of a project's dispatcher, then closes it.",
      outcome: (done: { readonly text: string }) => done.text,
      payload: Schema.Struct({
        /** The V3 Studio project of the dispatcher's thread. */
        projectId: Schema.String,
        /** The ticket, by its web address. */
        ticket: Schema.String,
        as: Schema.Literals(["Done", "Cancelled"]),
        /** Why, in the dispatcher's own words. */
        why: Schema.String,
      }),
      asks: { close: "Close a ticket" },
    },
    Effect.fn(function* ({ projectId, ticket, as, why }) {
      yield* T3.title(`Close a ticket as ${as}`);
      const who = yield* acting({ projectId });
      if (who === null) {
        return yield* stop(
          "Only a project's dispatcher, while it is on, asks to close its tickets",
        );
      }
      const before = yield* step(
        "before",
        {
          returns: Schema.Union([
            Schema.Struct({ refused: Schema.String }),
            Schema.Struct({
              displayKey: Schema.String,
              title: Schema.String,
              url: Schema.String,
              state: Schema.String,
            }),
          ]),
          label: { title: "Reading the ticket", bookkeeping: true },
        },
        Effect.gen(function* () {
          const found = yield* closable(who, ticket, as, false);
          if (found.refused !== undefined) return { refused: found.refused };
          const { detail, state } = found;
          return { displayKey: detail.displayKey, title: detail.title, url: detail.url, state };
        }),
      );
      if ("refused" in before) return yield* stop(before.refused);
      const { displayKey, state } = before;
      yield* T3.title(`Close ${displayKey} as ${as}`);
      const answer = yield* ask("close", {
        kind: "close",
        title: `Close ${displayKey} as ${as}?`,
        choices: [
          { value: "Yes", description: `Move it to ${state} in the tracker.` },
          { value: "No", description: "Leave it open; nothing changes." },
        ],
        data: {
          body: `${displayKey}: ${inline(spelled(before.title))}\n\nThe dispatcher says why: ${inline(spelled(why))}`,
        },
        links: /^https?:\/\//.test(before.url) ? [{ label: displayKey, url: before.url }] : [],
        timeout: WAITS,
      });
      if (Option.isNone(answer)) {
        return { text: `The owner didn't answer within ${WAITS}, so ${displayKey} stays open` };
      }
      if (answer.value.choice !== "Yes") {
        return { text: `The owner said no, so ${displayKey} stays open` };
      }
      // Only an app the owner signed in to records a session: a Yes from the CLI, an MCP client
      // or a thread is no one's.
      const session = answer.value.answeredBySession;
      if (typeof session !== "string" || session === "") {
        return {
          text: `${displayKey} stays open: the Yes came from no app the owner signed in to`,
        };
      }
      // In turn with the project's starts: none starts the ticket's run between the look and the move.
      const closed = yield* within(
        keys.dispatcherTurns(projectId),
        { limit: 1 },
        step.try(
          "move",
          {
            returns: Schema.Union([
              Schema.Struct({ refused: Schema.String }),
              Schema.Struct({ state: Schema.String }),
            ]),
            retry: { times: 3, schedule: Schedule.exponential("1 second") },
            label: { title: `Moving ${displayKey} to ${state}` },
          },
          Effect.gen(function* () {
            // The card may have waited days: moved for the dispatcher and ticket as they are now,
            // and only to the state the owner read.
            const now = yield* the.actingNow(projectId);
            if (now === null) return { refused: the.off };
            const found = yield* closable(now, ticket, as, true);
            if (found.refused !== undefined) return { refused: found.refused };
            if (found.state !== state) {
              return {
                refused: `its state for ${as} is ${found.state} now, not ${state}: ask again`,
              };
            }
            if (found.detail.state.name !== state) {
              yield* issues.setState({ project: now.project, url: ticket }, state);
            }
            return { state };
          }),
        ),
      );
      if (closed.outcome === "failed") {
        return { text: `${displayKey} isn't closed: the tracker refused it: ${closed.reason}` };
      }
      return "refused" in closed.value
        ? { text: `${displayKey} isn't closed: ${closed.value.refused}` }
        : { text: `The owner said yes: ${displayKey} is ${state} now` };
    }),
  );
};
