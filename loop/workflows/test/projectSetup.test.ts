import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import type { ProjectSetupResult } from "@t3tools/contracts/projectSetup";
import * as Effect from "effect/Effect";

import { cardBody, type ProjectSettings } from "../lib/projectCard.ts";
import type { Workflows } from "../../../apps/server/src/workflows/Workflows.ts";
import { keep, PROJECT, REPO, setup } from "./setup-harness.ts";

const TIMEOUT = 60_000;
type Setup = Awaited<ReturnType<typeof setup>>;
type Service = Workflows["Service"];

/** The parts of a setup that are missing, by title, with what they say. */
const missingIn = (result: ProjectSetupResult) => {
  if (!("parts" in result)) throw new Error(`It is ${result.state}`);
  return Object.fromEntries(
    result.parts.flatMap(({ title, state, text }) => (state === "missing" ? [[title, text]] : [])),
  );
};
/** One setup from a proposal to its end, with the owner's Yes. */
const whole = Effect.fn("test.whole")(function* (
  s: Setup,
  workflows: Service,
  change: Parameters<typeof keep>[1] = {},
) {
  const proposal = yield* s.propose(workflows);
  const run = yield* s.begin(workflows, keep(proposal, change));
  yield* s.answer(workflows, run, "Set up");
  return { proposal, id: run, ...(yield* s.result(workflows, run)) };
});
const served = (s: Setup, change?: Parameters<typeof keep>[1]) =>
  s.run(s.serve((workflows) => whole(s, workflows, change)));

