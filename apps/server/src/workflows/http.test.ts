import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthSessionId,
  type AuthEnvironmentScope,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  EnvironmentId,
  ProjectId,
  type RepositoryIdentity,
  ThreadId,
  WorkflowRunStepNames,
  WorkflowRunStepRead,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as WorkflowHttp from "./http.ts";
import type { WorkflowRun, WorkflowStep } from "./WorkflowStore.ts";
import * as Workflows from "./Workflows.ts";

class WorkflowTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.workflows,
) {}

const decodeStep = Schema.decodeUnknownSync(Schema.toCodecJson(WorkflowRunStepRead));
const decodeNames = Schema.decodeUnknownSync(Schema.toCodecJson(WorkflowRunStepNames));

/** An identity as the resolver makes one: `[remote, url, canonical key, display name]`. */
type Remote = readonly [string, string, string, string?];
const identity = (primary: Remote, origin?: Remote): RepositoryIdentity => ({
  canonicalKey: primary[2],
  locator: { source: "git-remote", remoteName: primary[0], remoteUrl: primary[1] },
  ...(primary[3] === undefined ? {} : { displayName: primary[3] }),
  ...(origin === undefined
    ? {}
    : {
        origin: {
          canonicalKey: origin[2],
          remoteUrl: origin[1],
          ...(origin[3] === undefined ? {} : { displayName: origin[3] }),
        },
      }),
});
const upstream: Remote = [
  "upstream",
  "https://github.com/upstream/repo.git",
  "github.com/upstream/repo",
  "upstream/repo",
];

const run: WorkflowRun = {
  runId: "run-1",
  workflow: "loop",
  version: 1,
  title: "Loop",
  status: "running",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: "2026-12-14T00:00:00.000Z",
  updatedAt: "2026-12-14T00:00:00.000Z",
  endedAt: null,
};

const step = (name: string, fields: Partial<WorkflowStep> = {}): WorkflowStep => ({
  name,
  kind: "agent",
  status: "running",
  attempts: 1,
  detail: null,
  threadId: "thread-1",
  environmentId: null,
  result: null,
  said: null,
  startedAt: "2026-12-14T00:00:00.000Z",
  endedAt: null,
  ...fields,
});

const steps = [
  step("build"),
  step("review done", { status: "completed" }),
  step("review/2/glm", { kind: "ask", result: { verdict: "no findings" } }),
  step("ask", { kind: "ask", threadId: null }),
  step("elsewhere", { environmentId: "env-2" }),
  step("gone", { threadId: "thread-gone" }),
  step("review/1/kimi", { threadId: "thread-review" }),
  // Continues the build's thread, whose origin names the build step.
  step("continued", { threadId: "thread-1" }),
  step("plain", { threadId: "thread-plain" }),
  step("borrowed", { threadId: "thread-other-run" }),
];

/** The workflow origin of a thread `step` of `runId` started, with `role`. */
const origin = (
  runId: string,
  name: string,
  role?: "builder" | "reviewer" | "dispatcher",
  workflow = "loop",
) => ({
  environmentId: EnvironmentId.make("env-1"),
  runId,
  workflow,
  step: name,
  ...(role === undefined ? {} : { role }),
});

const threads: Record<string, WorkflowHttp.WorkflowStepThread> = {
  "thread-1": {
    projectId: ProjectId.make("project-1"),
    workflowRun: origin("run-1", "build", "builder"),
  },
  "thread-review": {
    projectId: ProjectId.make("project-1"),
    workflowRun: origin("run-1", "review/1/kimi", "reviewer"),
  },
  "thread-plain": { projectId: ProjectId.make("project-1") },
  "thread-other-run": {
    projectId: ProjectId.make("project-1"),
    workflowRun: origin("run-2", "borrowed", "builder"),
  },
};

