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
const origin = (runId: string, name: string, role?: "builder" | "reviewer") => ({
  environmentId: EnvironmentId.make("env-1"),
  runId,
  workflow: "loop",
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

/** The reader over in-memory sources: one run, one project, a fork's checkout. */
const read = WorkflowHttp.makeStepReader({
  run: runDetail,
  thread: (threadId) => Effect.succeed(threads[threadId] ?? null),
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
        projectRoot: () => Effect.succeed(null),
        repositoryIdentity: () => Effect.succeed(null),
      });
      // A failure past the run is the read's, not a missing run.
      expect((yield* Effect.flip(broken("run-1", "build"))).reason).toBe("failed");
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
