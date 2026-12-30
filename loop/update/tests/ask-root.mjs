// Writes the question of a root command's run, as V3 Studio gives it once answered, to standard output.
// `ask-root.mjs RUN COMMAND [STEP]`: the run, what the command has, and what differs in the answer. What
// STEP has as `then` changes the command once the card was written. A Yes is signed by `phone`, one of
// phone.mjs's, or by the one `signer` names, null for none; `signs` is what differs in what it signs.
import * as NodeOS from "node:os";

import { rootBody, rootProblem } from "../../workflows/lib/rootCard.ts";
import { sign } from "./phone.mjs";

const [run, has, differs = "{}"] = process.argv.slice(2);
const command = {
  does: "It tries a made-up command.",
  reason: "To see that it runs once.",
  machine: NodeOS.hostname(),
  scripts: [],
  minutes: 5,
  ...JSON.parse(has),
};
const {
  then,
  minutesAgo = 0,
  status = "completed",
  choice = "Run it",
  signer = choice === "No" ? null : "phone",
  signs = {},
  ...answer
} = JSON.parse(differs);
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const problem = rootProblem(command);
if (problem !== undefined) throw new Error(problem.text);

const title = "Run a command as root?";
const choices = [
  { value: "Run it", description: "Once, exactly as written." },
  { value: "No", description: "Nothing runs." },
];
const body = rootBody(command);
const signedAt = `${ago(signs.minutesAgo ?? 0).slice(0, 19)}Z`;
const signed = {
  server: NodeOS.hostname(),
  run,
  question: "root",
  asking: "asking-1",
  choice,
  signedAt,
  title,
  body,
  ...signs,
};
const texts = ["server", "run", "question", "asking", "choice", "signedAt", "title", "body"]
  .map((name) => signed[name])
  .concat(choices.flatMap(({ value, description }) => [value, description]));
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
        choice,
        asking: "asking-1",
        answeredBySession: "phone",
        answeredAt: ago(minutesAgo),
        ...(signer === null ? {} : { signature: sign(signer, texts), signedAt }),
        ...answer,
      },
      request: {
        kind: "root",
        title,
        choices: choices.map(({ value }) => value),
        choiceDetails: choices,
        data: { command: { ...command, ...then }, body },
      },
    },
    project: null,
  }),
);
