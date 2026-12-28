// The questions waiting on the demo server, which loads this from its workflows folder and hands it
// these globals.
/* global T3, Effect, Schema */
const { workflow, ask, step, title, subject } = T3;

const Demo = Schema.Struct({ kind: Schema.String, ticket: Schema.optional(Schema.Unknown) });

/** A merge question as the loop asks it, whose third answer sends the version back. */
const askMerge = (name, ticket, pull) =>
  ask(name, {
    kind: "merge",
    title: `Merge ${ticket}?`,
    choices: [
      {
        value: "Merge",
        description: "CI passed and every reviewer approved. Merges exactly this version.",
      },
      { value: "Hold", description: "Don't merge it; the run stops." },
      {
        value: "Send it back",
        description: "Type what to change. Then everything is checked again.",
        requireReason: true,
      },
    ],
    data: {
      head: String(pull).repeat(20),
      body: `Merge demo/garden#${pull} into main at ${String(pull).repeat(20)}`,
      advice: { choice: "Send it back" },
    },
  });

const said = (name, round, text, points = []) =>
  step(
    name,
    {
      returns: Schema.Void,
      label: { title: text, group: `Round ${round}`, outcome: () => ({ text, points }) },
    },
    Effect.void,
  );

export const demo = workflow(
  "demo-ticket",
  {
    version: 1,
    title: "Work on a ticket",
    payload: Demo,
    asks: { merge: "Merge this?", design: "Is the design right?", naming: "Naming" },
  },
  Effect.fn(function* ({ kind, ticket }) {
    if (ticket !== undefined) yield* subject(ticket);
    if (kind === "merge") {
      yield* title("DEMO-12: Show the week's rain on the garden page");
      yield* ask("merge", {
        kind: "merge",
        title: "Merge DEMO-12, the week's rain on the garden page?",
        choices: [
          {
            value: "Merge it",
            description: "Both reviewers found nothing and every check passed.",
          },
          {
            value: "Not yet",
            description: "Leave the pull request open and tell the builder why.",
            requireReason: true,
          },
        ],
        data: {
          body: "## What it changes\n\nThe garden page shows rain for the last seven days, with a bar for each day.\n\n- Days without a reading say so instead of showing zero.\n- The total is under the chart.\n\n## Checks\n\n2 reviews, no findings. 214 tests pass.",
        },
      });
    } else if (kind === "design") {
      yield* title("DEMO-15: Water the beds by weather");
      yield* ask("design", {
        kind: "design",
        title: "Is this design right for DEMO-15?",
        choices: [
          { value: "Approve", description: "Build it as written." },
          { value: "Change it", description: "Say what to change.", requireReason: true },
        ],
        data: {
          body: `## Design\n\n${Array.from({ length: 14 }, (_, index) => `${index + 1}. The controller reads the forecast at 5 am and waters only the beds that will stay dry. If the forecast is missing it uses yesterday's.`).join("\n\n")}`,
        },
      });
    } else if (kind === "sent-back") {
      yield* title("DEMO-21: Show the frost dates");
      yield* said("ci/1", 1, "CI passed");
      yield* said("review/1", 1, "Both reviewers approved");
      yield* said("fix/1", 1, "Opus 5.6 pushed a fix for what you sent back", [
        "You asked: “Name the month too, and say when a date is only a guess.”",
      ]);
      yield* said("ci/2", 2, "CI passed");
      yield* said("review/2", 2, "Both reviewers approved");
      yield* askMerge("frost", "DEMO-21, the frost dates", 21);
    } else if (kind === "advised") {
      yield* title("DEMO-24: Remind me to sow");
      yield* askMerge("advised", "DEMO-24, the sowing reminders", 24);
    } else {
      yield* title("DEMO-18: Name the beds");
      yield* ask("naming", {
        kind: "naming",
        title: "Can two beds have the same name?",
        choices: ["No, names are unique", "Yes, that's fine"],
      });
    }
  }),
);
