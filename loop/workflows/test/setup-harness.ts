// Setting a project up on the dispatcher's test V3 Studio (`dispatcher-harness.ts`), with stand-ins
// for GitHub, for root's command and for the model. The project's clone is a real one, made here.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import {
  PROJECT_PROPOSAL_WORKFLOW,
  PROJECT_SETUP_QUESTION,
  PROJECT_SETUP_WORKFLOW,
  ProjectProposal,
  type ProjectSetupChoices,
  ProjectSetupInput,
  ProjectProposalInput,
  ProjectSetupResult,
} from "@t3tools/contracts/projectSetup";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  type WorkflowProject,
  WorkflowProjects,
  WorkflowProjectsError,
} from "../../../apps/server/src/workflows/WorkflowProjects.ts";
import type { TicketMove, TicketsMoved } from "../../../apps/server/src/workflows/ticketLists.ts";
import * as Workflows from "../../../apps/server/src/workflows/Workflows.ts";
import type { Draft } from "../lib/projectProposal.ts";
import { permittingWarden, world as studio } from "./dispatcher-harness.ts";

type Service = Workflows.Workflows["Service"];
const HERE = import.meta.dirname;
export const PROJECT = "project-2";
export const REPO = "owner/engine";
export const ENDED = ["completed", "stopped", "skipped", "cancelled"];
export const sha = (digit: string) => digit.repeat(40);
const { privateKey } = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });

const file = (text: string, at: number, mode?: string) => ({
  text,
  sha: at.toString(16).padStart(40, "0"),
  ...(mode === undefined ? {} : { mode }),
});
/** A repository's files, by path. */
export const filesOf = (texts: Readonly<Record<string, string>>) =>
  Object.fromEntries(Object.entries(texts).map(([path, text], at) => [path, file(text, at + 1)]));

const SNAPSHOT = "20261220T000000Z";
/** Ubuntu's list, by the part of the archive each package is in. */
const UBUNTU: Record<string, ReadonlyArray<readonly [string, string]>> = {
  "noble/main": [
    ["git", "fast, scalable, distributed revision control system"],
    ["python3", "interactive high-level object-oriented language"],
    ["libgtk-4-dev", "development files for the GTK library"],
    ["libgtk-4-1", "GTK graphical user interface library"],
    ["g++", "GNU C++ compiler"],
    ["build-essential", "Informational list of build-essential packages"],
  ],
  "noble/universe": [["xvfb", "Virtual Framebuffer 'fake' X server"]],
  "noble-updates/main": [["libgtk-4-dev", "development files for the GTK library, newer"]],
};

