// Stand-ins for the Studio chat's own workflows. The server offers the chat where the first one is, and
// the second keeps one of its cards open, under a name of its own: the real one can't be started from outside.
// demo-loop.ts puts them below demo-workflow.js, whose names they use.
/* global T3, Effect, Schema, changeBody, workflow, ask, title, subject */

export const studio = workflow(
  "loop-studio",
  { version: 1, title: "The Studio chat", listed: "background", payload: Schema.Struct({}) },
  // The demo's chat is there already, so nothing starts this.
  () => T3.skip("The chat is there"),
);

export const studioCard = workflow(
  "demo-studio-change",
  {
    version: 1,
    title: "A change of a project's settings",
    listed: "background",
    payload: Schema.Struct({ threadId: Schema.String }),
    asks: { settings: "Change a project's settings" },
  },
  Effect.fn(function* ({ threadId }) {
    yield* title("Settings of Garden");
    yield* subject({ threadId });
    const answer = yield* ask("change", {
      kind: "settings",
      title: "Change the workflow settings of Garden?",
      choices: [
        {
          value: "Yes, change them",
          description: "Saved at once. Runs under way keep what they started with.",
        },
        { value: "No", description: "Nothing changes." },
      ],
      data: {
        body: changeBody([
          { field: "rounds", before: 5, after: 3 },
          { field: "timeout_question", before: "7 days", after: "3 days" },
        ]),
      },
    });
    return answer.value?.choice ?? "No";
  }),
);
