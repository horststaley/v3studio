// Writes the question of a root command's run, as V3 Studio gives it once answered, to standard output.
// `ask-root.mjs RUN COMMAND [STEP]`: the run, what the command has, and what differs in the answer. What
// STEP has as `then` changes the command once the card was written.
import * as NodeOS from "node:os";

import { rootBody, rootProblem } from "../../workflows/lib/rootCard.ts";

const [run, has, differs = "{}"] = process.argv.slice(2);
const command = {
  does: "It tries a made-up command.",
  reason: "To see that it runs once.",
  machine: NodeOS.hostname(),
  scripts: [],
  minutes: 5,
  ...JSON.parse(has),
};
const { then, minutesAgo = 0, status = "completed", ...answer } = JSON.parse(differs);
const problem = rootProblem(command);
if (problem !== undefined) throw new Error(problem.text);
console.log(
  JSON.stringify({
    run: { runId: run, workflow: "loop-root-command", status: "running" },
    step: {
      name: "root",
      kind: "ask",
      status,
      threadId: null,
      environmentId: null,
      asking: "asking-1",
      result: {
        choice: "Run it",
        asking: "asking-1",
        answeredBySession: "phone",
        answeredAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
        ...answer,
      },
      request: {
        kind: "root",
        data: { command: { ...command, ...then }, body: rootBody(command) },
      },
    },
    project: null,
  }),
);