/** The world `fake-setup.mjs` plays: a project in Node that has a check and one pull request. */
const start = () => ({
  github: {
    repo: {
      id: 501,
      full_name: REPO,
      default_branch: "main",
      archived: false,
      permissions: { admin: true },
    },
    head: sha("a"),
    branches: ["main", "dev"],
    /** The newest commit of a branch that isn't at `head`. */
    heads: {} as Record<string, string>,
    pulls: [sha("b"), sha("c")],
    checks: {
      [sha("b")]: { runs: ["Test", "Lint", "Sometimes"], statuses: ["loop/gate"] },
      [sha("c")]: { runs: ["Test", "Lint"], statuses: ["loop/gate", "deploy/preview"] },
    } as Record<string, { runs: Array<string>; statuses: Array<string> }>,
    files: filesOf({
      "README.md": "# Engine\n\nAn engine in Node.",
      "package.json": '{"scripts":{"test":"vitest"}}',
      ".github/workflows/ci.yml": "jobs:\n  test:\n    name: Test",
      "src/index.ts": "export const nothing = 1;",
    }) as Record<string, ReturnType<typeof file>>,
    /** The next this many whole trees can't be read; and the files a whole tree leaves out. */
    noTrees: 0,
    cut: [] as Array<string>,
    /** The files other commits have, and how a branch compares to them, or that GitHub can't say. */
    older: {} as Record<string, Record<string, ReturnType<typeof file>>>,
    compared: {} as Record<string, "ahead" | "behind" | "diverged" | "fails">,
    /** The name GitHub still answers to, once the repository has another. */
    was: null as string | null,
    rulesets: [] as Array<{ id: number; name: string; [key: string]: unknown }>,
    /** Whether each GitHub App reaches the repository, and whether this sign-in can let them in. */
    loopIn: true,
    loopApp: 66,
    suspended: false,
    /** Whether GitHub fails when the loop's own App asks it. */
    appDown: false,
    gateIn: true,
    letsIn: false,
    noRules: false,
    signedOut: false,
    /** What GitHub answers to all this sign-in asks, when it can't say: 403 for too many calls. */
    fails: 0,
    account: "owner",
  },
  server: {
    /** What root's command does next, each once and then the last: "done" when nothing is left. */
    add: [] as Array<"done" | "busy" | "no yes" | "no GitHub" | "broken">,
    lacks: [] as Array<string>,
    /**
     * What a build comes to, each once: "done" when nothing is left, "a long log" for that at length,
     * else why it failed.
     */
    build: [] as Array<string>,
    /** The lists and image files it built, and how each rebuild ends: its code and what it says. */
    built: [] as Array<ReadonlyArray<string> | { path: string; commit: string }>,
    rebuild: [[0, "Every project's workspace is built on its standard one"]] as Array<
      [number, string]
    >,
    /** The packages each workspace has. */
    installed: { node: ["git", "python3"], c: ["build-essential", "git"] } as Record<
      string,
      Array<string>
    >,
    list: {
      workspaces: [
        { name: "node", roles: ["builder", "dispatcher", "reviewer"] },
        { name: "c", roles: ["builder", "reviewer"] },
      ],
      sites: [
        { name: "default", opens: ["registry.npmjs.org"] },
        { name: "none", opens: [] as Array<string> },
      ],
      homes: true,
      installations: { owner: 9 } as Record<string, number>,
      fewestReviewers: 2 as number | null,
      confirmed: true,
      dailyUsdMicros: { "project-1": 15_000_000 } as Record<string, number>,
      buildersChangeChecks: [] as Array<string>,
      packages: { snapshot: SNAPSHOT } as { snapshot: string } | undefined,
      projects: [
        { repo: "owner/repo", workspace: "node", sites: "default", checks: ["Check"] },
      ] as Array<Record<string, unknown>>,
    } as Record<string, any> | null,
  },
  /** The settings on the card, as root's command would read them there. */
  asked: null as unknown,
});
type FakeWorld = ReturnType<typeof start>;

export interface Call {
  readonly program: "gh" | "sudo";
  readonly args: ReadonlyArray<string>;
  readonly input: string;
  readonly writes: boolean;
}

/** What a model answers that read the Node project well. */
export const DRAFT: Draft = {
  workspace: "node",
  workspace_why: "It is a Node project with tests in vitest.",
  missing: null,
  sites: "default",
  sites_why: "It installs its packages from npm.",
  instructions: "Engine is an engine in Node.\n\nRun its tests with:\n  npm test",
  packages: [],
};

const decodeProposal = Schema.decodeUnknownEffect(ProjectProposal);
const decodeResult = Schema.decodeUnknownEffect(ProjectSetupResult);
const decodeInput = Schema.decodeUnknownSync(ProjectSetupInput);

let starts = 0;

