// The owner changes a ticket while its run goes, end to end on the test V3 Studio of `harness.ts`:
// a text they approved reaches every later agent and no merge passes it by; an edit no one
// approved reaches none.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { changeOf, ticketChanged } from "../lib/briefs.ts";
import {
  builds,
  dispatches,
  type Ended,
  type GateRequest,
  reviews,
  type Rewrite,
  runTicket,
  type Scenario,
  sha,
  type World,
} from "./harness.ts";

const HEADS = [1, 2, 3, 4].map((push) => sha(`push ${push}`));
const [H1, H2] = HEADS as [string, string, string, string];
const TICKET = NodePath.join(import.meta.dirname, "..", "ticket.ts");
const OLD = "Please add the thing.";
const NEW = "Please add the thing, in blue.";
const NEWER = "Please add the thing, in green.";
const ON = { dispatcher: { runs: 2, wakes: 6 } };

/** A gate that wants the owner's Merge for the exact head, as the warden's does with no permit. */
const wantsYes = (world: () => World | undefined) => ({
  gate: ({ head }: GateRequest) =>
    world()?.answered.some(({ name, choice }) => name === `merge/${head}` && choice === "Merge") ===
    true
      ? { allow: true, reasons: [] }
      : { allow: false, reasons: ["the owner answered no merge question for this head"] },
});

/** Builds and pushes a head each time; reviewers approve, but for the steps in `changes`. */
const run = (
  rewrites: Readonly<Record<string, ReadonlyArray<Rewrite>>>,
  over: Partial<Scenario> & {
    readonly changes?: ReadonlyArray<string>;
    /** Whether the gate wants the owner's Merge. */
    readonly asks?: boolean;
  } = {},
) => {
  let pushed = 0;
  let seen: World | undefined;
  const { changes = [], asks = false, project, ...rest } = over;
  return runTicket({
    agent: (turn, world) => {
      seen = world;
      return turn.step === "dispatch"
        ? dispatches()
        : turn.step === "build" || turn.step.startsWith("fix/")
          ? builds(world, turn, HEADS[pushed++]!)
          : reviews(world, turn, changes.includes(turn.step) ? "changes" : "approve");
    },
    answer: () => undefined,
    rewrites: (at) => rewrites[at],
    ...(asks ? { warden: wantsYes(() => seen) } : {}),
    project: { ...ON, ...project },
    ...rest,
  });
};

const prompt = (world: World, name: string) =>
  world.turns.findLast((turn) => turn.step === name)?.prompt ?? "";
const step = (ended: Ended, name: string) => ended.steps.find((one) => one.name === name);
/** The steps whose agent was given `text`. */
const heard = (world: World, text: string) =>
  world.turns.filter((turn) => turn.prompt.includes(text)).map((turn) => turn.step);
/** The ticket's text as `name`'s brief gives it, first of all that is quoted there. */
const given = (world: World, name: string) =>
  /```text\n([\s\S]*?)\n```/.exec(prompt(world, name))?.[1];
const merged = (world: World) => world.github.merges.map((merge) => merge.sha);
/** What the dispatcher is told of the ticket: every round's reviews are news of their own. */
const kinds = (world: World) =>
  world.news.map((event) => event.kind).filter((kind) => kind !== "reviewed");
const REVIEWS = (round: number) => [`review/${round}/reviewer-1`, `review/${round}/reviewer-2`];