describe("setting a project up", () => {
  it(
    "does all of it on one Yes, and leaves every other project as it was",
    async () => {
      const s = await setup();
      const before = s.list();
      const read = await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const proposal = yield* s.propose(workflows);
            const id = yield* s.begin(workflows, keep(proposal));
            expect(s.writes()).toEqual([]);
            const [question] = (yield* workflows.get(id)).questions;
            yield* s.answer(workflows, id, "Set up");
            const { result, run } = yield* s.result(workflows, id);
            const list = s.list();
            const briefs = String(list.projects["engine"]?.["briefs"]);
            const builder = NodeFS.readFileSync(NodePath.join(briefs, "builder.md"), "utf8");
            const again = yield* s.propose(workflows);
            return { question, result, run, list, builder, again, saved: yield* s.settings };
          }),
        ),
      );
      const request = read.question?.request as unknown as {
        readonly kind: string;
        readonly choices: ReadonlyArray<string>;
        readonly data: { readonly settings: ProjectSettings; readonly body: string };
      };
      expect(request.kind).toBe("project");
      expect(request.choices).toEqual(["Set up", "No"]);
      expect(Object.keys(request.data).toSorted()).toEqual(["body", "settings"]);
      expect(request.data.body).toBe(cardBody(request.data.settings));

      expect(missingIn(read.result)).toEqual({});
      expect(read.result.state).toBe("ready");
      expect(read.run.detail).toBe("Set up.");
      expect(read.run.tags).toEqual([`project:${PROJECT}`]);

      const { engine, ...others } = read.list.projects;
      expect({ ...read.list, projects: others }).toEqual(before);
      expect(engine).toMatchObject({
        on: false,
        repo: REPO,
        base: "main",
        checkout: request.data.settings.checkout,
        worktrees: request.data.settings.worktrees,
      });
      expect(read.builder).toContain("{{plan}}");
      expect(read.builder.trimEnd().endsWith("npm test")).toBe(true);
      const [now, was] = read.saved;
      expect(now?.values.entries["example"]).toEqual(
        was?.values.entries["example"] ?? now?.values.entries["example"],
      );
      expect(now?.values.entries["engine"]).toMatchObject({
        on: false,
        values: { project: PROJECT, repo: REPO, labels: ["loop"], started: "In Progress" },
      });
      // The project dispatcher's switch is off unless it is set.
      expect(now?.values.entries["engine"]?.values["dispatcher"] ?? false).toBe(false);

      // Two rulesets: whoever may update the branch waits for the gate and the checks all the same.
      const [add, ...posts] = s.writes();
      expect(add?.args).toEqual(["-n", "/usr/local/sbin/v3studio-project", "add", read.run.runId]);
      const rules = posts.map(({ input }) => JSON.parse(input));
      expect(rules).toHaveLength(2);
      expect(rules[0]).toMatchObject({
        enforcement: "active",
        conditions: { ref_name: { include: ["refs/heads/main"] } },
        bypass_actors: [
          { actor_type: "RepositoryRole", actor_id: 5 },
          { actor_type: "Integration", actor_id: 66 },
        ],
        rules: [{ type: "update" }, { type: "deletion" }],
      });
      expect(rules[1].bypass_actors).toHaveLength(1);
      expect(rules[1].rules[0].parameters.required_status_checks).toEqual([
        { context: "loop/gate", integration_id: 77 },
        { context: "Lint" },
        { context: "Test" },
      ]);

      // What it has is what the next proposal says, and there is nothing left to choose.
      expect(read.again.already).toBe(true);
      expect(read.again.name).toBe("engine");
      expect(read.again.choices.base.why).toBe("The project has this already.");
      expect(read.again.choices.instructions.value).toBe(request.data.settings.instructions);
    },
    TIMEOUT,
  );

  it(
    "gives an empty repository its first commit and files the ticket that adds its check",
    async () => {
      const s = await setup(
        (world) => {
          Object.assign(world.github, { branches: [], pulls: [], checks: {}, files: {} });
        },
        { commits: false },
      );
      // The clone gets GitHub's commit, although another remote of it is gone.
      const git = (...args: ReadonlyArray<string>) =>
        NodeChildProcess.execFileSync("git", args, { stdio: "pipe" });
      git("init", "-q", s.at("origin"));
      const author = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
      git("-C", s.at("origin"), ...author, "commit", "-q", "--allow-empty", "-m", "Add a README");
      git("-C", s.at("engine"), "remote", "add", "origin", s.at("origin"));
      git("-C", s.at("engine"), "remote", "add", "backup", s.at("nowhere"));
      // Tickets of the same title that aren't the one on the card.
      s.file({ key: "GEN-1", title: "Add the Test check", body: "Something else" });
      s.file({ key: "GEN-2", title: "Add the Test check", body: "Something else", labels: [] });
      // Words of its own instructions that a brief has before them, too.
      const own = "What this project's owner says about it, for every agent:";
      const { result, proposal } = await served(s, {
        instructions: `Build it with make.\n\n${own}\n\nTest it with make test.`,
      });
      expect(missingIn(result)).toEqual({});
      const { input } = s.writes().find(({ args }) => args.at(-1)?.endsWith("README.md"))!;
      expect(Buffer.from(JSON.parse(input).content, "base64").toString()).toBe("# engine\n");
      expect([...s.tickets.values()].slice(2)).toMatchObject([
        {
          title: "Add the Test check",
          body: proposal.choices.firstTicket.value?.body,
          labels: ["loop"],
        },
      ]);
      expect(s.world().server.list!["buildersChangeChecks"]).toEqual([PROJECT]);
    },
    TIMEOUT,
  );

  it(
    "changes nothing on a No, or on a Yes that doesn't count",
    async () => {
      const s = await setup((world) => {
        world.server.add = ["no yes"];
      });
      const before = s.list();
      const phone = { label: "a phone", sessionId: "someone-elses" };
      const cases = [
        ["No", undefined, "you said no."],
        ["Set up", { label: "a command" }, "the Yes came from no app that you signed in to."],
        [
          "Set up",
          phone,
          "your Yes has to come from a device that the server's owner has confirmed.",
        ],
      ] as const;
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const choices = keep(yield* s.propose(workflows));
            for (const [choice, by, text] of cases) {
              const run = yield* s.begin(workflows, choices);
              yield* s.answer(workflows, run, choice, "setup", by);
              const ended = yield* s.result(workflows, run);
              expect(ended.result).toEqual({ state: "declined", text });
              expect(ended.run.detail).toBe(`Nothing was set up: ${text}`);
            }
            expect(s.list()).toEqual(before);
            // Root was asked once, for the answer that only the warden could tell didn't count.
            expect(s.writes().map(({ program }) => program)).toEqual(["sudo"]);
            const { choices: next } = yield* s.propose(workflows);
            expect(next.base.why).toBe("GitHub's default branch.");
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "refuses choices that aren't in the lists or can't be shown, before it asks",
    async () => {
      const s = await setup(undefined, {
        models: { planner: ["claude-*"], builder: ["claude-*"], reviewers: ["claude-*", "gpt-*"] },
      });
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const proposal = yield* s.propose(workflows);
            const change = {
              repo: "owner/other",
              base: "no-such",
              dailyUsdMicros: 1,
              checks: ["Lint", "Unheard of"],
              builder: { instanceId: "codex", model: "gpt-5" },
              reviewers: [{ instanceId: "claude", model: "claude-opus-5-6" }],
              workspace: "../node",
              sites: "all",
              labels: ["ghost"],
              started: "Done",
              done: "Nowhere",
              instructions: "Run `make`.",
              firstTicket: { title: "a\nb", body: "x" },
            };
            for (const [name, value] of Object.entries(change)) {
              const run = yield* s.begin(workflows, keep(proposal, { [name]: value }));
              const { result } = yield* s.result(workflows, run);
              expect(result.state, name).toBe("refused");
              const { problems } = result as Extract<typeof result, { state: "refused" }>;
              expect(problems.map(({ choice }) => choice)).toContain(name);
            }
            const run = yield* s.begin(workflows, keep(proposal, { workspace: "../node" }));
            const { run: ended } = yield* s.result(workflows, run);
            expect(ended.detail).toBe("Nothing was set up: one choice doesn't fit.");
            expect(s.writes()).toEqual([]);
          }),
        ),
      );
    },
    TIMEOUT,
  );
});

