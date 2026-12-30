import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type {
  IssueTrackerApi,
  StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import { expect } from "vite-plus/test";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as BuiltInIssueTracker from "../issue/BuiltInIssueTracker.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as IssueTrackerConnections from "../issue/IssueTrackerConnections.ts";
import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { projectServiceLayer } from "../../testkit/ProjectServiceFixture.ts";
import { moveTickets, newPrefixes, readTickets, type TicketPlace } from "./ticketLists.ts";
import { approvedMove } from "./setupTickets.ts";

const OWN = BuiltInIssueTracker.KIND;
const GITHUB = IssueTrackerKind.make("github");
const LINEAR = IssueTrackerKind.make("linear");
const GITLAB = IssueTrackerKind.make("gitlab");
const GEN = { tracker: OWN, scope: "GEN" };
const TAIL = { tracker: OWN, scope: "TAIL" };
const REPOSITORY = { tracker: GITHUB, scope: "owner/tailspin" };
const TEAM = { tracker: LINEAR, scope: "TEAM" };
const ELSEWHERE = { tracker: GITLAB, scope: "Owner/gears" };

const NEW = ProjectId.make("tailspin");
const OTHER = ProjectId.make("archimedes");
const GEARS = ProjectId.make("gears");
const shell = (id: ProjectId, title: string, host = "github"): OrchestrationProjectShell => ({
  id,
  title,
  workspaceRoot: `/w/${id}`,
  repositoryIdentity: {
    canonicalKey: `${host}.com/owner/${id}`,
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: `https://${host}.com/owner/${id}.git`,
    },
    provider: SourceControlProviderKind.make(host),
    // As its remote has it: GitHub takes any case.
    displayName: `Owner/${id}`,
  },
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

/** GitHub and Linear with one label each, which take every new ticket as their number 7. */
const stand = (kind: IssueTrackerKind): IssueTrackerApi => ({
  kind,
  capabilities: {
    create: true,
    edit: true,
    comment: true,
    labels: true,
    assignees: true,
    reactions: false,
    templates: false,
    linkedPullRequests: true,
    events: true,
    search: true,
  },
  getViewer: () => Effect.succeed("ada"),
  listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
  getIssue: () => Effect.die("no ticket is read here"),
  getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
  create: () => Effect.succeed({ key: "7", displayKey: "#7", url: `https://${kind}.example/7` }),
  listCandidates: () =>
    Effect.succeed({
      labels: [{ name: `${kind} label`, color: null, description: null }],
      assignees: [],
      truncated: false,
    }),
});
const linear: StandaloneIssueTrackerApi = {
  ...stand(LINEAR),
  standalone: {
    tracker: LINEAR,
    displayName: "Linear",
    host: "linear.app",
    scopeNoun: "team",
    credential: { label: "Personal API key", helpUrl: null },
  },
  parseIssueUrl: () => null,
  probeCredential: ({ token }) => Effect.succeed({ account: `Ada at ${token}`, scopes: [] }),
};

const server = Layer.merge(IssueService.layer, IssueTrackerConnections.layer).pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      IssueTrackerBindings.layer,
      projectServiceLayer([
        shell(NEW, "Tailspin"),
        shell(OTHER, "Archimedes"),
        shell(GEARS, "Gears", "gitlab"),
      ]),
      Layer.effect(
        IssueTrackerRegistry.IssueTrackerRegistry,
        Effect.map(BuiltInIssueTracker.make, (own) =>
          IssueTrackerRegistry.fromTrackers([stand(GITHUB), stand(GITLAB), linear, own]),
        ),
      ),
      Layer.succeed(
        RepositoryIdentityResolver.RepositoryIdentityResolver,
        RepositoryIdentityResolver.RepositoryIdentityResolver.of({
          resolve: () => Effect.succeed(null),
        }),
      ),
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size)),
      ),
    ),
  ),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-project-tickets-" })),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const none = { choices: [], problem: null };
const read = (id = NEW, title = "Tailspin") =>
  Effect.gen(function* () {
    const issues = yield* IssueService.IssueService;
    const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
    const found = yield* readTickets(
      { issues, connections },
      { id, title },
      { labels: none, states: none },
    );
    if (found === null) return yield* Effect.die("the lists can't be read");
    return found;
  });
const move = (
  tickets: TicketPlace,
  { from, project = NEW }: { readonly from?: TicketPlace; readonly project?: ProjectId } = {},
) =>
  Effect.gen(function* () {
    const issues = yield* IssueService.IssueService;
    const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
    return yield* moveTickets(
      { issues, connections },
      { project, tickets, from, labels: ["loop"] },
    );
  });