/** A test V3 Studio with a second project, not set up yet, and its fakes. */
export const setup = async (
  change: (world: FakeWorld) => void = () => {},
  options: {
    readonly project?: Partial<WorkflowProject>;
    /** The model's answer; it fails when undefined. */
    readonly draft?: Draft | undefined;
    /** Whether the clone has a commit. */
    readonly commits?: boolean;
    readonly models?: Record<string, ReadonlyArray<string>>;
    /** Ubuntu's archive can't be read. */
    readonly noArchive?: boolean;
    /** What the warden says of its settings; without, no warden answers. */
    readonly warden?: Record<string, unknown>;
    /** What a move of its tickets comes to; it is done by default. */
    readonly moves?: (move: TicketMove) => TicketsMoved;
  } = {},
) => {
  const folder = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-setup-")),
  );
  const at = (...names: ReadonlyArray<string>) => NodePath.join(folder, ...names);
  /** The files as they were at the end, once the folder is gone. */
  const left = new Map<string, string>();
  const textOf = (name: string) =>
    left.get(name) ?? (NodeFS.existsSync(at(name)) ? NodeFS.readFileSync(at(name), "utf8") : "");
  const read = () => JSON.parse(textOf("world.json")) as FakeWorld;
  const say = (next: (world: FakeWorld) => void) => {
    const now = read();
    next(now);
    NodeFS.writeFileSync(at("world.next"), JSON.stringify(now));
    NodeFS.renameSync(at("world.next"), at("world.json"));
  };
  NodeFS.writeFileSync(at("world.json"), JSON.stringify(start()));
  say(change);
  NodeFS.mkdirSync(at("bin"));
  for (const program of ["gh", "sudo"]) {
    NodeFS.writeFileSync(
      at("bin", program),
      `#!/bin/sh\nexec "${process.execPath}" "${NodePath.join(HERE, "fake-setup.mjs")}" "${folder}" ${program} "$@"\n`,
      { mode: 0o755 },
    );
  }
  const git = (...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", ["-C", at("engine"), ...args], { stdio: "pipe" });
  NodeFS.mkdirSync(at("engine"));
  git("init", "-q");
  if (options.commits !== false) {
    git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "Begin",
    );
  }
  NodeFS.writeFileSync(at("app.pem"), privateKey.export({ type: "pkcs8", format: "pem" }));

  /** The parts of Ubuntu's list that were read. */
  const archiveReads: Array<string> = [];
  // GitHub as the loop's own App asks it, and Ubuntu's archive.
  const api = NodeHttp.createServer((request, response) => {
    const part = /^\/ubuntu\/(\w+)\/dists\/([a-z-]+)\/([a-z]+)\/binary-amd64\/Packages\.gz$/.exec(
      request.url ?? "",
    );
    if (part !== null) {
      archiveReads.push(request.url!);
      const listed = UBUNTU[`${part[2]}/${part[3]}`] ?? [];
      const text = listed
        .map(([name, line]) => `Package: ${name}\nVersion: 1\nDescription: ${line}\nSize: 1\n\n`)
        .join("");
      response.writeHead(options.noArchive === true || part[1] !== SNAPSHOT ? 503 : 200);
      // Several streams in a row, as Ubuntu's are.
      response.end(
        Buffer.concat([text.slice(0, 30), text.slice(30)].map((one) => NodeZlib.gzipSync(one))),
      );
      return;
    }
    const { github } = read();
    const answers: Record<string, unknown> = {
      "/app": { id: github.loopApp, slug: "loop-app" },
      "/app/installations/42": {
        account: { login: github.account },
        permissions: {
          contents: "write",
          pull_requests: "write",
          checks: "read",
          statuses: "read",
          actions: "read",
        },
      },
      ...(github.loopIn
        ? {
            [`/repos/${REPO}/installation`]: {
              id: 42,
              suspended_at: github.suspended ? "2026-12-01T00:00:00Z" : null,
            },
          }
        : {}),
    };
    const found = answers[request.url ?? ""];
    response.writeHead(github.appDown ? 500 : found === undefined ? 404 : 200, {
      "content-type": "application/json",
    });
    response.end(JSON.stringify(found ?? { message: "Not Found" }));
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));

  const address = `http://127.0.0.1:${(api.address() as NodeNet.AddressInfo).port}`;
  process.env["SETUP_ARCHIVE"] = `${address}/ubuntu`;

  const prompts: Array<string> = [];
  const list = (...values: ReadonlyArray<string>) => ({
    choices: values.map((value) => ({ value, label: value })),
    problem: null,
  });
  /** The moves of its tickets that a setup asked for. */
  const moves: Array<TicketMove> = [];
  const warden =
    options.warden === undefined ? undefined : await permittingWarden({ settings: options.warden });
  let project: WorkflowProject = {
    id: PROJECT,
    title: "Engine",
    root: at("engine"),
    worktrees: at("worktrees", "engine"),
    repos: list(REPO),
    labels: list("bug", "loop"),
    states: list("Todo", "In Progress", "Done", "Canceled"),
    tickets: null,
    ...options.project,
  };
  const draft = "draft" in options ? options.draft : DRAFT;
  const w = studio(undefined, {
    saves: true,
    github: {
      api: address,
      app: { client_id: "Iv-test", private_key: at("app.pem"), installation: 42 },
      gate_app: "gate-app[bot]",
    },
    ...(warden === undefined ? {} : { warden: warden.port }),
    projects: WorkflowProjects.of({
      read: (id) => Effect.succeed(id === PROJECT ? project : null),
      moveTickets: (move) =>
        Effect.sync(() => {
          moves.push(move);
          const moved = options.moves?.(move) ?? { state: "done" };
          const { tickets } = project;
          const to = tickets?.lists.find((one) => one.scope === move.tickets.scope);
          if (moved.state !== "done" || tickets === null || to === undefined) return moved;
          // As the server does it: what the setup then reads and files is on that list.
          const made = to.tracker === "v3studio" ? move.labels : [];
          const labels = list(
            ...new Set([...to.labels.choices.map(({ value }) => value), ...made]),
          );
          const now = { ...to, isNew: false, labels };
          project = {
            ...project,
            labels,
            states: to.states,
            tickets: {
              now: move.tickets,
              bound: to.tracker !== "github",
              lists: tickets.lists.map((one) => (one === to ? now : one)),
            },
          };
          return moved;
        }),
      generate: (request) => {
        prompts.push(request.prompt);
        return draft === undefined
          ? Effect.fail(new WorkflowProjectsError({ reason: "The model gave no answer." }))
          : // As the schema gives it: `Draft` holds nothing that decodes to something else.
            Effect.succeed({ value: draft as never, model: "claude-sonnet-5-6" });
      },
    }),
  });
  const projects = process.env["LOOP_PROJECTS"]!;
  const list_ = () =>
    JSON.parse(NodeFS.readFileSync(projects, "utf8")) as {
      projects: Record<string, Record<string, unknown>>;
      [key: string]: unknown;
    };
  if (options.models !== undefined) {
    NodeFS.writeFileSync(projects, JSON.stringify({ ...list_(), models: options.models }));
  }
  const path = process.env["PATH"];
  process.env["PATH"] = `${at("bin")}:${path}`;

  const calls = () =>
    textOf("calls.jsonl")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Call);
  const ended = (workflows: Service, runId: string) =>
    workflows
      .waitFor(runId, (run) => ENDED.includes(run.status) || run.status === "paused")
      .pipe(
        Effect.timeout("40 seconds"),
        Effect.tap((run) =>
          run.status === "completed"
            ? Effect.void
            : Effect.die(new Error(`The run is ${run.status}: ${run.detail}`)),
        ),
      );

  const propose = Effect.fn("test.propose")(function* (workflows: Service) {
    const { runId } = yield* workflows.start(
      PROJECT_PROPOSAL_WORKFLOW,
      { project: PROJECT } satisfies ProjectProposalInput,
      { idempotencyKey: `proposal-${++starts}` },
    );
    yield* ended(workflows, runId);
    const { run } = yield* workflows.get(runId);
    return yield* decodeProposal(run.result);
  });
  /** Starts a setup: its run, once it asks or has ended. */
  const begin = Effect.fn("test.begin")(function* (
    workflows: Service,
    choices: ProjectSetupChoices,
  ) {
    const { runId } = yield* workflows.start(
      PROJECT_SETUP_WORKFLOW,
      { project: PROJECT, choices } satisfies ProjectSetupInput,
      { idempotencyKey: `setup-${++starts}` },
    );
    yield* workflows
      .waitFor(runId, (run) => ENDED.includes(run.status) || run.detail === PROJECT_SETUP_QUESTION)
      .pipe(Effect.timeout("40 seconds"));
    return runId;
  });
  const answer = Effect.fn("test.answer")(function* (
    workflows: Service,
    runId: string,
    choice: string,
    name: string = PROJECT_SETUP_QUESTION,
    by: { readonly label: string; readonly sessionId?: string } = {
      label: "test",
      sessionId: "owner-session",
    },
  ) {
    const { questions, run } = yield* workflows.get(runId);
    const question = questions.find((one) => one.name === name);
    if (question === undefined) {
      return yield* Effect.die(new Error(`It doesn't ask ${name}: ${run.detail}`));
    }
    if (name === PROJECT_SETUP_QUESTION) {
      const { data } = question.request as { readonly data: { readonly settings: unknown } };
      say((now) => {
        now.asked = data.settings;
      });
    }
    yield* workflows.answer(runId, name, { choice, asking: question.asking! }, by);
  });
  const result = Effect.fn("test.result")(function* (workflows: Service, runId: string) {
    yield* ended(workflows, runId);
    const read = yield* workflows.get(runId);
    const { run } = read;
    return {
      ...read,
      result: yield* decodeResult(run.result),
    };
  });
  /** Waits until a run asks the question `name`. */
  const asks = (workflows: Service, runId: string, name: string) =>
    Effect.gen(function* () {
      for (;;) {
        const found = (yield* workflows.get(runId)).questions.find((one) => one.name === name);
        if (found !== undefined) return found;
        yield* Effect.sleep("20 millis");
      }
    }).pipe(Effect.timeout("30 seconds"));

  const until = (holds: () => boolean) =>
    Effect.gen(function* () {
      while (!holds()) yield* Effect.sleep("20 millis");
    }).pipe(Effect.timeout("30 seconds"));
  const writes = () => calls().filter((call) => call.writes);

  return {
    ...w,
    at,
    /** Waits until the setup is in its change number `nth` outside V3 Studio, and held there. */
    written: (nth: number) =>
      until(
        () =>
          writes().length >= nth &&
          (!NodeFS.existsSync(at("hold")) || NodeFS.existsSync(at("held"))),
      ),
    /** Lets the change go on that the test held, and waits until it has ended. */
    letGo: Effect.suspend(() => {
      NodeFS.rmSync(at("hold"));
      return until(() => !NodeFS.existsSync(at("held")));
    }),
    world: read,
    say,
    /** Changes what the project's tracker says from now on. */
    track: (change: Partial<WorkflowProject>) => {
      project = { ...project, ...change };
    },
    moves,
    prompts,
    archiveReads,
    calls,
    writes,
    list: list_,
    projects,
    propose,
    begin,
    answer,
    result,
    asks,
    ended,
    serve: <A, E>(body: (workflows: Service) => Effect.Effect<A, E, Workflows.Workflows>) =>
      w.serve(Effect.flatMap(Workflows.Workflows, body), NodePath.join(HERE, "setting-up.ts")),
    run: <A, E>(body: Parameters<typeof w.run<A, E>>[0]) =>
      w.run(Effect.andThen(w.migrate, body)).finally(() => {
        process.env["PATH"] = path;
        delete process.env["SETUP_ARCHIVE"];
        api.close();
        warden?.close();
        for (const name of ["world.json", "calls.jsonl"]) left.set(name, textOf(name));
        NodeFS.rmSync(folder, { recursive: true, force: true });
      }),
  };
};

