import { EnvironmentId, OrchestratorMcpFailure, PeerLinkError } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as WorkflowAgentLinks from "./WorkflowAgentLinks.ts";

const isFailure = Schema.is(OrchestratorMcpFailure);

interface Call {
  readonly environmentId: string;
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
  readonly runtimeMode: string;
}

/** The other environment, played by the test: each tool answers from a list, in order. */
const peer = (
  answers: Record<string, ReadonlyArray<unknown>>,
  disabled?: string,
  capabilities: Record<string, boolean> = { workflowRoles: true },
  /** How resolving the link fails, in order, before it answers. */
  resolveFailures: ReadonlyArray<PeerLinkError["reason"]> = [],
) => {
  const failures = [...resolveFailures];
  const calls: Array<Call> = [];
  const left = new Map(Object.entries(answers).map(([tool, list]) => [tool, [...list]]));
  const layer = Layer.merge(
    Layer.succeed(
      PeerMcpClient.PeerMcpClient,
      PeerMcpClient.PeerMcpClient.of({
        call: (input) =>
          Effect.suspend(() => {
            calls.push({
              environmentId: input.environmentId,
              tool: input.tool,
              arguments: input.arguments,
              runtimeMode: input.limits.runtimeMode,
            });
            const answer = left.get(input.tool)?.shift();
            return isFailure(answer) ? Effect.fail(answer) : Effect.succeed(answer as never);
          }),
      }),
    ),
    Layer.mock(PeerLinks.PeerLinks)({
      disabled,
      resolve: () =>
        Effect.suspend(() => {
          const reason = failures.shift();
          return reason === undefined
            ? Effect.succeed({ capabilities } as never)
            : Effect.fail(new PeerLinkError({ reason, message: `Link ${reason}.` }));
        }),
    }),
  );
  return { calls, layer };
};

const input = {
  key: "run-1/write/0",
  origin: { runId: "run-1", workflow: "fix", step: "write" },
  title: "fix: write",
  prompt: "Write the fix.",
  outputSchema: { type: "object" },
  model: undefined,
  project: "/work/app",
  environment: "env-b",
  thread: undefined,
};
const run = (status: string) => ({ recentRuns: [{ runId: "turn-1", status }], items: [] });
const waited = { threadId: "thread-1", runId: "turn-1", status: "idle" };

const assistant = (position: number, runId: string, text: string) => ({
  type: "assistant_message",
  itemId: `item-${position}`,
  position,
  runId,
  text,
  textTruncated: false,
});
const page = (
  items: ReadonlyArray<ReturnType<typeof assistant>>,
  earlierPosition?: number | null,
  hasMore = false,
) => ({
  recentRuns: [],
  items,
  earlierPosition,
  hasMore,
  nextPosition: items.at(-1)?.position ?? null,
});

it.effect("starts a thread there by the project's folder, with the step's key as the request", () =>
  Effect.gen(function* () {
    const there = peer({
      t3_project_list: [
        { projects: [{ id: "p-other", workspaceRoot: "/work/other" }], nextCursor: 1 },
        { projects: [{ id: "p-app", workspaceRoot: "/work/app" }], nextCursor: null },
      ],
      t3_thread_launch: [{ threadId: "thread-1", runId: "turn-1" }],
    });
    const options = {
      workspace: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
      runtimeMode: "auto-accept-edits",
    } as const;
    const [turn, continued] = yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        Effect.all([
          links.start(
            { ...input, launch: options },
            "env-b",
            "workflow:k",
            EnvironmentId.make("env-a"),
          ),
          // A thread keeps how it started.
          links
            .start(
              { ...input, thread: "thread-1", launch: options },
              "env-b",
              "workflow:c",
              EnvironmentId.make("env-a"),
            )
            .pipe(Effect.flip),
        ]),
      ),
      there.layer,
    );
    assert.deepStrictEqual(turn, { threadId: "thread-1", turnId: "turn-1", environment: "env-b" });
    assert.include(continued.reason, "A continued `thread` keeps how it started");
    const launch = there.calls.at(-1);
    assert.deepStrictEqual(launch?.arguments, {
      projectId: "p-app",
      title: "fix: write",
      runtimeMode: "auto-accept-edits",
      workspaceStrategy: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
      message: "Write the fix.",
      outputSchema: { type: "object" },
      clientRequestId: "workflow:k",
      workflowRun: { environmentId: "env-a", runId: "run-1", workflow: "fix", step: "write" },
    });
    // The link's own access is the ceiling, not a mode narrower than it.
    assert.equal(launch?.runtimeMode, "full-access");
  }),
);