describe("pushRepository", () => {
  it("reads a fork's origin, not the upstream the identity is named by", () => {
    expect(
      WorkflowHttp.pushRepository(
        identity(upstream, [
          "origin",
          "git@github.com:Fork/Repo.git",
          "github.com/fork/repo",
          "Fork/Repo",
        ]),
      ),
    ).toEqual({
      provider: "github",
      host: "github.com",
      owner: "Fork",
      name: "Repo",
      remote: "origin",
    });
  });

  it("reads the identity's own remote when there is no other origin", () => {
    expect(
      WorkflowHttp.pushRepository(
        identity([
          "origin",
          "https://github.com/owner/repo",
          "github.com/owner/repo",
          "owner/repo",
        ]),
      ),
    ).toEqual({
      provider: "github",
      host: "github.com",
      owner: "owner",
      name: "repo",
      remote: "origin",
    });
  });

  it("names the host, so GitHub Enterprise isn't taken for github.com", () => {
    expect(
      WorkflowHttp.pushRepository(
        identity(["origin", "git@acme.ghe.com:acme/kit.git", "acme.ghe.com/acme/kit", "acme/kit"]),
      ),
    ).toEqual({
      provider: "github",
      host: "acme.ghe.com",
      owner: "acme",
      name: "kit",
      remote: "origin",
    });
  });

  it("knows a remote behind an SSH host alias by the host it resolves to", () => {
    expect(
      WorkflowHttp.pushRepository(
        identity(upstream, ["origin", "git@github.com-work:me/repo.git", "github.com/me/repo"]),
      ),
    ).toEqual({
      provider: "github",
      host: "github.com",
      owner: "me",
      name: "repo",
      remote: "origin",
    });
  });

  it("names no provider for a forge it doesn't know", () => {
    expect(
      WorkflowHttp.pushRepository(
        identity([
          "origin",
          "https://git.example.com/me/repo.git",
          "git.example.com/me/repo",
          "me/repo",
        ]),
      ),
    ).toEqual({
      provider: null,
      host: "git.example.com",
      owner: "me",
      name: "repo",
      remote: "origin",
    });
  });

  it("names no repo for a path that isn't an owner and a name, or no identity", () => {
    expect(
      WorkflowHttp.pushRepository(
        identity([
          "origin",
          "https://gitlab.com/group/sub/repo.git",
          "gitlab.com/group/sub/repo",
          "group/sub/repo",
        ]),
      ),
    ).toBeNull();
    expect(WorkflowHttp.pushRepository(null)).toBeNull();
  });
});

/** The one run the tests read. */
const runDetail = (runId: string) =>
  runId === "run-1"
    ? Effect.succeed({ run, steps })
    : Effect.fail(new Workflows.WorkflowRunNotFoundError({ runId }));

/** The lister over that run. */
const list = WorkflowHttp.makeStepLister(runDetail);

const SITES = { all: false, allowed: ["docs.example.com"], refused: ["tracker.example.net"] };

/** The reader over in-memory sources: one run, one project, a fork's checkout. */
const read = WorkflowHttp.makeStepReader({
  run: runDetail,
  thread: (threadId) => Effect.succeed(threads[threadId] ?? null),
  ownerTurn: () => Effect.succeed(true),
  dispatcherOn: () => Effect.succeed(true),
  sites: () => Effect.succeed(SITES),
  projectRoot: (projectId) => Effect.succeed(projectId === "project-1" ? "/work/repo" : null),
  repositoryIdentity: () =>
    Effect.succeed(
      identity(upstream, [
        "origin",
        "https://github.com/fork/repo.git",
        "github.com/fork/repo",
        "fork/repo",
      ]),
    ),
});