describe("a setup that can't do all of it", () => {
  it(
    "starts nothing else when a service won't start, and goes on when it is started again",
    async () => {
      const s = await setup((world) => {
        world.server.add = ["broken", "no yes"];
      });
      const before = s.list();
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const first = yield* whole(s, workflows, { base: "dev", dailyUsdMicros: 7_000_000 });
            expect(first.run.detail).toBe("5 things are missing.");
            expect(missingIn(first.result)["The server's settings"]).toContain(
              "a service of the loop didn't start with its new settings.",
            );
            expect(s.list()).toEqual(before);
            expect(s.writes()).toHaveLength(1);
            // A Yes that doesn't count takes nothing from what the last one was for.
            const refused = yield* whole(s, workflows, { base: "main" });
            expect(refused.result.state).toBe("declined");

            const second = yield* whole(s, workflows);
            expect(second.proposal.choices).toMatchObject({
              base: { value: "dev", why: "You chose this last time." },
              dailyUsdMicros: { value: 7_000_000, why: "You chose this last time." },
            });
            expect(missingIn(second.result)).toEqual({});
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "proposes afresh what was chosen last time and is gone",
    async () => {
      const s = await setup((world) => {
        world.server.add = ["broken"];
      });
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            yield* whole(s, workflows, { base: "dev" });
            s.say((world) => {
              world.github.branches = ["main"];
            });
            const { base, checks } = (yield* s.propose(workflows)).choices;
            expect(checks.why).toBe("You chose this last time.");
            expect(base).toMatchObject({
              value: "main",
              why: "What you chose last time isn't possible any more. GitHub's default branch.",
            });
            // Renamed on GitHub, and the clone's remote with it.
            s.say((world) => {
              world.github.repo.full_name = "owner/motor";
            });
            s.track({
              repos: { choices: [{ value: "owner/motor", label: "owner/motor" }], problem: null },
            });
            const { blocked, choices } = yield* s.propose(workflows);
            expect(blocked).toEqual([]);
            expect(choices.repo).toMatchObject({
              value: "owner/motor",
              why: "What you chose last time isn't possible any more. The project's repository on GitHub.",
            });
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "refuses for what couldn't be read alone, and says nothing false of a choice",
    async () => {
      const s = await setup();
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const choices = keep(yield* s.propose(workflows), { labels: ["far down"] });
            const problems = Effect.fn(function* (detail: string) {
              const run = yield* s.begin(workflows, choices);
              const { result, run: ended } = yield* s.result(workflows, run);
              expect(ended.detail).toBe(`Nothing was set up: ${detail}`);
              return "problems" in result ? result.problems : [];
            });
            const labels = [{ value: "loop", label: "loop" }];
            s.track({ labels: { choices: labels, problem: "There are more." } });
            expect(yield* problems("one choice doesn't fit.")).toEqual([
              {
                choice: "labels",
                text: "Not all of the tracker's labels could be read, and this isn't one of those read.",
              },
            ]);
            s.track({
              labels: { choices: [], problem: "No tracker" },
              states: { choices: [], problem: "No tracker" },
            });
            s.say((world) => {
              world.server.list = null;
              world.github.signedOut = true;
            });
            const said = yield* problems("something has to be put right first.");
            // The server, GitHub and the tracker, once each.
            expect(said).toHaveLength(3);
            expect(said.every(({ choice }) => choice === null)).toBe(true);
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "leaves a project on that you turned on, and says so",
    async () => {
      const s = await setup((world) => {
        world.github.noRules = true;
      });
      const text = await s.run(
        Effect.gen(function* () {
          yield* s.serve((workflows) => whole(s, workflows));
          yield* s.change({}, "engine", true);
          const { result } = yield* s.serve((workflows) => whole(s, workflows));
          expect((yield* s.settings)[0]?.values.entries["engine"]?.on).toBe(true);
          const parts = "parts" in result ? result.parts : [];
          return parts.find(({ title }) => title === "The workflows' settings")?.text;
        }),
      );
      expect(text).toBe("The settings are in place, and you have it on already.");
    },
    TIMEOUT,
  );

  it(
    "says how to set the rules when this sign-in may not, and does the rest",
    async () => {
      const s = await setup((world) => {
        world.github.noRules = true;
      });
      const { result, run, steps } = await served(s);
      expect(run.detail).toBe("One thing is missing.");
      const lines = steps.map(({ outcome }) => outcome);
      expect(lines).toContain("Missing: GitHub's branch rules");
      expect(lines.at(-1)).toBe("What is set up is as you chose it");
      expect("parts" in result && result.parts.at(-1)).toMatchObject({
        title: "GitHub's branch rules",
        todo: expect.stringContaining("set the rules by hand"),
        url: `https://github.com/${REPO}/settings/rules`,
      });
    },
    TIMEOUT,
  );

  it(
    "says which permissions the server's GitHub App lacks",
    async () => {
      const s = await setup((world) => {
        world.server.lacks = ["checks: write"];
      });
      const { result, steps } = await served(s);
      expect(missingIn(result)).toEqual({
        "The server's settings":
          "The GitHub App gate-app lacks permissions it needs: checks: write.",
      });
      const lines = steps.map(({ outcome }) => outcome);
      expect(lines).toContain("Missing: permissions of the server's GitHub App");
    },
    TIMEOUT,
  );

  it(
    "doesn't propose or show a first ticket that is filed already",
    async () => {
      const s = await setup((world) => {
        Object.assign(world.github, { pulls: [], checks: {}, noRules: true });
      });
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const { result, proposal } = yield* whole(s, workflows);
            expect(Object.keys(missingIn(result))).toEqual(["GitHub's branch rules"]);
            const { firstTicket, checks } = (yield* s.propose(workflows)).choices;
            expect(firstTicket).toMatchObject({ value: null, why: "It is filed already." });
            expect(checks.value).toEqual(["Test"]);
            s.say((world) => {
              world.github.noRules = false;
            });
            // The same choices again, the ticket among them.
            const run = yield* s.begin(workflows, keep(proposal));
            const { request } = yield* s.asks(workflows, run, "setup");
            expect(JSON.stringify(request)).toContain("This files no first ticket.");
            yield* s.answer(workflows, run, "Set up");
            expect(missingIn((yield* s.result(workflows, run)).result)).toEqual({});
            expect(s.tickets.size).toBe(1);
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "says when the tracker turns out to have other states than those picked",
    async () => {
      const s = await setup();
      const states = ["Doing", "Shipped"].map((value) => ({ value, label: value }));
      const { result } = await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const run = yield* s.begin(workflows, keep(yield* s.propose(workflows)));
            s.track({ states: { choices: states, problem: null } });
            yield* s.answer(workflows, run, "Set up");
            return yield* s.result(workflows, run);
          }),
        ),
      );
      const parts = "parts" in result ? result.parts : [];
      expect(parts.filter(({ state }) => state === "missing")).toEqual([
        {
          title: "The workflows' settings",
          state: "missing",
          text: "They are in place, but the tracker has no such state as you picked for a ticket.",
          todo: "Pick one that it has in the workflows' settings, before you turn the project on.",
        },
      ]);
    },
    TIMEOUT,
  );

  it.each([
    ["the server", "The server's settings couldn't be read."],
    ["the App", "GitHub couldn't be asked as the workflows' own GitHub App."],
  ])(
    "doesn't take %s for gone when it can't be read back",
    async (which, why) => {
      const s = await setup();
      const { result } = await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const run = yield* s.begin(workflows, keep(yield* s.propose(workflows)));
            // The second ruleset is the last thing it writes.
            NodeFS.writeFileSync(s.at("hold"), "3");
            yield* s.answer(workflows, run, "Set up");
            yield* s.written(3);
            s.say((world) => {
              if (which === "the App") world.github.appDown = true;
              else world.server.list = null;
            });
            yield* s.letGo;
            return yield* s.result(workflows, run);
          }),
        ),
      );
      expect(missingIn(result)).toEqual({
        "Reading it all back": `It couldn't be read back. ${why}`,
      });
    },
    TIMEOUT,
  );

  it.each([
    [
      "before the Yes",
      {
        "GitHub access for the workflows":
          "It couldn't be looked at. The workflows have another GitHub App by now.",
        "GitHub's branch rules":
          "Not started, as this comes first: GitHub access for the workflows.",
      },
      0,
    ],
    [
      "after the rules",
      { "GitHub access for the workflows": "It was done, but it isn't there as you chose it." },
      2,
    ],
  ])(
    "isn't done when the workflows get another GitHub App %s, which the rules don't let merge",
    async (when, missing, rulesets) => {
      const s = await setup();
      const swap = () => s.say((world) => void (world.github.loopApp = 67));
      const { result } = await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const run = yield* s.begin(workflows, keep(yield* s.propose(workflows)));
            if (when === "before the Yes") swap();
            else NodeFS.writeFileSync(s.at("hold"), "3");
            yield* s.answer(workflows, run, "Set up");
            if (when === "after the rules") {
              yield* s.written(3);
              swap();
              yield* s.letGo;
            }
            return yield* s.result(workflows, run);
          }),
        ),
      );
      expect(missingIn(result)).toEqual(missing);
      expect(s.world().github.rulesets).toHaveLength(rulesets);
    },
    TIMEOUT,
  );

  it(
    "doesn't say that this sign-in may not set rules when GitHub only fails",
    async () => {
      const s = await setup();
      const { result } = await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const run = yield* s.begin(workflows, keep(yield* s.propose(workflows)));
            NodeFS.writeFileSync(s.at("hold"), "1");
            yield* s.answer(workflows, run, "Set up");
            yield* s.written(1);
            s.say((world) => {
              world.github.fails = 500;
            });
            yield* s.letGo;
            return yield* s.result(workflows, run);
          }),
        ),
      );
      expect(missingIn(result)).toEqual({
        "GitHub's branch rules":
          "It couldn't be done. GitHub answered with 500, which says nothing of the project.",
      });
    },
    TIMEOUT,
  );

  it(
    "drops a first ticket chosen last time once the repository has checks",
    async () => {
      const s = await setup((world) => {
        Object.assign(world.github, { pulls: [], checks: {} });
        world.server.add = ["broken"];
      });
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const first = yield* whole(s, workflows);
            expect(first.proposal.choices.checks.value).toEqual(["Test"]);
            s.say((world) => {
              world.github.pulls = [world.github.head];
              world.github.checks = { [world.github.head]: { runs: ["Lint"], statuses: [] } };
            });
            const run = yield* s.begin(workflows, keep(first.proposal));
            const { result } = yield* s.result(workflows, run);
            expect("problems" in result && result.problems.map(({ choice }) => choice)).toEqual([
              "checks",
              "firstTicket",
            ]);
            const { choices } = yield* s.propose(workflows);
            expect(choices.checks.value).toEqual(["Lint"]);
            expect(choices.firstTicket.value).toBeNull();
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "never writes into the folder where another project has its briefs",
    async () => {
      const s = await setup();
      const file = s.list();
      const example = file.projects["example"]!;
      const old = String(example["briefs"]);
      const folder = NodePath.join(NodePath.dirname(old), "engine");
      const cut =
        "Build.\n\nWhat this project's owner says about it, for every agent:\n\nIts words.\n";
      NodeFS.cpSync(old, folder, { recursive: true });
      for (const role of ["dispatch", "builder", "reviewer"]) {
        NodeFS.writeFileSync(NodePath.join(folder, `${role}.md`), cut);
      }
      example["briefs"] = folder;
      NodeFS.writeFileSync(s.projects, JSON.stringify(file));
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const { result, proposal } = yield* whole(s, workflows);
            expect(missingIn(result)).toEqual({});
            expect(proposal.name).toBe("engine-2");
            const { projects } = s.list();
            expect(projects["engine-2"]?.["briefs"]).toBe(`${folder}-2`);
            expect(projects["example"]?.["briefs"]).toBe(folder);
            expect(NodeFS.readFileSync(NodePath.join(folder, "builder.md"), "utf8")).toBe(cut);
            expect(NodeFS.existsSync(NodePath.join(folder, "builder.md.old"))).toBe(false);
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "goes by the first ticket's own states, which a list may not show yet",
    async () => {
      const s = await setup((world) => {
        Object.assign(world.github, { pulls: [], checks: {} });
      });
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const proposal = yield* s.propose(workflows);
            const { title, body } = proposal.choices.firstTicket.value!;
            s.file({ key: "GEN-1", title, body, states: [{ category: "open", name: "Doing" }] });
            const run = yield* s.begin(workflows, keep(proposal));
            yield* s.answer(workflows, run, "Set up");
            const { result } = yield* s.result(workflows, run);
            expect(Object.keys(missingIn(result))).toEqual(["The workflows' settings"]);
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "goes on over the briefs of a setup that was cut short, and never over anyone else's",
    async () => {
      const s = await setup();
      const folder = NodePath.join(
        NodePath.dirname(String(s.list().projects["example"]?.["briefs"])),
        "engine",
      );
      const builder = NodePath.join(folder, "builder.md");
      const cut =
        "Build.\n\nWhat this project's owner says about it, for every agent:\n\nOld words.\n";
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            NodeFS.mkdirSync(folder, { recursive: true });
            NodeFS.writeFileSync(builder, "My own brief.");
            const first = yield* s.propose(workflows);
            expect(first.blocked.map(({ text }) => text)).toEqual([
              "The project has instructions for its agents already that no setup wrote, and they stay.",
            ]);
            const run = yield* s.begin(workflows, keep(first));
            expect((yield* s.result(workflows, run)).result.state).toBe("refused");
            expect(NodeFS.readFileSync(builder, "utf8")).toBe("My own brief.");

            NodeFS.writeFileSync(builder, cut);
            const { result } = yield* whole(s, workflows, { instructions: "New words." });
            expect(missingIn(result)).toEqual({});
            expect(NodeFS.readFileSync(builder, "utf8")).toContain("New words.");
            expect(NodeFS.readFileSync(`${builder}.old`, "utf8")).toBe(cut);
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "takes rules that ask for more than the card said for others",
    async () => {
      const s = await setup();
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const choices = keep((yield* whole(s, workflows)).proposal);
            s.say(({ github }) => {
              github.rulesets = JSON.parse(
                JSON.stringify(github.rulesets).replace(
                  '"strict_required_status_checks_policy":false',
                  '"strict_required_status_checks_policy":true',
                ),
              );
            });
            const run = yield* s.begin(workflows, choices);
            yield* s.answer(workflows, run, "Set up");
            const { result } = yield* s.result(workflows, run);
            expect(missingIn(result)["GitHub's branch rules"]).toContain("say something else");
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "leaves rules of the same name that say something else, and refuses other choices than are set",
    async () => {
      const s = await setup((world) => {
        world.github.rulesets = [{ id: 1, name: "V3 Studio: who may change main", rules: [] }];
      });
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const { result, proposal } = yield* whole(s, workflows);
            expect(missingIn(result)["GitHub's branch rules"]).toContain("say something else");
            expect(s.world().github.rulesets).toHaveLength(1);
            // Set up by hand in one of the server's files, and in no other yet.
            const [{ sites, checks: _, ...rest }] = s.world().server.list!["projects"].slice(-1);
            s.say((world) => {
              world.server.list!["projects"] = [
                { ...rest, sites, workspace: null, checks: ["Old"] },
              ];
            });
            const half = yield* s.begin(workflows, keep(proposal));
            expect((yield* s.result(workflows, half)).result).toMatchObject({
              problems: [
                { choice: "checks", text: expect.stringContaining("by hand on the server") },
              ],
            });
            s.say((world) => {
              world.server.list!["projects"] = [
                { ...rest, sites, checks: proposal.choices.checks.value },
              ];
            });
            const change = { done: "Canceled", workspace: "c" };
            const run = yield* s.begin(workflows, keep(proposal, change));
            expect((yield* s.result(workflows, run)).result).toMatchObject({
              problems: [
                { choice: "done", text: expect.stringContaining("in the workflows' settings") },
                { choice: "workspace", text: expect.stringContaining("by hand on the server") },
              ],
            });
          }),
        ),
      );
    },
    TIMEOUT,
  );
});