const bind = (projectId: ProjectId, tracker: IssueTrackerKind, scope: string) =>
  Effect.flatMap(IssueTrackerConnections.IssueTrackerConnections, (connections) =>
    connections.bindProject({ projectId, binding: { tracker, scope } }),
  );
/** Files a ticket as a project's dispatcher does: on whatever list the project has. */
const file = Effect.fn("test.file")(function* (projectId = NEW) {
  const issues = yield* IssueService.IssueService;
  const at = yield* issues.projectScope(projectId);
  const { key } = yield* issues.create({
    ...at,
    title: "A ticket",
    body: "",
    labels: ["loop"],
    assignees: [],
  });
  return { tracker: at.tracker, key };
});
/** A run about a ticket of a project, still going unless it has ended. */
const run = (id: string, projectId: ProjectId, tracker: IssueTrackerKind, ended?: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO workflow_runs (run_id, workflow, version, engine_tag, idempotency_key, title,
        status, started_at, updated_at, ended_at, subject_kind, subject_json)
      VALUES (${id}, 'w', 1, 't', ${id}, ${id}, 'running', '2026-01-01', '2026-01-01',
        ${ended ?? null}, 'issue', ${JSON.stringify({ address: { projectId, tracker } })})
    `,
  );

describe("newPrefixes", () => {
  it("makes up to three from the name, and none that is used", () => {
    expect(newPrefixes("Tailspin", new Set(["GEN"]))).toEqual(["TAIL", "TAILSPIN", "TAI"]);
    expect(newPrefixes("Tailspin", new Set(["TAIL", "TAI"]))).toEqual([
      "TAILSPIN",
      "TAIL2",
      "TAIL3",
    ]);
    expect(newPrefixes("Green house plans", new Set())).toEqual(["GREE", "GHP", "GREEN"]);
    expect(newPrefixes("2048 \u00c9t\u00e9", new Set())).toEqual(["ETE", "ETE2", "ETE3"]);
    expect(newPrefixes("\u5ead", new Set(["PROJ"]))).toEqual(["PROJ2", "PROJ3", "PROJ4"]);
  });
});

describe("a project's tickets", () => {
  it.effect("offers V3 Studio's own list, new prefixes and GitHub to one bound to nothing", () =>
    Effect.gen(function* () {
      const { now, bound, lists } = yield* read();
      expect({ now, bound }).toEqual({ now: REPOSITORY, bound: false });
      expect(lists.map(({ tracker, scope, isNew }) => ({ tracker, scope, isNew }))).toEqual([
        { ...GEN, isNew: false },
        { ...TAIL, isNew: true },
        { tracker: OWN, scope: "TAILSPIN", isNew: true },
        { tracker: OWN, scope: "TAI", isNew: true },
        { ...REPOSITORY, isNew: false },
      ]);
      for (const list of lists.slice(0, 4)) {
        expect(list.states.choices.map(({ value }) => value)).toContain("In Progress");
      }
    }).pipe(Effect.provide(server)),
  );

  it.effect("makes a new prefix once, files there from number 1, and says so again", () =>
    Effect.gen(function* () {
      expect(yield* move(TAIL)).toEqual({ state: "done" });
      expect(yield* file()).toEqual({ tracker: OWN, key: "TAIL-1" });
      // The same setup once more: nothing is made anew, and the numbers go on.
      expect(yield* move(TAIL)).toEqual({ state: "done" });
      expect(yield* file()).toEqual({ tracker: OWN, key: "TAIL-2" });
      const { now, bound, lists } = yield* read();
      expect({ now, bound }).toEqual({ now: TAIL, bound: true });
      expect(lists.filter(({ scope }) => scope === "TAIL")).toMatchObject([
        { isNew: false, labels: { choices: [{ value: "loop" }] } },
      ]);
      // GitHub's issues stay a choice, with the labels GitHub has.
      expect(lists.at(-1)).toMatchObject({
        ...REPOSITORY,
        labels: { choices: [{ value: "github label" }] },
      });
    }).pipe(Effect.provide(server)),
  );

  it.effect("lets two projects share a prefix", () =>
    Effect.gen(function* () {
      yield* move(GEN, { project: OTHER });
      expect(yield* file(OTHER)).toEqual({ tracker: OWN, key: "GEN-1000" });
      expect(yield* move(GEN)).toEqual({ state: "done" });
      expect(yield* file()).toEqual({ tracker: OWN, key: "GEN-1001" });
      expect((yield* read(OTHER, "Archimedes")).now).toEqual(GEN);
    }).pipe(Effect.provide(server)),
  );

  it.effect("leaves a project on GitHub's issues, or puts it back there", () =>
    Effect.gen(function* () {
      expect(yield* move(REPOSITORY)).toEqual({ state: "done" });
      expect(yield* file()).toEqual({ tracker: GITHUB, key: "7" });
      yield* move(TAIL);
      yield* file();
      expect(yield* move(REPOSITORY, { from: TAIL })).toEqual({ state: "done" });
      expect(yield* file()).toEqual({ tracker: GITHUB, key: "7" });
      expect(yield* read()).toMatchObject({ now: REPOSITORY, bound: false });
    }).pipe(Effect.provide(server)),
  );

  it.effect("keeps a project where it is bound, and never binds one to another tracker", () =>
    Effect.gen(function* () {
      yield* bind(NEW, LINEAR, "TEAM");
      const { now, lists } = yield* read();
      expect(now).toEqual(TEAM);
      expect(lists.at(-1)).toMatchObject({ ...TEAM, isNew: false });
      expect(yield* move(TEAM)).toEqual({ state: "done" });
      expect(yield* move({ ...TEAM, scope: "ELSE" }, { from: TEAM })).toEqual({
        state: "elsewhere",
        now: TEAM,
      });
      expect((yield* read()).now).toEqual(TEAM);
    }).pipe(Effect.provide(server)),
  );

  it.effect("moves a project off another tracker, also one on an added account", () =>
    Effect.gen(function* () {
      const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
      yield* connections.connect({ tracker: LINEAR, token: "work" });
      const { accountId } = yield* connections.connect({
        tracker: LINEAR,
        token: "home",
        addAccount: true,
      });
      for (const account of [{}, { accountId }]) {
        for (const [to, key] of [
          [TAIL, /^TAIL-/],
          [REPOSITORY, /^7$/],
        ] as const) {
          yield* connections.bindProject({ projectId: NEW, binding: { ...TEAM, ...account } });
          expect(yield* read()).toMatchObject({ now: TEAM, bound: true });
          expect(yield* move(to, { from: TEAM })).toEqual({ state: "done" });
          expect((yield* read()).now).toEqual(to);
          expect(yield* file()).toEqual({ tracker: to.tracker, key: expect.stringMatching(key) });
        }
      }
    }).pipe(Effect.provide(server)),
  );

  it.effect("leaves a project that is on several lists where it is", () =>
    Effect.gen(function* () {
      const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
      yield* move(TAIL, { project: OTHER });
      yield* bind(NEW, OWN, "GEN");
      expect((yield* read()).lists.length).toBeGreaterThan(1);
      // Another list came to it after the card was made.
      const binding = { ...GEN, additionalScopes: ["TAIL"] };
      yield* connections.bindProject({ projectId: NEW, binding });
      expect(yield* read()).toMatchObject({ now: GEN, bound: true, lists: [GEN] });
      for (const to of [TAIL, REPOSITORY]) {
        expect(yield* move(to, { from: GEN })).toEqual({ state: "elsewhere", now: GEN });
      }
      expect(yield* move(GEN)).toEqual({ state: "done" });
      expect((yield* connections.list).bindings[NEW]).toEqual(binding);
    }).pipe(Effect.provide(server)),
  );

  it.effect("stops when the project is bound to something else by then", () =>
    Effect.gen(function* () {
      yield* bind(NEW, OWN, "GEN");
      expect(yield* move(TAIL)).toEqual({ state: "elsewhere", now: GEN });
      expect(yield* move(REPOSITORY)).toEqual({ state: "elsewhere", now: GEN });
      const { now, lists } = yield* read();
      expect(now).toEqual(GEN);
      // Nothing was made for it either.
      expect(lists.find(({ scope }) => scope === "TAIL")?.isNew).toBe(true);
      yield* bind(OTHER, OWN, "GEN");
      expect(yield* move(TAIL, { project: OTHER, from: TEAM })).toMatchObject({
        state: "elsewhere",
      });
    }).pipe(Effect.provide(server)),
  );

  it.effect("lets no other change of the binding in between its look and its move", () =>
    Effect.gen(function* () {
      const issues = yield* IssueService.IssueService;
      const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
      const [looked, go] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      const slow: typeof connections = {
        ...connections,
        bindProject: (input, may) =>
          connections.bindProject(input, (current) =>
            Deferred.succeed(looked, undefined).pipe(
              Effect.andThen(Deferred.await(go)),
              Effect.andThen(may!(current)),
            ),
          ),
      };
      const input = { project: NEW, tickets: TAIL, from: undefined, labels: [] };
      const moving = yield* Effect.forkChild(moveTickets({ issues, connections: slow }, input));
      yield* Deferred.await(looked);
      const settings = yield* Effect.forkChild(bind(NEW, LINEAR, "TEAM"), {
        startImmediately: true,
      });
      yield* Effect.yieldNow;
      expect((yield* read()).now).toEqual(REPOSITORY);
      yield* Deferred.succeed(go, undefined);
      expect(yield* Fiber.join(moving)).toEqual({ state: "done" });
      // The owner's own change came last, so it stays, and a move made for the list before stops.
      yield* Fiber.join(settings);
      expect((yield* read()).now).toEqual(TEAM);
      expect(yield* move(REPOSITORY, { from: TAIL })).toEqual({ state: "elsewhere", now: TEAM });
    }).pipe(Effect.provide(server)),
  );

  it.effect("knows the list of a project on another git host, and the runs there", () =>
    Effect.gen(function* () {
      const project = GEARS;
      expect(yield* read(GEARS, "Gears")).toMatchObject({ now: ELSEWHERE, bound: false });
      expect(yield* move(ELSEWHERE, { project })).toEqual({ state: "done" });
      expect(yield* move(REPOSITORY, { project })).toEqual({ state: "elsewhere", now: ELSEWHERE });
      yield* run("there", GEARS, GITLAB);
      expect(yield* move(GEN, { project })).toEqual({ state: "busy", runs: 1 });
      expect(yield* file(GEARS)).toMatchObject({ tracker: GITLAB });
    }).pipe(Effect.provide(server)),
  );

  it.effect("stops while a run works on one of its tickets, and counts no other project's", () =>
    Effect.gen(function* () {
      yield* run("another's", OTHER, GITHUB);
      yield* run("over", NEW, GITHUB, "2026-01-02");
      yield* run("going", NEW, GITHUB);
      expect(yield* move(TAIL)).toEqual({ state: "busy", runs: 1 });
      expect(yield* read()).toMatchObject({ now: REPOSITORY, bound: false });
      // Staying is no move.
      expect(yield* move(REPOSITORY)).toEqual({ state: "done" });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE workflow_runs SET ended_at = '2026-01-03' WHERE run_id = 'going'`;
      expect(yield* move(TAIL)).toEqual({ state: "done" });
      // The same on V3 Studio's own list.
      yield* run("on its own", NEW, OWN);
      expect(yield* move(GEN, { from: TAIL })).toEqual({ state: "busy", runs: 1 });
      yield* sql`UPDATE workflow_runs SET ended_at = '2026-01-04' WHERE run_id = 'on its own'`;
      expect(yield* move(GEN, { from: TAIL })).toEqual({ state: "done" });
    }).pipe(Effect.provide(server)),
  );
});