describe("a change to the ticket the owner approved during its run", () => {
  it("made during the build reaches every reviewer of the next review", async () => {
    const ended = await run({ build: [{ title: "Add a blue thing", body: NEW }] });
    expect(ended.run.status).toBe("completed");
    expect(given(ended.world, "build")).toBe(OLD);
    expect(heard(ended.world, "in blue")).toEqual(REVIEWS(1));
    for (const name of REVIEWS(1)) {
      expect(given(ended.world, name)).toBe(NEW);
      expect(prompt(ended.world, name)).toContain(
        `Changed in round 1:\n\nThe title was \` Add a thing \` and is now \` Add a blue thing \`.\n\nIt said:\n\n\`\`\`text\n${OLD}\n\`\`\`\n\nIt says now:\n\n\`\`\`text\n${NEW}\n\`\`\``,
      );
    }
    expect(step(ended, "ticket/1")).toMatchObject({
      group: "Round 1",
      outcome: "The ticket changed",
      points: [
        "Its title was “Add a thing”, and is now “Add a blue thing”",
        `It said: “${OLD}”`,
        `It says now: “${NEW}”`,
      ],
    });
    expect(step(ended, "ticket/1")?.bookkeeping).toBeUndefined();
    // Reviewed against the new text already, so there is no round more.
    expect(merged(ended.world)).toEqual([H1]);
    expect(ended.world.agentStarts).toEqual(["dispatch", "build", ...REVIEWS(1)]);
    expect(kinds(ended.world)).toEqual([]);
  });

  it("made while the ticket is planned reaches the first build", async () => {
    const ended = await run({ dispatch: [{ body: NEW }] }, { answer: () => "Build" });
    expect(ended.run.status).toBe("completed");
    expect(given(ended.world, "build")).toBe(NEW);
    expect(prompt(ended.world, "build")).toContain("Changed before the first round:");
  });

  it("made during a review reaches the fix, beside an instruction from before it", async () => {
    const ended = await run(
      { "review/2/reviewer-1": [{ body: NEW }] },
      {
        project: { rounds: 1 },
        changes: ["review/1/reviewer-1", "review/2/reviewer-2"],
        answer: (name) =>
          name === "stuck/2"
            ? { choice: "Go on with an instruction", reason: "Keep the helper." }
            : name === "stuck/3"
              ? "More rounds"
              : undefined,
      },
    );
    expect(ended.run.status).toBe("completed");
    // One round's reviewers never judge by two texts.
    for (const name of REVIEWS(2)) expect(given(ended.world, name)).toBe(OLD);
    expect(heard(ended.world, "in blue")).toEqual(["fix/2", ...REVIEWS(3)]);
    const fix = prompt(ended.world, "fix/2");
    expect(fix).toContain("After round 1:\n\n```text\nKeep the helper.\n```");
    expect(fix).toContain(
      "Changed in round 2, after the owner gave all of the instructions above:",
    );
    expect(fix).toContain(
      "an instruction the owner gave before a change rests on a part that changed, the new text wins. Everything else in them still stands",
    );
    // Still told to each later agent.
    expect(heard(ended.world, "Keep the helper.")).toEqual([...REVIEWS(2), "fix/2", ...REVIEWS(3)]);
  });

  it("made during a clean review has the version reviewed once more before the merge is asked", async () => {
    const ended = await run(
      { "review/1/reviewer-2": [{ body: NEW }] },
      {
        asks: true,
        project: { rounds: 1 },
        answer: (name) => (name === `merge/${H1}` ? "Merge" : undefined),
      },
    );
    expect(ended.run.status).toBe("completed");
    expect(ended.world.agentStarts).toEqual(["dispatch", "build", ...REVIEWS(1), ...REVIEWS(2)]);
    expect(heard(ended.world, "in blue")).toEqual(REVIEWS(2));
    expect(step(ended, "ticket/1/gate/1")?.outcome).toBe(
      "The ticket changed, so this version is reviewed once more",
    );
    expect(ended.world.answered.map(({ name }) => name)).toEqual([`merge/${H1}`]);
    expect(JSON.stringify(ended.world.answered[0]?.request)).toContain(
      "You changed the ticket during the run: this version was reviewed against the new text.",
    );
    expect(merged(ended.world)).toEqual([H1]);
    expect(kinds(ended.world)).toEqual([]);
  });

  it("made with the merge card open merges only once the version passed against it", async () => {
    const ended = await run(
      { [`merge/${H1}`]: [{ body: NEW }] },
      { asks: true, answer: (name) => (name === `merge/${H1}` ? "Merge" : undefined) },
    );
    expect(ended.run.status).toBe("completed");
    expect(heard(ended.world, "in blue")).toEqual(REVIEWS(2));
    expect(ended.world.answered).toHaveLength(1);
    // The card was asked on the old text, before the change, so it says nothing of one.
    expect(JSON.stringify(ended.world.answered[0]?.request)).not.toContain("changed the ticket");
    expect(step(ended, "ticket/1/gate/2")).toMatchObject({
      outcome: "The ticket changed, so this version is reviewed once more before your merge",
      points: [`It said: “${OLD}”`, `It says now: “${NEW}”`],
    });
    const names = ended.steps.map(({ name }) => name);
    expect(names.some((name) => name.startsWith("land/1/"))).toBe(false);
    expect(merged(ended.world)).toEqual([H1]);
    expect(kinds(ended.world)).toEqual(["again"]);
  });

  it("made between the last look and the merge stops that merge for one more review", async () => {
    const ended = await run({ [`gate/${H1}`]: [{ body: NEW }] });
    expect(ended.run.status).toBe("completed");
    expect(step(ended, "land/1/1")?.outcome).toBe("Not merged: the ticket changed");
    expect(step(ended, "ticket/1/gate/2")?.outcome).toBe(
      "The ticket changed, so this version is reviewed once more",
    );
    expect(heard(ended.world, "in blue")).toEqual(REVIEWS(2));
    expect(merged(ended.world)).toEqual([H1]);
    expect(step(ended, "land/2/1")?.outcome).toBe("Merged pull request #7");
  });

  it("asks about the fixed version when the open card's one doesn't pass against it", async () => {
    const ended = await run(
      { [`merge/${H1}`]: [{ body: NEW }] },
      { asks: true, changes: ["review/2/reviewer-2"], answer: () => "Merge" },
    );
    expect(ended.run.status).toBe("completed");
    expect(ended.world.answered.map(({ name }) => name)).toEqual([`merge/${H1}`, `merge/${H2}`]);
    expect(JSON.stringify(ended.world.answered[1]?.request)).toContain(
      "this version was reviewed against the new text",
    );
    expect(given(ended.world, "fix/2")).toBe(NEW);
    expect(merged(ended.world)).toEqual([H2]);
  });

  it("made with the merge card open reaches the fix when the owner sends it back", async () => {
    const ended = await run(
      { [`merge/${H1}`]: [{ body: NEW }] },
      {
        asks: true,
        answer: (name) =>
          name === `merge/${H1}` ? { choice: "Send it back", reason: "Name it Save." } : "Merge",
      },
    );
    expect(ended.run.status).toBe("completed");
    expect(given(ended.world, "fix/1")).toBe(NEW);
    expect(prompt(ended.world, "fix/1")).toContain("Name it Save.");
    // Both are of round 1, and the instruction is the later word.
    expect(prompt(ended.world, "fix/1")).toContain(
      "Changed in round 1, before the owner gave any of the instructions above:",
    );
    expect(merged(ended.world)).toEqual([H2]);
    expect(kinds(ended.world)).toEqual([]);
  });

  it("made twice in a round gives the last text alone", async () => {
    const ended = await run(
      { "review/1/reviewer-1": [{ body: NEW }, { body: NEWER }] },
      { changes: ["review/1/reviewer-1"] },
    );
    expect(ended.run.status).toBe("completed");
    expect(heard(ended.world, "in blue")).toEqual([]);
    expect(given(ended.world, "fix/1")).toBe(NEWER);
    expect(prompt(ended.world, "fix/1").match(/Changed in round/g)).toHaveLength(1);
  });

  it("made once more later shows each change, oldest first", async () => {
    const ended = await run(
      { build: [{ body: NEW }], "review/1/reviewer-1": [{ body: OLD }] },
      { changes: ["review/1/reviewer-1"] },
    );
    const fix = prompt(ended.world, "fix/1");
    expect(given(ended.world, "fix/1")).toBe(OLD);
    expect(fix.match(/Changed in round 1:/g)).toHaveLength(2);
    expect(fix.lastIndexOf(`It said:\n\n\`\`\`text\n${NEW}`)).toBeGreaterThan(
      fix.indexOf(`It says now:\n\n\`\`\`text\n${NEW}`),
    );
  });

  it("is the text a restart goes on with, once the run saw it", async () => {
    let died = 0;
    const ended = await run(
      { "review/1/reviewer-1": [{ body: NEW }], "fix/1": [{ body: NEWER }] },
      {
        changes: ["review/1/reviewer-1"],
        dies: (turn) =>
          turn.step === "fix/1" && died++ < 2 ? "The provider went away." : undefined,
        upgrade: { from: TICKET, at: "fix/1" },
      },
    );
    expect(ended.world.paused?.run.status).toBe("paused");
    expect(ended.run.status).toBe("completed");
    // Seen before the restart, and used after it, though a newer one was approved meanwhile.
    expect(given(ended.world, "fix/1")).toBe(NEW);
    expect(prompt(ended.world, "fix/1")).not.toContain("in green");
    for (const name of REVIEWS(2)) expect(given(ended.world, name)).toBe(NEWER);
  });

  it("replaces nothing in a run from before the update, which replays as it was", async () => {
    const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-before-"));
    NodeFS.cpSync(NodePath.join(TICKET, "..", "lib"), NodePath.join(folder, "lib"), {
      recursive: true,
    });
    const source = NodeFS.readFileSync(TICKET, "utf8");
    const before = source.replace(/\n *approval: Option\.getOrNull\([^\n]*,/, "");
    if (before === source) throw new Error("ticket.ts no longer marks a run that looks.");
    NodeFS.writeFileSync(NodePath.join(folder, "ticket.ts"), before);
    try {
      const ended = await run(
        { "stuck/2": [{ body: NEW }] },
        {
          project: { rounds: 1 },
          changes: ["review/1/reviewer-1"],
          upgrade: { from: NodePath.join(folder, "ticket.ts"), at: "stuck/2" },
          answer: (name) => (name === "stuck/2" ? "More rounds" : undefined),
        },
      );
      expect(ended.run.status).toBe("completed");
      expect(heard(ended.world, "in blue")).toEqual([]);
      expect(ended.steps.filter(({ name }) => /^ticket\/\d|\/ticket$/.test(name))).toEqual([]);
      expect(ended.world.agentStarts).toEqual(ended.world.turns.map((turn) => turn.step));
      expect(merged(ended.world)).toEqual([H2]);
    } finally {
      NodeFS.rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe("a ticket whose text no one approved anew", () => {
  it("keeps the run's text after an edit, and tells the dispatcher once", async () => {
    const ended = await run(
      { build: [{ body: NEW, edit: true }] },
      { changes: ["review/1/reviewer-1"] },
    );
    expect(ended.run.status).toBe("completed");
    expect(heard(ended.world, "in blue")).toEqual([]);
    expect(kinds(ended.world)).toEqual(["edited"]);
    expect(step(ended, "ticket/1")?.outcome).toContain("edited without your Yes");
    // The later looks find the same edit and have nothing new to say.
    expect(step(ended, "ticket/2")?.bookkeeping).toBe(true);
    expect(ended.world.agentStarts).toEqual([
      "dispatch",
      "build",
      "review/1/reviewer-1",
      "fix/1",
      ...REVIEWS(2),
    ]);
    expect(merged(ended.world)).toEqual([H2]);
  });

  it("tells the dispatcher of an edit under the open merge card too, and merges as asked", async () => {
    const ended = await run(
      { [`merge/${H1}`]: [{ body: NEW, edit: true }] },
      { asks: true, answer: (name) => (name === `merge/${H1}` ? "Merge" : undefined) },
    );
    expect(ended.run.status).toBe("completed");
    expect(kinds(ended.world)).toEqual(["edited"]);
    expect(step(ended, "ticket/1/gate/2")?.outcome).toContain("edited without your Yes");
    expect(heard(ended.world, "in blue")).toEqual([]);
    expect(ended.world.agentStarts).toEqual(["dispatch", "build", ...REVIEWS(1)]);
    expect(merged(ended.world)).toEqual([H1]);
  });

  it("takes the approved text, not an edit made after it", async () => {
    const ended = await run({ build: [{ body: NEW }, { body: NEWER, edit: true }] });
    for (const name of REVIEWS(1)) expect(given(ended.world, name)).toBe(NEW);
    expect(heard(ended.world, "in green")).toEqual([]);
    expect(kinds(ended.world)).toEqual(["edited"]);
  });

  it("isn't changed by a Yes from before the run, or by how the tracker marks a list", async () => {
    const ended = await run(
      { build: [{ body: `${OLD}  \n` }] },
      {
        // The run started on a permit, from a text edited since the owner's last Yes.
        approved: { title: "Add a thing", body: "An older text." },
      },
    );
    expect(ended.run.status).toBe("completed");
    expect(heard(ended.world, "An older text.")).toEqual([]);
    expect(heard(ended.world, "The owner changed the ticket")).toEqual([]);
    expect(ended.world.agentStarts).toHaveLength(4);
    expect(kinds(ended.world)).toEqual([]);
  });

  it("costs a run whose ticket stays as it is no agent, no round and no news", async () => {
    const ended = await run({});
    expect(ended.world.agentStarts).toEqual(["dispatch", "build", ...REVIEWS(1)]);
    expect(kinds(ended.world)).toEqual([]);
    const looks = ended.steps.filter(({ name }) => /^ticket\/\d|\/ticket$/.test(name));
    expect(looks.length).toBeGreaterThan(0);
    expect(looks.every((look) => look.bookkeeping === true)).toBe(true);
    expect(heard(ended.world, "The owner changed the ticket")).toEqual([]);
  });
});

describe("what changed in a ticket", () => {
  it("is the lines from the first that differs to the last", () => {
    const was = { title: "T", body: "Same.\n\nIn blue.\n\nRules:\n- one" };
    const now = { title: "T", body: "Same.\n\nIn green.\nOr red.\n\nRules:\n- one" };
    expect(changeOf(was, now, 2)).toEqual({
      round: 2,
      after: 0,
      text: { was: "In blue.", now: "In green.\nOr red." },
    });
    expect(changeOf(was, { ...was, body: `${was.body}\n- two` }, 1).text).toEqual({
      was: "",
      now: "- two",
    });
    expect(changeOf(was, { title: "U", body: was.body.replace("- one", "* one") }, 1)).toEqual({
      round: 1,
      after: 0,
      title: { was: "T", now: "U" },
    });
  });

  it("is told by which of the owner's instructions came before it", () => {
    const given = (after: number, count: number) =>
      ticketChanged(
        {
          displayKey: "T-1",
          url: "https://tracker.test/T-1",
          title: "T",
          body: "In green.",
          changes: [
            changeOf({ title: "T", body: "In blue." }, { title: "T", body: "In green." }, 1, after),
          ],
        },
        Array.from({ length: count }, (_, index) => ({ round: 1, text: `Say ${index}.` })),
      ).match(/Changed in round 1.*:/)?.[0];
    expect(given(0, 0)).toBe("Changed in round 1:");
    expect(given(1, 3)).toBe(
      "Changed in round 1, after the owner gave the first of the instructions above and before the others:",
    );
    expect(given(2, 3)).toContain("the first 2 of the instructions above");
  });

  it("is both texts whole when only blank lines differ, as beside HTML", () => {
    const [was, now] = ["<p>In blue.</p>\nRules", "<p>In blue.</p>\n\nRules"];
    expect(changeOf({ title: "T", body: was }, { title: "T", body: now }, 1).text).toEqual({
      was,
      now,
    });
  });
});
