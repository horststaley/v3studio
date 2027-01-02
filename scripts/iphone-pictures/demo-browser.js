// A dispatcher with a page open in its chat's browser, placed beside demo-workflow.js for a walk that
// shows it. The stand-in agent opens what the message names.
/* global T3, Effect, Schema */
const { agent, workflow, sleep, title } = T3;

export const browser = workflow(
  "demo-browser",
  {
    version: 1,
    title: "A dispatcher's errand",
    payload: Schema.Struct({ project: Schema.String, chat: Schema.String, page: Schema.String }),
    listed: "background",
  },
  Effect.fn(function* ({ project, chat, page }) {
    yield* title(chat);
    const first = yield* agent.try("look", {
      role: "dispatcher",
      project,
      model: { instanceId: "claudeAgent", model: "claude-opus-5-6" },
      title: chat,
      brief: `Look up which Node.js to use: ${page}`,
    });
    const threadId = first.thread?.threadId;
    if (threadId === undefined) return;
    // A tab that no agent has used for 30 minutes closes, and a walk takes longer.
    for (let round = 1; round <= 9; round++) {
      yield* sleep(`rest/${round}`, "20 minutes");
      yield* agent.try(`look/${round}`, {
        role: "dispatcher",
        thread: { threadId },
        brief: `Look again, in case it changed: ${page}`,
      });
    }
  }),
);