it.effect("starts a step with a role only where the machine holds it to the role", () =>
  Effect.gen(function* () {
    const reviewer = { ...input, origin: { ...input.origin, role: "reviewer" as const } };
    const answers = {
      t3_project_list: [
        { projects: [{ id: "p-app", workspaceRoot: "/work/app" }], nextCursor: null },
      ],
      t3_thread_launch: [{ threadId: "thread-1", runId: "turn-1" }],
    };
    const current = peer(answers);
    yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.start(reviewer, "env-b", "workflow:k", EnvironmentId.make("env-a")),
      ),
      current.layer,
    );
    assert.deepStrictEqual(current.calls.at(-1)?.arguments.workflowRun, {
      environmentId: "env-a",
      runId: "run-1",
      workflow: "fix",
      step: "write",
      role: "reviewer",
    });

    const older = peer(answers, undefined, {});
    const error = yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.start(reviewer, "env-b", "workflow:k", EnvironmentId.make("env-a")).pipe(Effect.flip),
      ),
      older.layer,
    );
    assert.include(error.reason, 'cannot hold a step to its role "reviewer"');
    assert.deepStrictEqual(older.calls, []);

    // A machine out of reach for a while is asked again; a link that is gone is not.
    const asleep = peer(answers, undefined, undefined, ["unreachable", "unreachable"]);
    yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.start(reviewer, "env-b", "workflow:k", EnvironmentId.make("env-a")),
      ),
      asleep.layer,
    ).pipe(Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))));
    assert.equal(asleep.calls.at(-1)?.tool, "t3_thread_launch");
    const gone = peer(answers, undefined, undefined, ["unknown_link", "unknown_link"]);
    const goneError = yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.start(reviewer, "env-b", "workflow:k", EnvironmentId.make("env-a")).pipe(Effect.flip),
      ),
      gone.layer,
    );
    assert.include(goneError.reason, "Link unknown_link.");
    assert.deepStrictEqual(gone.calls, []);

    // A step with no role starts there as before.
    yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.start(input, "env-b", "workflow:k", EnvironmentId.make("env-a")),
      ),
      older.layer,
    );
    assert.equal(older.calls.at(-1)?.tool, "t3_thread_launch");
  }),
);

it.effect("registers a folder that is not a project there yet", () =>
  Effect.gen(function* () {
    for (const [project, title] of [
      [input.project, "app"],
      ["/work/team\\api", "team\\api"],
      ["C:\\work\\app", "app"],
    ]) {
      const there = peer({
        t3_project_list: [{ projects: [], nextCursor: null }],
        t3_project_create: [{ id: "p-new", workspaceRoot: project }],
        t3_thread_launch: [{ threadId: "thread-1", runId: "turn-1" }],
      });
      yield* Effect.provide(
        Effect.flatMap(WorkflowAgentLinks.make, (links) =>
          links.start({ ...input, project }, "env-b", "workflow:k", EnvironmentId.make("env-a")),
        ),
        there.layer,
      );
      assert.deepStrictEqual(
        there.calls.map((call) => [call.tool, call.arguments.projectId ?? call.arguments.title]),
        [
          ["t3_project_list", undefined],
          ["t3_project_create", title],
          ["t3_thread_launch", "p-new"],
        ],
      );
    }
  }),
);