describe("makeStepReader", () => {
  it.effect("names a step's project and the repo its checkout pushes to", () =>
    Effect.gen(function* () {
      expect(yield* read("run-1", "build")).toEqual({
        run: { runId: "run-1", workflow: "loop", status: "running" },
        step: step("build"),
        role: "builder",
        project: {
          id: "project-1",
          repository: {
            provider: "github",
            host: "github.com",
            owner: "fork",
            name: "repo",
            remote: "origin",
          },
        },
      });
    }),
  );

  it.effect("names no project for a step with no thread here", () =>
    Effect.gen(function* () {
      for (const name of ["ask", "elsewhere", "gone"]) {
        const found = yield* read("run-1", name);
        expect([found.project, found.role]).toEqual([null, null]);
      }
    }),
  );

  it.effect("names the role only of a thread this step started", () =>
    Effect.gen(function* () {
      expect((yield* read("run-1", "review/1/kimi")).role).toBe("reviewer");
      // Another step's thread, one with no role, and one another run's step started.
      for (const name of ["continued", "plain", "borrowed"]) {
        const found = yield* read("run-1", name);
        expect(found.role).toBeNull();
        expect(found.project?.id).toBe("project-1");
      }
    }),
  );

  it.effect("tells an unknown run from an unknown step, and a failed read from both", () =>
    Effect.gen(function* () {
      expect((yield* Effect.flip(read("run-2", "build"))).reason).toBe("workflow_run_not_found");
      expect((yield* Effect.flip(read("run-1", "missing"))).reason).toBe("workflow_step_not_found");
      const broken = WorkflowHttp.makeStepReader({
        run: () => Effect.succeed({ run, steps }),
        thread: () => Effect.fail(new Workflows.WorkflowRunNotFoundError({ runId: "x" })),
        ownerTurn: () => Effect.succeed(false),
        dispatcherOn: () => Effect.succeed(true),
        sites: () => Effect.succeed(null),
        projectRoot: () => Effect.succeed(null),
        repositoryIdentity: () => Effect.succeed(null),
      });
      // A failure past the run is the read's, not a missing run.
      expect((yield* Effect.flip(broken("run-1", "build"))).reason).toBe("failed");
    }),
  );
});