describe("a setup that has to wait", () => {
  it(
    "takes its turn after another of the same project, so nothing is there twice",
    async () => {
      const s = await setup((world) => {
        Object.assign(world.github, { pulls: [], checks: {} });
      });
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const choices = keep(yield* s.propose(workflows));
            const runs = [yield* s.begin(workflows, choices), yield* s.begin(workflows, choices)];
            for (const run of runs) yield* s.answer(workflows, run, "Set up");
            for (const run of runs) {
              expect((yield* s.result(workflows, run)).result.state).toBe("ready");
            }
          }),
        ),
      );
      expect([...s.tickets.values()].map(({ title }) => title)).toEqual(["Add the Test check"]);
      expect(s.world().github.rulesets).toHaveLength(2);
    },
    TIMEOUT,
  );

  it(
    "waits while something is at work on the server",
    async () => {
      const s = await setup((world) => {
        world.server.add = ["busy", "busy"];
      });
      const { result, steps } = await served(s);
      expect(result.state).toBe("ready");
      expect(steps.filter(({ name }) => /^server\/\d+$/.test(name))).toHaveLength(3);
    },
    TIMEOUT,
  );

  it(
    "says in the server's own words why it didn't take the project",
    async () => {
      const s = await setup((world) => {
        world.server.add = ["no GitHub"];
      });
      const { result } = await served(s);
      expect(missingIn(result)["The server's settings"]).toBe(
        "The server didn't take it. It says: GitHub answered HTTP 500 for the App.",
      );
    },
    TIMEOUT,
  );

  it(
    "asks for each GitHub App that can't reach the repository, and goes on once it can",
    async () => {
      const s = await setup((world) => {
        Object.assign(world.github, { gateIn: false, loopIn: false });
      });
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const run = yield* s.begin(workflows, keep(yield* s.propose(workflows)));
            yield* s.answer(workflows, run, "Set up");
            for (const [which, app] of [
              ["gate", "gate-app"],
              ["loop", "loop-app"],
            ] as const) {
              const { request } = yield* s.asks(workflows, run, `access/${which}`);
              expect(request).toMatchObject({
                kind: "access",
                choices: ["Stop waiting"],
                data: { onlyYou: true },
                links: [{ url: `https://github.com/apps/${app}/installations/new` }],
              });
              expect((yield* workflows.get(run)).run.status).toBe("waiting");
              s.say((world) => {
                // A look that fails says nothing about the App.
                if (which === "gate") world.server.add = ["no GitHub"];
                world.github[`${which}In`] = true;
              });
            }
            const { result, questions } = yield* s.result(workflows, run);
            expect(missingIn(result)).toEqual({});
            expect(questions).toEqual([]);
            // While the question is up it only looks, and doesn't wait for a quiet moment.
            const adds = s.calls().filter(({ args }) => args[2] === "add");
            expect(adds[0]?.args.at(-1)).toBe(run);
            expect(adds.at(-1)?.args.at(-1)).toBe("--now");
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "asks nobody when GitHub takes it from this sign-in, and stops waiting when told to",
    async () => {
      const s = await setup((world) => {
        Object.assign(world.github, { gateIn: false, loopIn: false, letsIn: true });
      });
      const { result, steps } = await served(s);
      expect(missingIn(result)).toEqual({});
      expect(steps.filter(({ kind }) => kind === "ask")).toHaveLength(1);

      const t = await setup((world) => {
        // GitHub names the installation, which it holds back.
        world.github.suspended = true;
      });
      await t.run(
        t.serve(
          Effect.fn(function* (workflows) {
            const run = yield* t.begin(workflows, keep(yield* t.propose(workflows)));
            yield* t.answer(workflows, run, "Set up");
            yield* t.asks(workflows, run, "access/loop");
            yield* t.answer(workflows, run, "Stop waiting", "access/loop");
            const { result } = yield* t.result(workflows, run);
            expect(missingIn(result)).toEqual({
              "GitHub access for the workflows": `The GitHub App loop-app can't reach ${REPO}.`,
              "GitHub's branch rules":
                "Not started, as this comes first: GitHub access for the workflows.",
            });
          }),
        ),
      );
    },
    TIMEOUT,
  );
});
