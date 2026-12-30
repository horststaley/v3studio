// Writes the question of the setup run, as V3 Studio gives it once answered, to standard output.
// `ask.mjs CARDS CARD [JSON]`: the shared card examples, which one, and what differs in the step.
import * as NodeFS from "node:fs";

const [cards, at, differs = "{}"] = process.argv.slice(2);
const { settings, cards: shown } = JSON.parse(NodeFS.readFileSync(cards, "utf8"));
const { change, body } = shown[Number(at)];
const { data, ...step } = JSON.parse(differs);
console.log(
  JSON.stringify({
    run: { runId: "run-1", workflow: "loop-project-setup", status: "running" },
    step: {
      name: "setup",
      kind: "ask",
      status: "completed",
      threadId: null,
      environmentId: null,
      asking: "asking-1",
      result: { choice: "Set up", asking: "asking-1", answeredBySession: "phone", ...step },
      request: {
        kind: "project",
        data: { settings: { ...settings, ...change }, body: body.join("\n"), ...data },
      },
    },
    project: null,
  }),
);