describe("a dispatcher's step while the owner's turn runs", () => {
  const dispatcherRun: WorkflowRun = { ...run, runId: "run-d", workflow: "loop-dispatcher" };
  const wakes = [
    step("wake/1/0", { status: "completed", threadId: "thread-d" }),
    step("wake/2/0", { status: "completed", threadId: "thread-d" }),
  ];
  const reader = (options: {
    readonly owner: Effect.Effect<boolean, Workflows.WorkflowRunNotFoundError>;
    readonly run?: Partial<WorkflowRun>;
    readonly role?: "builder" | "dispatcher";
    readonly on?: Effect.Effect<boolean, Workflows.WorkflowRunNotFoundError>;
    readonly sites?: Effect.Effect<typeof SITES | null, Workflows.WorkflowRunNotFoundError>;
  }) =>
    WorkflowHttp.makeStepReader({
      run: () => Effect.succeed({ run: { ...dispatcherRun, ...options.run }, steps: wakes }),
      thread: () =>
        Effect.succeed({
          projectId: ProjectId.make("project-1"),
          workflowRun: origin("run-d", "wake/2/0", options.role ?? "dispatcher", "loop-dispatcher"),
        }),
      ownerTurn: () => options.owner,
      dispatcherOn: (projectId) =>
        projectId === "project-1" ? (options.on ?? Effect.succeed(true)) : Effect.succeed(false),
      sites: (projectId) =>
        projectId === "project-1" ? (options.sites ?? Effect.succeed(SITES)) : Effect.succeed(null),
      projectRoot: () => Effect.succeed("/work/project-1"),
      repositoryIdentity: () => Effect.succeed(null),
    });
  const status = (
    options: Parameters<typeof reader>[0],
    name = "wake/2/0",
  ): Effect.Effect<string, WorkflowHttp.WorkflowStepReadError> =>
    Effect.map(reader(options)("run-d", name), (found) => found.step.status);

  it.effect("reads its latest step as running while a turn the owner started runs", () =>
    Effect.gen(function* () {
      expect(yield* status({ owner: Effect.succeed(true) })).toBe("running");
      // As the same role in the same project: the turn gets no more than its wakes do.
      const found = yield* reader({ owner: Effect.succeed(true) })("run-d", "wake/2/0");
      expect([found.role, found.project]).toEqual([
        "dispatcher",
        { id: "project-1", repository: null },
      ]);
      // Waiting for news between wakes is live too.
      expect(yield* status({ owner: Effect.succeed(true), run: { status: "waiting" } })).toBe(
        "running",
      );
    }),
  );

  it.effect("names the sites of a dispatcher's box, and of no other", () =>
    Effect.gen(function* () {
      const owner = Effect.succeed(false);
      const sites = (options: Omit<Parameters<typeof reader>[0], "owner">) =>
        reader({ owner, ...options })("run-d", "wake/2/0");
      expect((yield* sites({})).sites).toEqual(SITES);
      for (const other of [
        { role: "builder" },
        { run: { workflow: "loop-ticket" } },
        // Its dispatcher is off.
        { sites: Effect.succeed(null) },
      ] as const) {
        expect(yield* sites(other)).not.toHaveProperty("sites");
      }
      expect(yield* read("run-1", "build")).not.toHaveProperty("sites");
      // Settings that can't be read are no sites to go by.
      const unread = Effect.fail(new Workflows.WorkflowRunNotFoundError({ runId: "run-d" }));
      expect((yield* Effect.flip(sites({ sites: unread }))).reason).toBe("failed");
    }),
  );

  it.effect("leaves the step as it ended otherwise", () =>
    Effect.gen(function* () {
      // No turn of the owner's, as an agent's, a schedule's or a token's message starts.
      expect(yield* status({ owner: Effect.succeed(false) })).toBe("completed");
      // A read that fails can't tell who started the turn.
      expect(
        yield* status({
          owner: Effect.fail(new Workflows.WorkflowRunNotFoundError({ runId: "run-d" })),
        }),
      ).toBe("completed");
      // The dispatcher turned off or ended: its run is no longer live.
      for (const ended of ["cancelled", "completed", "paused"] as const) {
        expect(yield* status({ owner: Effect.succeed(true), run: { status: ended } })).toBe(
          "completed",
        );
      }
      // Another role, another workflow, or an earlier wake than the thread's latest.
      expect(yield* status({ owner: Effect.succeed(true), role: "builder" })).toBe("completed");
      expect(yield* status({ owner: Effect.succeed(true), run: { workflow: "loop" } })).toBe(
        "completed",
      );
      expect(yield* status({ owner: Effect.succeed(true) }, "wake/1/0")).toBe("completed");
      // Turned off in the settings while no watcher runs yet to cancel the run, or a read of
      // them that fails.
      expect(yield* status({ owner: Effect.succeed(true), on: Effect.succeed(false) })).toBe(
        "completed",
      );
      expect(
        yield* status({
          owner: Effect.succeed(true),
          on: Effect.fail(new Workflows.WorkflowRunNotFoundError({ runId: "run-d" })),
        }),
      ).toBe("completed");
    }),
  );
});

describe("watchedIn", () => {
  const project = ProjectId.make("project-1");
  const now = 10 * 60_000;
  const watched = (key: string, value: Record<string, unknown>) => [{ key, value }] as never;

  it("is on only while the watcher looked at that project within the last few minutes", () => {
    const at = "loop/dispatcher/shop/watched/";
    expect(
      WorkflowHttp.watchedIn(
        watched(at, { project: "project-1", looked: now - 60_000 }),
        project,
        now,
      ),
    ).toBe(true);
    for (const stored of [
      // Not looked at lately: turned off, gone from the machine file, or no watcher runs.
      watched(at, { project: "project-1", looked: now - 4 * 60_000 }),
      // Moved to another project, or another key of the dispatcher's.
      watched(at, { project: "project-2", looked: now }),
      watched("loop/dispatcher/shop/runs/", { project: "project-1", looked: now }),
      watched(at, { project: "project-1" }),
    ]) {
      expect(WorkflowHttp.watchedIn(stored, project, now)).toBe(false);
    }
    expect(WorkflowHttp.watchedIn([], project, now)).toBe(false);
  });
});