const listed = (...values: ReadonlyArray<string>) => ({
  choices: values.map((value) => ({ value, label: value })),
  problem: null as string | null,
});
/** The lists of tickets a project that was never bound can use, as this server has them. */
export const LISTS = (() => {
  const own = (scope: string, isNew: boolean, ...labels: ReadonlyArray<string>) => ({
    tracker: "v3studio",
    scope,
    isNew,
    labels: listed(...labels),
    states: listed("Backlog", "Todo", "In Progress", "In Review", "Done", "Canceled"),
  });
  const github = {
    tracker: "github",
    scope: REPO,
    isNew: false,
    labels: listed("bug", "loop"),
    states: listed("open", "closed"),
  };
  return {
    now: { tracker: "github", scope: REPO },
    bound: false,
    lists: [own("GEN", false, "area: web"), own("ENGI", true), own("ENG", true), github],
  };
})();

/** All of a proposal's choices, for a setup that keeps them; throws while one is open. */
export const keep = (
  { choices, lists }: ProjectProposal,
  change: Partial<ProjectSetupChoices> = {},
): ProjectSetupChoices => {
  const all = {
    ...Object.fromEntries(Object.entries(choices).map(([name, { value }]) => [name, value])),
    // With the list picked for its tickets, what is proposed for them there.
    ...Object.fromEntries(
      Object.entries(
        lists.tickets?.find(
          ({ scope }) => scope === (change.tickets ?? choices.tickets?.value)?.scope,
        )?.picks ?? {},
      ).map(([name, { value }]) => [name, value]),
    ),
    ...change,
  };
  return decodeInput({ project: PROJECT, choices: all }).choices;
};
