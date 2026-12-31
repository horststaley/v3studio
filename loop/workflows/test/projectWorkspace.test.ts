import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { PACKAGE_SEARCH_STEP, PACKAGE_SEARCH_WORKFLOW } from "@t3tools/contracts/projectSetup";

import type { Workflows } from "../../../apps/server/src/workflows/Workflows.ts";
import { DRAFT, filesOf, keep, setup } from "./setup-harness.ts";

const TIMEOUT = 60_000;
type Service = Workflows["Service"];
type Setup = Awaited<ReturnType<typeof setup>>;
type Change = NonNullable<Parameters<typeof setup>[0]>;

/** An app in C with GTK, whose CI installs its tools and gets one from elsewhere. */
const inC: Change = (world) => {
  world.github.files = filesOf({
    "README.md": "# Engine\n\nInstall `sudo apt install g++` first.",
    "meson.build": "project('engine', 'c')",
    ".github/workflows/ci.yml":
      "jobs:\n  test:\n    steps:\n      - run: sudo apt-get install -y git xvfb \\\n          libgtk-4-dev\n      - run: curl -LO https://example.org/lint.tar.gz\n",
  });
};
const draft = {
  ...DRAFT,
  workspace: "c",
  packages: [
    { name: "libgtk-4-dev", why: "It is built with GTK 4." },
    { name: "libgtk-9-dev", why: "There is no such thing." },
    { name: "-y", why: "It is an option." },
  ],
};
/** The words of `loop/boxes/packages.sh`. */
const NO_ARCHIVE = "Ubuntu's archive couldn't be read";
const PICKED = ["g++", "libgtk-4-dev", "xvfb"];

const start = Effect.fn("test.start")(function* (
  s: Setup,
  workflows: Service,
  change: Parameters<typeof keep>[1] = {},
) {
  const run = yield* s.begin(workflows, keep(yield* s.propose(workflows), change));
  yield* s.answer(workflows, run, "Set up");
  return yield* s.result(workflows, run);
});
const partsOf = (result: Effect.Success<ReturnType<typeof start>>["result"]) => {
  if (!("parts" in result)) throw new Error(`It is ${result.state}`);
  return result.parts;
};
/** Root's commands that change something, in order. */
const commands = (s: Setup) =>
  s.writes().flatMap(({ program, args }) => (program === "sudo" ? [args[2]] : []));

describe("proposing what a project's workspace needs", () => {
  it(
    "picks what its files install, Ubuntu has and the workspace lacks, and says what it left out",
    async () => {
      const s = await setup(inC, { draft });
      const { choices, lists, notYet } = await s.run(s.serve((workflows) => s.propose(workflows)));
      expect(choices.packages).toEqual({
        value: PICKED,
        why: "Its files need these, and the workspace c doesn't have them.",
        by: "model",
      });
      expect(lists.packages).toEqual([
        { name: "g++", why: "Installed in README.md.", by: "rules" },
        { name: "libgtk-4-dev", why: "It is built with GTK 4.", by: "model" },
        { name: "xvfb", why: "Installed in .github/workflows/ci.yml.", by: "rules" },
      ]);
      expect(notYet[0]).toMatchObject({
        text: "Its checks also get tools that can't be added here: example.org/lint.tar.gz.",
        choice: "packages",
      });
      expect(s.prompts[0]).toContain("Ubuntu packages can be added to it");
    },
    TIMEOUT,
  );

  it(
    "says nothing of them when the server can't build a workspace",
    async () => {
      const s = await setup(
        (world) => {
          inC(world);
          delete world.server.list!["packages"];
        },
        { draft },
      );
      const { choices, lists } = await s.run(s.serve((workflows) => s.propose(workflows)));
      expect("packages" in choices || "packages" in lists).toBe(false);
      expect(s.archiveReads).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "leaves them to the owner when Ubuntu's list can't be read, and refuses any then",
    async () => {
      const s = await setup(inC, { draft, noArchive: true });
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const proposal = yield* s.propose(workflows);
            expect(proposal.choices.packages).toMatchObject({ value: [], by: "rules" });
            const run = yield* s.begin(workflows, keep(proposal, { packages: ["xvfb"] }));
            expect((yield* s.result(workflows, run)).result).toEqual({
              state: "refused",
              problems: [
                {
                  choice: "packages",
                  text: "Ubuntu's list of packages can't be read now. Try again in a moment.",
                },
              ],
            });
          }),
        ),
      );
    },
    TIMEOUT,
  );
});