describe("dispatcherOnIn", () => {
  const saved = (entries: Record<string, { on: boolean; values: Record<string, unknown> }>) =>
    new Map([["loop", { version: 1, values: { shared: {}, entries } }]]) as Parameters<
      typeof WorkflowHttp.dispatcherOnIn
    >[0];
  const project = ProjectId.make("project-1");

  it("is on only for an entry that is on, with its dispatcher on, for that project", () => {
    expect(
      WorkflowHttp.dispatcherOnIn(
        saved({ a: { on: true, values: { project: "project-1", dispatcher: true } } }),
        project,
      ),
    ).toBe(true);
    for (const entry of [
      { on: false, values: { project: "project-1", dispatcher: true } },
      { on: true, values: { project: "project-1", dispatcher: false } },
      { on: true, values: { project: "project-1" } },
      { on: true, values: { project: "project-2", dispatcher: true } },
    ]) {
      expect(WorkflowHttp.dispatcherOnIn(saved({ a: entry }), project)).toBe(false);
    }
    expect(WorkflowHttp.dispatcherOnIn(new Map(), project)).toBe(false);
  });
});

describe("ownerTurnOf", () => {
  const runOf = (status: string, fields: Record<string, unknown> = {}) => ({
    id: "run-a",
    ordinal: 2,
    status,
    userMessageId: "message-1",
    ...fields,
  });
  const message = (id: string, fields: Record<string, unknown> = {}) => ({
    id,
    role: "user",
    createdBy: "user",
    creationSource: "web",
    ...fields,
  });
  const turn = (runs: ReadonlyArray<unknown>, messages: ReadonlyArray<unknown>) =>
    WorkflowHttp.ownerTurnOf(
      {
        getThreadRecords: ((_threadId: unknown, fields: ReadonlyArray<string>) =>
          Effect.succeed(fields.includes("runs") ? { runs } : { messages })) as never,
      },
      ThreadId.make("thread-d"),
    );
  const owners = message("message-1", { fromSignedInApp: true });

  it.effect("is the owner's when the owner's signed-in app started the turn", () =>
    Effect.gen(function* () {
      expect(yield* turn([runOf("running")], [owners])).toBe(true);
      // The agent's reply in it changes nothing.
      expect(
        yield* turn([runOf("running")], [owners, message("reply", { role: "assistant" })]),
      ).toBe(true);
    }),
  );

  it.effect("is no one's turn but the owner's own: no token, agent, schedule or old message", () =>
    Effect.gen(function* () {
      // Started by a message no signed-in app sent: a command-line token's, an agent's thread
      // tools', a schedule's, or one stored before messages said so.
      for (const sent of [
        message("message-1"),
        message("message-1", { createdBy: "agent", creationSource: "mcp" }),
        message("message-1", { scheduledTaskId: "task-1" }),
      ]) {
        expect(yield* turn([runOf("running")], [sent])).toBe(false);
      }
      // An agent's steer into the owner's turn ends it as the owner's, and makes no new one.
      expect(
        yield* turn(
          [runOf("running")],
          [owners, message("steer", { createdBy: "agent", creationSource: "mcp" })],
        ),
      ).toBe(false);
      // No turn running.
      expect(yield* turn([], [owners])).toBe(false);
    }),
  );
});

describe("stepThread", () => {
  it("keeps a thread's origin only for a run on this server", () => {
    const shell = { projectId: "project-1", workflowRun: origin("run-1", "build", "builder") };
    expect(WorkflowHttp.stepThread(shell, EnvironmentId.make("env-1"))).toEqual({
      projectId: "project-1",
      workflowRun: shell.workflowRun,
    });
    expect(WorkflowHttp.stepThread(shell, EnvironmentId.make("env-2"))).toEqual({
      projectId: "project-1",
      workflowRun: undefined,
    });
    expect(WorkflowHttp.stepThread(null, EnvironmentId.make("env-1"))).toBeNull();
  });
});