describe("approvedMove", () => {
  const settings = { project: NEW, tickets: TAIL, labels: ["loop"], repo: "owner/tailspin" };
  const yes = { choice: "Set up", answeredBySession: "phone" };
  const approved = (
    change: {
      readonly workflow?: string;
      readonly ended?: string;
      readonly status?: string;
      readonly settings?: unknown;
      readonly answer?: unknown;
    } = {},
  ) =>
    approvedMove(
      {
        run: () =>
          Effect.succeed({
            workflow: change.workflow ?? "loop-project-setup",
            ended_at: change.ended ?? null,
          } as never),
        steps: () =>
          Effect.succeed([
            {
              name: "setup",
              status: change.status ?? "completed",
              request_json: JSON.stringify({ data: { settings: change.settings ?? settings } }),
              result_json: JSON.stringify(change.answer ?? yes),
            },
          ] as never),
      },
      "run-1",
    ).pipe(Effect.option);

  it.effect("takes only what the owner of a setup said Yes to in their app", () =>
    Effect.gen(function* () {
      expect(yield* approved()).toEqual(
        Option.some({ project: NEW, tickets: TAIL, from: undefined, labels: ["loop"] }),
      );
      for (const change of [
        { workflow: "ticket" },
        { ended: "2026-01-02" },
        { status: "running" },
        { settings: { ...settings, tickets: undefined } },
        { answer: { ...yes, choice: "No" } },
        { answer: { choice: "Set up" } },
        { answer: { ...yes, answeredBySession: "" } },
      ]) {
        expect(yield* approved(change)).toEqual(Option.none());
      }
    }),
  );
});