it.effect("continues a thread there as this step, on a machine that can take the step", () =>
  Effect.gen(function* () {
    const there = peer({ t3_thread_send: [{ threadId: "thread-1", runId: "turn-2" }] }, undefined, {
      workflowRoles: true,
      workflowStepContinue: true,
    });
    const check = { runId: "run-1", workflow: "fix", step: "check", role: "reviewer" } as const;
    const turn = yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.start(
          { ...input, origin: check, project: undefined, thread: "thread-1" },
          "env-b",
          "workflow:c",
          EnvironmentId.make("env-a"),
        ),
      ),
      there.layer,
    );
    assert.deepStrictEqual(turn, { threadId: "thread-1", turnId: "turn-2", environment: "env-b" });
    // The send names the step and the run, and where the run lives, so the machine there gives
    // the thread to it only if this link started the thread for this run.
    assert.deepStrictEqual(
      there.calls.map((call) => [call.tool, call.arguments.threadId, call.arguments.workflowRun]),
      [["t3_thread_send", "thread-1", { environmentId: "env-a", ...check }]],
    );
  }),
);

it.effect("sends one step's continuation of a thread there at a time", () =>
  Effect.gen(function* () {
    // The machine there names the step and sends in one call: two calls must not interleave.
    const release = yield* Deferred.make<void>();
    const firstSent = yield* Deferred.make<void>();
    const sends: Array<unknown> = [];
    const layer = Layer.merge(
      Layer.succeed(
        PeerMcpClient.PeerMcpClient,
        PeerMcpClient.PeerMcpClient.of({
          call: (call) =>
            Effect.suspend(() => {
              sends.push(call.arguments.workflowRun);
              return sends.length === 1
                ? Deferred.succeed(firstSent, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.as({ threadId: "thread-1", runId: "turn-2" } as never),
                  )
                : Effect.succeed({ threadId: "thread-1", runId: "turn-3" } as never);
            }),
        }),
      ),
      Layer.mock(PeerLinks.PeerLinks)({
        disabled: undefined,
        resolve: () =>
          Effect.succeed({
            capabilities: { workflowRoles: true, workflowStepContinue: true },
          } as never),
      }),
    );
    yield* Effect.gen(function* () {
      const links = yield* WorkflowAgentLinks.make;
      const continueAs = (step: string) =>
        links.start(
          { ...input, origin: { ...input.origin, step }, project: undefined, thread: "thread-1" },
          "env-b",
          `workflow:${step}`,
          EnvironmentId.make("env-a"),
        );
      const first = yield* Effect.forkChild(continueAs("check"));
      const second = yield* Effect.forkChild(continueAs("verify"));
      yield* Deferred.await(firstSent);
      // The second has every chance to send while the first is still waiting on the machine there.
      for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;
      assert.lengthOf(sends, 1);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      assert.deepStrictEqual(
        sends.map((sent) => (sent as { step: string }).step),
        ["check", "verify"],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("refuses to continue a thread on an older machine, sending nothing", () =>
  Effect.gen(function* () {
    // It would ignore the step and run the turn as the step before.
    const there = peer({ t3_thread_send: [{ threadId: "thread-1", runId: "turn-2" }] });
    const error = yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.start(
          { ...input, project: undefined, thread: "thread-1" },
          "env-b",
          "workflow:c",
          EnvironmentId.make("env-a"),
        ),
      ),
      there.layer,
    ).pipe(Effect.flip);
    assert.include(error.reason, "cannot give thread thread-1 to this step");
    assert.deepStrictEqual(there.calls, []);
  }),
);

it.effect("asks the step's own thread there again for the result it owes", () =>
  Effect.gen(function* () {
    // A correction: the thread this step launched there, which already runs as this step. An
    // older machine is asked as before; one that can take the step is told it, and checks it.
    for (const capabilities of [
      { workflowRoles: true },
      { workflowRoles: true, workflowStepContinue: true },
    ]) {
      const there = peer(
        { t3_thread_send: [{ threadId: "thread-1", runId: "turn-2" }] },
        undefined,
        capabilities,
      );
      const turn = yield* Effect.provide(
        Effect.flatMap(WorkflowAgentLinks.make, (links) =>
          links.start(
            { ...input, project: undefined, thread: "thread-1", correction: true },
            "env-b",
            "workflow:c",
            EnvironmentId.make("env-a"),
          ),
        ),
        there.layer,
      );
      assert.deepStrictEqual(turn, {
        threadId: "thread-1",
        turnId: "turn-2",
        environment: "env-b",
      });
      assert.deepStrictEqual(
        there.calls.map((call) => [call.tool, call.arguments.threadId, call.arguments.workflowRun]),
        [
          [
            "t3_thread_send",
            "thread-1",
            capabilities.workflowStepContinue === true
              ? { environmentId: "env-a", ...input.origin }
              : undefined,
          ],
        ],
      );
    }
  }),
);

it.effect("does not start anything while a policy turns links off", () =>
  Effect.gen(function* () {
    const there = peer({}, "Example Corp turned linked environments off.");
    const error = yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.start(input, "env-b", "workflow:k", EnvironmentId.make("env-a")),
      ),
      there.layer,
    ).pipe(Effect.flip);
    assert.match(error.reason, /Example Corp/);
    assert.deepStrictEqual(there.calls, []);
  }),
);

it.effect("waits in pieces, rides out a dropped route, and returns the output and reply", () =>
  Effect.gen(function* () {
    const there = peer({
      t3_thread_wait: [
        { ...waited, timedOut: true },
        new OrchestratorMcpFailure({ code: "orchestration_error", message: "unreachable" }),
        { ...waited, timedOut: false, output: { branch: "fix/1" } },
      ],
      t3_thread_read: [
        run("completed"),
        {
          recentRuns: [],
          hasMore: false,
          nextPosition: null,
          items: [
            { type: "assistant_message", runId: "turn-0", text: "earlier", textTruncated: false },
            {
              type: "assistant_message",
              runId: "turn-1",
              itemId: "item-9",
              text: "Done, ",
              textTruncated: true,
              nextTextOffset: 6,
            },
          ],
        },
        { recentRuns: [], items: [{ text: "pushed.", textTruncated: false }] },
      ],
    });
    const result = yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.result({ threadId: "thread-1", turnId: "turn-1" }, "env-b"),
      ),
      there.layer,
    ).pipe(Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))));
    assert.deepStrictEqual(result, {
      ending: "completed",
      detail: "",
      reply: "Done, pushed.",
      output: { branch: "fix/1" },
    });
    assert.equal(there.calls.filter((call) => call.tool === "t3_thread_wait").length, 3);
  }),
);

