import * as NodeFS from "node:fs";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { keep, REPO, setup } from "./setup-harness.ts";

const TIMEOUT = 60_000;
/** An empty repository no App reaches, which takes the most steps there are. */
const bare = () =>
  setup(
    (world) => {
      Object.assign(world.github, {
        branches: [],
        pulls: [],
        checks: {},
        files: {},
        gateIn: false,
        loopIn: false,
        letsIn: true,
      });
    },
    { commits: false },
  );
type Setup = Awaited<ReturnType<typeof bare>>;

/** What a setup leaves, however often it was cut short. */
const leaves = (s: Setup) => {
  const { github, server } = s.world();
  return {
    rulesets: github.rulesets.map(({ name }) => name),
    branches: github.branches,
    projects: server.list!["projects"].map(({ repo }: { repo: string }) => repo),
    tickets: [...s.tickets.values()].map(({ title }) => title),
    list: Object.keys(s.list().projects),
  };
};
const ALL = {
  rulesets: [
    "V3 Studio: who may change main",
    "V3 Studio: what must pass before a merge into main",
  ],
  branches: ["main"],
  projects: ["owner/repo", REPO],
  tickets: ["Add the Test check"],
  list: ["example", "engine"],
};
const begun = (s: Setup) =>
  s.serve(
    Effect.fn(function* (workflows) {
      const run = yield* s.begin(workflows, keep(yield* s.propose(workflows)));
      yield* s.answer(workflows, run, "Set up");
      yield* s.written(1);
      return run;
    }),
  );

describe("a setup that a stop of the server cuts short", () => {
  // Root's command, both Apps, root's again, the first commit and two rulesets.
  it.each([1, 2, 3, 4, 5, 6, 7])(
    "goes on from its change number %i outside, and does each once",
    async (nth) => {
      const s = await bare();
      const read = await s.run(
        Effect.gen(function* () {
          NodeFS.writeFileSync(s.at("hold"), String(nth));
          const run = yield* s.serve(
            Effect.fn(function* (workflows) {
              const id = yield* s.begin(workflows, keep(yield* s.propose(workflows)));
              yield* s.answer(workflows, id, "Set up");
              yield* s.written(nth);
              return id;
            }),
          );
          // The call it was in ends on its own, with nobody to hear of it.
          yield* s.letGo;
          const ended = yield* s.serve((workflows) => s.result(workflows, run));
          return { ...ended, left: leaves(s) };
        }),
      );
      expect(read.result).toMatchObject({ state: "ready" });
      expect(read.left).toEqual(ALL);
    },
    TIMEOUT,
  );

  it(
    "does no step's work twice when all it noted since the Yes is lost",
    async () => {
      const s = await bare();
      const read = await s.run(
        Effect.gen(function* () {
          NodeFS.writeFileSync(s.at("hold"), "1");
          const run = yield* begun(s);
          yield* s.snapshot;
          yield* s.letGo;
          const first = yield* s.serve((workflows) => s.result(workflows, run));
          yield* s.killed;
          const again = yield* s.serve((workflows) => s.result(workflows, run));
          return { first, again, left: leaves(s) };
        }),
      );
      expect(read.first.result).toMatchObject({ state: "ready" });
      expect(read.again.result).toMatchObject({ state: "ready" });
      expect(read.left).toEqual(ALL);
    },
    TIMEOUT,
  );
});
