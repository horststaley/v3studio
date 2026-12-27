// The questions waiting on the demo server, which loads this from its workflows folder and hands it
// these globals.
/* global T3, Effect, Schema */
const { workflow, ask, title, subject } = T3;

const Demo = Schema.Struct({ kind: Schema.String, ticket: Schema.optional(Schema.Unknown) });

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