it.effect("a restarted turn there gives the result of the turn that continued it", () =>
  Effect.gen(function* () {
    for (const newer of [0, 50]) {
      const history = [
        ...Array.from({ length: newer }, (_, index) => ({
          runId: `newer-${index}`,
          status: "completed",
        })),
        { runId: "turn-2", status: "completed" },
        { runId: "turn-1", status: "interrupted" },
      ];
      const there = peer({
        t3_thread_wait: [
          { ...waited, runId: "turn-2", status: "completed", timedOut: false, output: { pr: 7 } },
        ],
        t3_thread_read: [
          { recentRuns: history.slice(0, 50), items: [] },
          page([assistant(3, "turn-2", "Done, pushed.")]),
        ],
      });
      const result = yield* Effect.provide(
        Effect.flatMap(WorkflowAgentLinks.make, (links) =>
          links.result({ threadId: "thread-1", turnId: "turn-1" }, "env-b"),
        ),
        there.layer,
      );
      assert.deepStrictEqual(result, {
        ending: "completed",
        detail: "",
        reply: "Done, pushed.",
        output: { pr: 7 },
      });
    }
  }),
);

it.effect("a turn someone stopped there is stopped, and a refused link fails at once", () =>
  Effect.gen(function* () {
    const stopped = peer({
      t3_thread_wait: [{ ...waited, timedOut: false }],
      t3_thread_read: [run("interrupted")],
      t3_thread_interrupt: [{ threadId: "thread-1", runId: "turn-1", status: "interrupted" }],
    });
    const result = yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.result({ threadId: "thread-1", turnId: "turn-1" }, "env-b"),
      ),
      stopped.layer,
    );
    assert.deepStrictEqual(result, { ending: "stopped", detail: "interrupted", reply: "" });
    // Stopping names the step's turn, so a person's turn on that thread keeps going.
    yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.interrupt("thread-1", "env-b", "turn-1"),
      ),
      stopped.layer,
    );
    assert.deepInclude(stopped.calls.at(-1)?.arguments, { threadId: "thread-1", runId: "turn-1" });

    const revoked = peer({
      t3_thread_wait: [
        new OrchestratorMcpFailure({ code: "capability_denied", message: "link revoked" }),
      ],
    });
    const error = yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.result({ threadId: "thread-1", turnId: "turn-1" }, "env-b"),
      ),
      revoked.layer,
    ).pipe(Effect.flip);
    assert.match(error.reason, /link revoked/);
    assert.equal(revoked.calls.length, 1);
  }),
);