describe("makeStepLister", () => {
  it.effect("names every step of the run, and tells an unknown run from a failed read", () =>
    Effect.gen(function* () {
      expect(yield* list("run-1")).toEqual({
        runId: "run-1",
        steps: [
          "build",
          "review done",
          "review/2/glm",
          "ask",
          "elsewhere",
          "gone",
          "review/1/kimi",
          "continued",
          "plain",
          "borrowed",
        ],
      });
      expect((yield* Effect.flip(list("run-2"))).reason).toBe("workflow_run_not_found");
      const broken = WorkflowHttp.makeStepLister(() =>
        Effect.fail(new Workflows.WorkflowInputError({ problem: "broken" })),
      );
      expect((yield* Effect.flip(broken("run-1"))).reason).toBe("failed");
    }),
  );
});

it.effect("serves the read over HTTP to orchestration:read alone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      let scopes: ReadonlyArray<AuthEnvironmentScope> = ["orchestration:read"];
      const routes = HttpApiBuilder.layer(WorkflowTestApi).pipe(
        Layer.provide(WorkflowHttp.layer),
        Layer.provide(Layer.succeed(WorkflowHttp.WorkflowStepReader, { read, list })),
        Layer.provide(
          Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
            Effect.suspend(() =>
              effect.pipe(
                Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                  sessionId: AuthSessionId.make("test-session"),
                  subject: "warden",
                  method: "bearer-access-token",
                  scopes: new Set(scopes),
                }),
              ),
            ),
          ),
        ),
        Layer.provide(HttpPlatform.layer),
        Layer.provide(Etag.layerWeak),
        Layer.provide(NodeServices.layer),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(dispose));

      const get = (path: string, method = "GET") =>
        Effect.promise(() => handler(new Request(`http://localhost${path}`, { method })));
      const body = (path: string) =>
        get(path).pipe(
          Effect.flatMap((response) => Effect.promise(() => response.json())),
          Effect.map(decodeStep),
        );

      const build = yield* get("/api/workflows/runs/run-1/steps/build");
      expect(build.status).toBe(200);
      expect(decodeStep(yield* Effect.promise(() => build.json()))).toEqual(
        yield* read("run-1", "build"),
      );
      expect((yield* body("/api/workflows/runs/run-1/steps/review%20done")).step.status).toBe(
        "completed",
      );
      // A step name with slashes is one segment, percent-encoded.
      expect((yield* body("/api/workflows/runs/run-1/steps/review%2F2%2Fglm")).step).toEqual(
        step("review/2/glm", { kind: "ask", result: { verdict: "no findings" } }),
      );

      expect((yield* get("/api/workflows/runs/run-2/steps/build")).status).toBe(404);
      expect((yield* get("/api/workflows/runs/run-1/steps/missing")).status).toBe(404);
      // It's a read: no other method is routed.
      expect((yield* get("/api/workflows/runs/run-1/steps/build", "POST")).status).toBe(404);

      // The list names every step, and nothing else.
      const names = yield* get("/api/workflows/runs/run-1/steps");
      expect(names.status).toBe(200);
      expect(decodeNames(yield* Effect.promise(() => names.json()))).toEqual(yield* list("run-1"));
      expect((yield* get("/api/workflows/runs/run-2/steps")).status).toBe(404);
      expect((yield* get("/api/workflows/runs/run-1/steps", "POST")).status).toBe(404);

      for (const without of [[], ["orchestration:operate", "settings:write"]] as const) {
        scopes = without;
        expect((yield* get("/api/workflows/runs/run-1/steps/build")).status).toBe(403);
        expect((yield* get("/api/workflows/runs/run-1/steps")).status).toBe(403);
      }
    }),
  ),
);