describe("setting up a project with a workspace of its own", () => {
  it(
    "builds what the card names before anything changes, and changes the list later",
    async () => {
      const s = await setup(inC, { draft });
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const proposal = yield* s.propose(workflows);
            const run = yield* s.begin(
              workflows,
              keep(proposal, { packages: PICKED.toReversed() }),
            );
            const [question] = (yield* workflows.get(run)).questions;
            const { data } = question!.request as unknown as {
              readonly data: { readonly body: string; readonly settings: { packages: unknown } };
            };
            expect(data.body).toContain(
              "\n- Workspace: c\n- Ubuntu packages added to it: g++, libgtk-4-dev, xvfb\n",
            );
            expect(data.settings.packages).toEqual(PICKED);
            expect(s.writes()).toEqual([]);
            yield* s.answer(workflows, run, "Set up");
            const { result } = yield* s.result(workflows, run);
            expect(result.state).toBe("ready");
            expect(partsOf(result)[0]).toMatchObject({ title: "Its workspace", state: "done" });
            expect(commands(s)).toEqual(["build", "add"]);
            expect(s.world().server.built).toEqual([PICKED]);

            // Later it is the one choice that may be another.
            const later = yield* s.propose(workflows);
            expect(later.already).toBe(true);
            expect(later.choices.packages).toMatchObject({ value: PICKED });
            const second = yield* start(s, workflows, { packages: ["xvfb"] });
            expect(second.result.state).toBe("ready");
            expect(s.world().server.built).toEqual([PICKED, ["xvfb"]]);
            const less = yield* s.propose(workflows);
            expect(less.choices.packages?.value).toEqual(["xvfb"]);
            // What its files install besides is there to add.
            expect(less.lists.packages?.map(({ name }) => name)).toEqual([
              "xvfb",
              "libgtk-4-dev",
              "g++",
            ]);

            // Nothing said of them keeps them, and none at all needs no build.
            const same = yield* start(s, workflows, { packages: undefined });
            expect(same.result.state).toBe("ready");
            const held = () => s.world().server.list!["projects"].at(-1).packages;
            expect(held()).toEqual(["xvfb"]);
            expect((yield* start(s, workflows, { packages: [] })).result.state).toBe("ready");
            expect(held()).toEqual([]);
            expect(s.world().server.built).toHaveLength(2);
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it.each([
    [
      "Ubuntu has no package called xvfb",
      { text: "Ubuntu has no package called xvfb.", choice: "packages" },
    ],
    ["xvfb: its own setup failed", { text: "xvfb: its own setup failed.", choice: "packages" }],
    [
      "the disk has too little room: this build needs 6 GiB free, and 2 GiB are free",
      {
        choice: undefined,
        text: "It couldn't be built. The server says: the disk has too little room: this build needs 6 GiB free, and 2 GiB are free.",
      },
    ],
  ])(
    "changes nothing when the build says: %s",
    async (says, part) => {
      const s = await setup(
        (world) => {
          inC(world);
          world.server.build = [says];
        },
        { draft },
      );
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const { result } = yield* start(s, workflows);
            const [first, ...others] = partsOf(result);
            expect(first).toMatchObject({
              title: "Its workspace",
              state: "missing",
              text: part.text,
            });
            expect(first?.choice).toBe(part.choice);
            for (const { state, text } of others) {
              expect(state).toBe("missing");
              expect(text).toBe("Not started, as this comes first: its workspace.");
            }
            expect(commands(s)).toEqual(["build"]);
            expect(s.writes()).toHaveLength(1);
            // Started again, it goes on.
            const again = yield* start(s, workflows);
            expect(again.result.state).toBe("ready");
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "proposes them after an unfinished setup that said nothing of them, as older apps don't",
    async () => {
      const s = await setup(
        (world) => {
          inC(world);
          world.server.lacks = ["checks: read"];
        },
        { draft },
      );
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const { result } = yield* start(s, workflows, { packages: undefined });
            expect(result.state).toBe("incomplete");
            const { already, choices, lists } = yield* s.propose(workflows);
            expect(already).toBe(true);
            expect(choices.packages).toMatchObject({
              value: [],
              why: "Nothing was added to its workspace yet.",
            });
            expect(lists.packages?.map(({ name }) => name).toSorted()).toEqual(PICKED);
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "builds it before the server's GitHub App is in, and then asks for that",
    async () => {
      const s = await setup(
        (world) => {
          inC(world);
          world.github.gateIn = false;
        },
        { draft },
      );
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const run = yield* s.begin(workflows, keep(yield* s.propose(workflows)));
            yield* s.answer(workflows, run, "Set up");
            yield* s.asks(workflows, run, "access/gate");
            expect(s.world().server.built).toEqual([PICKED]);
            s.say((world) => {
              world.github.gateIn = true;
            });
            const { result } = yield* s.result(workflows, run);
            expect(result.state).toBe("ready");
            expect(partsOf(result)[0]).toMatchObject({ title: "Its workspace", state: "done" });
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "waits for another build",
    async () => {
      const s = await setup(
        (world) => {
          inC(world);
          world.server.build = ["busy"];
        },
        { draft },
      );
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            expect((yield* start(s, workflows)).result.state).toBe("ready");
            expect(commands(s)).toEqual(["build", "build", "add"]);
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "builds it again by itself while Ubuntu's archive doesn't answer, on the same Yes",
    async () => {
      const s = await setup(
        (world) => {
          inC(world);
          world.server.build = [NO_ARCHIVE, "busy"];
        },
        { draft },
      );
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const { result, steps } = yield* start(s, workflows);
            expect(result.state).toBe("ready");
            expect(steps.filter(({ kind }) => kind === "ask")).toHaveLength(1);
            expect(commands(s)).toEqual(["build", "build", "build", "add"]);
            expect(steps.map(({ title }) => title)).toContain(
              "Ubuntu's archive doesn't answer: waiting a little, then trying again",
            );
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it.each([
    ["the archive stays out", [NO_ARCHIVE, NO_ARCHIVE, NO_ARCHIVE]],
    ["a build is cut off by it", [`it took longer than 60 minutes: ${NO_ARCHIVE}`]],
  ])(
    "says that Ubuntu's archive was out of reach when %s",
    async (_, build) => {
      const s = await setup(
        (world) => {
          inC(world);
          world.server.build = [...build];
        },
        { draft },
      );
      const { result } = await s.run(s.serve((workflows) => start(s, workflows)));
      expect(partsOf(result)[0]).toMatchObject({
        title: "Its workspace",
        state: "missing",
        text: "It couldn't be built, as Ubuntu's archive, where its packages come from, was out of reach.",
        todo: "Start the setup again later with the same choices.",
      });
      expect(partsOf(result)[0]?.choice).toBeUndefined();
      expect(commands(s)).toEqual(build.map(() => "build"));
      expect(s.writes()).toHaveLength(build.length);
    },
    TIMEOUT,
  );

  it(
    "builds nothing and changes nothing on a Yes that doesn't count",
    async () => {
      const s = await setup(
        (world) => {
          inC(world);
          world.server.build = ["no yes"];
        },
        { draft },
      );
      const { result } = await s.run(s.serve((workflows) => start(s, workflows)));
      expect(result.state).toBe("declined");
      expect(commands(s)).toEqual(["build"]);
      expect(s.writes()).toHaveLength(1);
    },
    TIMEOUT,
  );

  it(
    "refuses what is no package of Ubuntu's before it asks",
    async () => {
      const s = await setup(inC, { draft });
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const proposal = yield* s.propose(workflows);
            const many = Array.from({ length: 101 }, (_, at) => `p${at}`);
            for (const [packages, says] of [
              [["libgtk-9-dev"], "Ubuntu has no package called libgtk-9-dev."],
              [["xvfb+"], "Ubuntu has no package called xvfb+."],
              [["-y"], "Ubuntu has no package called -y."],
              [["xvfb=1"], "Ubuntu has no package called xvfb=1."],
              [["xvfb; id"], "One of the tools has a name"],
              [["$(id)"], "One of the tools has a name"],
              [["xvfb", "xvfb"], "each once"],
              [many, "at most 100"],
            ] as const) {
              const run = yield* s.begin(workflows, keep(proposal, { packages }));
              const { result } = yield* s.result(workflows, run);
              expect(result).toMatchObject({
                state: "refused",
                problems: [{ choice: "packages", text: expect.stringContaining(says) }],
              });
            }
            expect(s.writes()).toEqual([]);
          }),
        ),
      );
    },
    TIMEOUT,
  );
});

describe("looking for a package", () => {
  const search = Effect.fn("test.search")(function* (workflows: Service, query: string) {
    const { runId } = yield* workflows.start(
      PACKAGE_SEARCH_WORKFLOW,
      { query },
      { idempotencyKey: `search-${query}` },
    );
    yield* workflows
      .waitFor(runId, (run) => run.status === "skipped")
      .pipe(Effect.timeout("30 seconds"));
    const { steps } = yield* workflows.get(runId);
    return steps.find(({ name }) => name === PACKAGE_SEARCH_STEP)?.result;
  });

  it(
    "answers in its step, reads Ubuntu's list once, and ends as a run that isn't kept",
    async () => {
      const s = await setup();
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            expect(yield* search(workflows, "GTK")).toEqual({
              packages: [
                { name: "libgtk-4-1", summary: "GTK graphical user interface library" },
                { name: "libgtk-4-dev", summary: "development files for the GTK library" },
              ],
              more: false,
            });
            expect(yield* search(workflows, "nothing like it")).toEqual({
              packages: [],
              more: false,
            });
            expect(s.archiveReads).toHaveLength(6);
            const short = yield* Effect.exit(
              workflows.start(PACKAGE_SEARCH_WORKFLOW, { query: "a" }, { idempotencyKey: "a" }),
            );
            expect(short._tag).toBe("Failure");
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "answers null when the list can't be read",
    async () => {
      const s = await setup(undefined, { noArchive: true });
      expect(await s.run(s.serve((workflows) => search(workflows, "gtk")))).toBeNull();
    },
    TIMEOUT,
  );
});

describe("building projects' workspaces again", () => {
  const nothing: [number, string] = [0, "Every project's workspace is built on its standard one"];
  it.each<[string, Array<[number, string]>, string, string]>([
    ["has nothing to do", [nothing], "skipped", "up to date"],
    [
      "waits for agents, and names what it built",
      [
        [4, "v3studio-project: nothing changed, since that would cut into these:\nbox demo"],
        [0, "Done: built again on their new standard workspace:\nowner/engine\nowner/repo"],
      ],
      "completed",
      "Built again for owner/engine, owner/repo",
    ],
    [
      "says why one couldn't be built",
      [[1, "packages.sh: the disk is full\nv3studio-project: not every workspace could be built"]],
      "stopped",
      "so it keeps the one it has: the disk is full",
    ],
    ["does nothing on a server without the command", [[1, "sudo: a password"]], "skipped", "up to"],
  ])(
    "%s",
    async (_, rebuild, status, says) => {
      const s = await setup((world) => {
        world.server.rebuild = rebuild;
      });
      const run = await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const { runId } = yield* workflows.start(
              "loop-workspace-rebuild",
              { scheduledAt: "2026-12-29T04:30:00.000Z" },
              { idempotencyKey: "rebuild" },
            );
            return yield* workflows
              .waitFor(runId, ({ status }) => ["skipped", "completed", "stopped"].includes(status))
              .pipe(Effect.timeout("30 seconds"));
          }),
        ),
      );
      expect(run.status).toBe(status);
      expect(run.detail).toContain(says);
    },
    TIMEOUT,
  );
});