it.effect("a turn that ended without its result is waited past until a later turn gives it", () =>
  Effect.gen(function* () {
    const there = peer({
      t3_thread_wait: [
        // The turn ended. The agent is waiting to be woken, and has submitted nothing.
        { ...waited, timedOut: false },
        // Quiet for five minutes, in 45 s pieces. A turn that woke in between is under way...
        ...Array.from({ length: 7 }, () => ({ ...waited, timedOut: true })),
        // ...so the wait starts over, and that turn submits.
        { ...waited, timedOut: false, output: { head: "abc" } },
      ],
      t3_thread_read: [
        run("completed"),
        { recentRuns: [{ runId: "turn-2", status: "running" }], items: [] },
        { recentRuns: [], hasMore: false, nextPosition: null, items: [] },
      ],
    });
    const result = yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.result({ threadId: "thread-1", turnId: "turn-1" }, "env-b", {
          quiet: Duration.minutes(5),
        }),
      ),
      there.layer,
    ).pipe(Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))));
    assert.deepStrictEqual(result.output, { head: "abc" });
    const waits = there.calls.filter((call) => call.tool === "t3_thread_wait");
    assert.isTrue(waits.slice(1).every((call) => call.arguments.untilOutput === true));
    assert.isTrue(waits.every((call) => Number(call.arguments.timeoutMs) <= 45_000));
  }),
);

it.effect("a thread that stays quiet gives the turn back without a result", () =>
  Effect.gen(function* () {
    const there = peer({
      t3_thread_wait: [
        { ...waited, timedOut: false },
        ...Array.from({ length: 7 }, () => ({ ...waited, timedOut: true })),
      ],
      t3_thread_read: [
        run("completed"),
        // Nothing has run since the turn the step knows.
        run("completed"),
        { recentRuns: [], hasMore: false, nextPosition: null, items: [] },
      ],
    });
    const result = yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.result({ threadId: "thread-1", turnId: "turn-1" }, "env-b", {
          quiet: Duration.minutes(5),
        }),
      ),
      there.layer,
    ).pipe(Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))));
    assert.deepStrictEqual(result, { ending: "completed", detail: "", reply: "" });
  }),
);

it.effect("a cancellation stop asks once and distinguishes missing turns from link failures", () =>
  Effect.gen(function* () {
    const cases = [
      { code: "thread_not_found", ended: true, final: true },
      { code: "run_not_found", ended: true, final: true },
      { code: "capability_denied", ended: false, final: true },
      { code: "invalid_request", ended: false, final: true },
      { code: "orchestration_error", ended: false, final: false },
    ] as const;
    for (const { code, ended, final } of cases) {
      const there = peer({
        t3_thread_interrupt: [new OrchestratorMcpFailure({ code, message: code })],
      });
      const stop = Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.interrupt("thread-1", "env-b", "turn-1", { once: true }),
      ).pipe(Effect.provide(there.layer));
      if (ended) {
        assert.strictEqual(yield* stop, "ended");
      } else {
        assert.strictEqual((yield* Effect.flip(stop)).final, final);
      }
      assert.lengthOf(there.calls, 1);
    }
  }),
);
