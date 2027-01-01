import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as Workflows from "../../../apps/server/src/workflows/Workflows.ts";
import { readSignedQuestion } from "../../../packages/client-runtime/src/signedAnswer.ts";
import cards from "../../warden/tests/login-cards.json" with { type: "json" };
import { loginBody, type LoginUse } from "../lib/loginCard.ts";
import { world as studio } from "./dispatcher-harness.ts";

const TIMEOUT = 60_000;
const PHONE = { label: "phone", sessionId: "phone" };
const TAB = cards.use as LoginUse;
const KEY = { ...cards.use, target: { server: "orders", header: "X-Api-Key", scope: "all" } };
type Service = Workflows.Workflows["Service"];

let starts = 0;
const begin = Effect.fn("test.begin")(function* (workflows: Service, use: object) {
  const { runId } = yield* workflows.start(
    "loop-login",
    { use },
    { idempotencyKey: `login-${++starts}` },
  );
  yield* workflows
    .waitFor(runId, (run) => run.endedAt !== null || run.detail === "login")
    .pipe(Effect.timeout("30 seconds"));
  return runId;
});
const answer = Effect.fn("test.answer")(function* (
  workflows: Service,
  runId: string,
  choice: string,
) {
  const [question] = (yield* workflows.get(runId)).questions;
  // The warden alone checks a signature; V3 Studio only wants one beside a Yes.
  const signedAt = `${DateTime.formatIso(yield* DateTime.now).slice(0, 19)}Z`;
  const signature = choice === "No" ? {} : { signature: "30".repeat(70), signedAt };
  const asking = question!.asking!;
  yield* workflows.answer(runId, "login", { choice, asking, ...signature }, PHONE);
  return question!;
});
const ended = (workflows: Service, runId: string) =>
  workflows.waitFor(runId, (run) => run.endedAt !== null).pipe(Effect.timeout("30 seconds"));

const inStudio = <A, E>(
  body: (workflows: Service) => Effect.Effect<A, E, Workflows.Workflows>,
): Promise<A> => {
  const w = studio(undefined);
  return w.run(
    Effect.andThen(
      w.migrate,
      w.serve(
        Effect.flatMap(Workflows.Workflows, body),
        NodePath.join(import.meta.dirname, "signing-in.ts"),
      ),
    ),
  );
};

describe("one use of a stored login", () => {
  it.each([
    [TAB, ["Yes, once", "Yes, for this thread", "No"]],
    // A key saved in the settings outlives the thread, so no Yes for it says otherwise.
    [KEY, ["Yes, once", "No"]],
  ])(
    "asks with exactly the use and its text, and stays until it is told how it went",
    (use, choices) =>
      inStudio(
        Effect.fn(function* (workflows) {
          const runId = yield* begin(workflows, use);
          const question = yield* answer(workflows, runId, "Yes, once");
          expect(question.request).toMatchObject({ kind: "login", choices });
          expect((question.request as { data: unknown }).data).toEqual({
            use,
            body: loginBody(use as LoginUse),
          });
          expect(readSignedQuestion(question)?.body).toBe(loginBody(use as LoginUse));
          yield* workflows
            .waitFor(runId, (run) => run.detail === "done")
            .pipe(Effect.timeout("30 seconds"));
          expect((yield* workflows.get(runId)).run.endedAt).toBeNull();
          yield* workflows.signal(
            { runId, wait: "done" },
            { used: true, text: "Signed in." },
            { id: "done" },
          );
          const run = yield* ended(workflows, runId);
          expect(run.result).toEqual({ state: "used", text: "Signed in." });
        }),
      ),
    TIMEOUT,
  );

  it(
    "ends at once on a No, and when the question is taken back",
    () =>
      inStudio(
        Effect.fn(function* (workflows) {
          const no = yield* begin(workflows, TAB);
          yield* answer(workflows, no, "No");
          expect((yield* ended(workflows, no)).result).toMatchObject({ state: "declined" });
          const gone = yield* begin(workflows, TAB);
          yield* workflows.withdraw(gone, "login", { by: "the agent" });
          expect((yield* ended(workflows, gone)).result).toMatchObject({ state: "declined" });
        }),
      ),
    TIMEOUT,
  );

  it(
    "puts up no card for what it can't show whole",
    () =>
      inStudio(
        Effect.fn(function* (workflows) {
          const runId = yield* begin(workflows, { ...TAB, reason: "a\nSite: other.example" });
          const { run, questions } = yield* workflows.get(runId);
          expect(run.status).toBe("stopped");
          expect(questions).toEqual([]);
        }),
      ),
    TIMEOUT,
  );
});
