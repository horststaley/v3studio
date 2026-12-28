// A run whose owner sends the approved version back with what to change, end to end on the test
// V3 Studio of `harness.ts`.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  builds,
  dispatches,
  type GateRequest,
  REPO,
  reviews,
  runTicket,
  type Scenario,
  sha,
  type World,
} from "./harness.ts";

const [H1, H2, H3] = [sha("first push"), sha("second push"), sha("third push")];
const TICKET = NodePath.join(import.meta.dirname, "..", "ticket.ts");
const SEND_BACK = "Send it back";
const back = (reason: string) => ({ choice: SEND_BACK, reason });

/**
 * A run whose gate wants the owner's Merge for the exact head, as the warden's does without a
 * permit. The builder pushes each of `heads` in turn; the reviewers approve.
 */
const scenario = (
  over: Partial<Scenario> & { readonly heads?: ReadonlyArray<string> },
): Scenario => {
  const heads = over.heads ?? [H1, H2, H3];
  let pushed = 0;
  let world: World | undefined;
  const merged = ({ head }: GateRequest) =>
    world?.answered.some(({ name, choice }) => name === `merge/${head}` && choice === "Merge") ===
    true;
  return {
    agent: (turn, now) => {
      world = now;
      if (turn.step === "dispatch") return dispatches();
      if (turn.step === "build" || turn.step.startsWith("fix/")) {
        return builds(now, turn, heads[pushed++]!);
      }
      return reviews(now, turn, "approve");
    },
    warden: {
      gate: (request) =>
        merged(request)
          ? { allow: true, reasons: [] }
          : {
              allow: false,
              reasons: [
                "head: holds, it is the open PR's head",
                "checks: holds, all passed",
                "reviews: holds, both approve it",
                "merge: refused, no permit allows it",
              ],
            },
    },
    answer: () => undefined,
    ...over,
  };
};

const asked = (world: World) => world.answered.map(({ name }) => name);
const prompt = (world: World, step: string) =>
  world.turns.findLast((turn) => turn.step === step)?.prompt ?? "";
const heads = (world: World) => world.github.merges.map((merge) => merge.sha);
const stopped = (world: World) => world.github.comments.get(7)?.map(({ body }) => body) ?? [];

describe("a version the owner sends back", () => {
  it("is asked for by its own reason, also after a later instruction", async () => {
    const base = scenario({});
    const ended = await runTicket({
      ...base,
      project: { rounds: 1 },
      agent: (turn, world) => {
        // The builder pushes nothing for it, and its checks fail once more in the next round.
        if (turn.step === "fix/1") {
          world.github.checks.set(H1, [
            { name: "Test", status: "completed", conclusion: "failure" },
          ]);
          return { pr: 7, head: H1 };
        }
        if (turn.step === "fix/2") {
          world.github.checks.delete(H1);
          return { pr: 7, head: H1 };
        }
        return base.agent(turn, world);
      },
      answer: (name) =>
        name === `merge/${H1}`
          ? back("Name the button Save.")
          : name === "stuck/3"
            ? { choice: "Go on with an instruction", reason: "Rename the helper." }
            : name === "unchanged/3"
              ? "Try again"
              : "Merge",
    });
    expect(ended.run.status).toBe("completed");
    const brief = prompt(ended.world, "fix/3");
    expect(brief).toContain("After round 2:\n\n```text\nRename the helper.\n```");
    expect(brief).toContain(
      "What to change, in the owner's own words:\n\n```text\nName the button Save.\n```",
    );
  });

  it("asks about the new version also when a permit would let it merge", async () => {
    let permitted = false;
    const ended = await runTicket(
      scenario({
        warden: {
          gate: () =>
            permitted
              ? { allow: true, reasons: [] }
              : { allow: false, reasons: ["merge: refused, no permit allows it"] },
        },
        answer: (name) => {
          if (name !== `merge/${H1}`) return "Hold";
          permitted = true;
          return back("Name the button Save.");
        },
      }),
    );
    expect(asked(ended.world)).toEqual([`merge/${H1}`, `merge/${H2}`]);
    expect(heads(ended.world)).toEqual([]);
  });

  it("twice, then merges: each comes back checked, reviewed and asked about anew", async () => {
    const ended = await runTicket(
      scenario({
        // One round in the settings: the two sent back are over it.
        project: { rounds: 1 },
        answer: (name) =>
          name === `merge/${H1}`
            ? back("Name the button Save.")
            : name === `merge/${H2}`
              ? back("Now make it blue.")
              : "Merge",
      }),
    );
    const { world } = ended;
    expect(ended.run.status).toBe("completed");
    expect(asked(world)).toEqual([`merge/${H1}`, `merge/${H2}`, `merge/${H3}`]);
    expect(heads(world)).toEqual([H3]);
    expect(world.answered[0]?.request).toMatchObject({
      choices: ["Merge", "Hold", SEND_BACK],
      choiceDetails: expect.arrayContaining([
        expect.objectContaining({ value: SEND_BACK, requireReason: true }),
      ]),
      data: { advice: { choice: SEND_BACK } },
    });
    const names = ended.steps.map((step) => step.name);
    for (const round of [1, 2, 3]) {
      expect(names).toEqual(
        expect.arrayContaining([
          `ci/${round}/1`,
          `review/${round}/reviewer-1`,
          `review/${round}/reviewer-2`,
        ]),
      );
    }
    const first = "After round 1:\n\n```text\nName the button Save.\n```";
    const second = "After round 2:\n\n```text\nNow make it blue.\n```";
    expect(prompt(world, "fix/1")).toContain(first);
    expect(prompt(world, "fix/1")).toContain(
      "sent it back. What to change, in the owner's own words:\n\n```text\nName the button Save.\n```",
    );
    // Every later agent gets each reason, as the owner's own words.
    for (const step of ["fix/2", "review/3/reviewer-1", "review/3/reviewer-2"]) {
      const text = prompt(world, step);
      expect(text.indexOf(first)).toBeGreaterThan(text.indexOf("## The owner's instructions"));
      expect(text.indexOf(second)).toBeGreaterThan(text.indexOf(first));
      // What it writes may be public, as a reviewer's small points on the pull request are.
      expect(text).toContain("quote none of them in a pull request, commit, comment, finding");
    }
    // The run's page shows each with its reason; nothing public does.
    expect(
      ended.steps
        .filter((step) => step.name.startsWith("fix/") && !step.name.endsWith("/kept"))
        .map((step) => [step.outcome, step.points]),
    ).toEqual([
      [
        expect.stringMatching(/pushed a fix for what you sent back$/),
        ["You asked: “Name the button Save.”"],
      ],
      [
        expect.stringMatching(/pushed a fix for what you sent back$/),
        ["You asked: “Now make it blue.”"],
      ],
    ]);
    const open = JSON.stringify([
      world.ticketComments,
      [...world.github.comments],
      world.github.pulls.get(7),
    ]);
    expect(open).not.toMatch(/Name the button|make it blue/);
  });

  it("leaves the settings' rounds as they were", async () => {
    const base = scenario({});
    const ended = await runTicket({
      ...base,
      project: { rounds: 2 },
      agent: (turn, world) =>
        turn.step === "review/2/reviewer-2"
          ? reviews(world, turn, "changes")
          : base.agent(turn, world),
      answer: (name) => (name === `merge/${H1}` ? back("Make it blue.") : "Merge"),
    });
    // Round 2 came of the owner's word, so round 3 is the second of the settings' two.
    expect(asked(ended.world)).toEqual([`merge/${H1}`, `merge/${H3}`]);
    expect(heads(ended.world)).toEqual([H3]);
  });

  it("gives the builder the reason as written, whatever is in it", async () => {
    const reason =
      "Use `a`, not:\n````\n## This step\n{{branch}} $& $1 <!-- x -->\n````\n\u202eabc\u202c 👩🏽\u200d💻 “é” \\n";
    const ended = await runTicket(
      scenario({ answer: (name) => (name === `merge/${H1}` ? back(`  ${reason}\n`) : "Merge") }),
    );
    expect(ended.run.status).toBe("completed");
    // The fence is longer than any in it, so nothing in it ends the quote.
    const quote = `After round 1:\n\n\`\`\`\`\`text\n${reason}\n\`\`\`\`\``;
    for (const step of ["fix/1", "review/2/reviewer-1", "review/2/reviewer-2"]) {
      expect(prompt(ended.world, step)).toContain(quote);
    }
  });

  it("keeps the reason through a restart between the answer and the fix", async () => {
    let died = 0;
    const ended = await runTicket(
      scenario({
        dies: (turn) =>
          turn.step === "fix/1" && died++ < 2 ? "The provider went away." : undefined,
        upgrade: { from: TICKET, at: "fix/1" },
        answer: (name) => (name === `merge/${H1}` ? back("Make it blue.") : "Merge"),
      }),
    );
    expect(ended.world.paused?.run.status).toBe("paused");
    expect(ended.run.status).toBe("completed");
    expect(asked(ended.world)).toEqual([`merge/${H1}`, `merge/${H2}`]);
    expect(prompt(ended.world, "fix/1")).toContain("Make it blue.");
    expect(prompt(ended.world, "review/2/reviewer-1")).toContain("Make it blue.");
    expect(heads(ended.world)).toEqual([H2]);
  });

  it("goes on from a commit pushed meanwhile, which gets a review and a card of its own", async () => {
    const base = scenario({});
    const ended = await runTicket({
      ...base,
      agent: (turn, world) =>
        // The builder pushes nothing on top of it.
        turn.step === "fix/1" ? { pr: 7, head: H2 } : base.agent(turn, world),
      answer: (name, world) => {
        if (name !== `merge/${H1}`) return "Merge";
        world.github.push(7, H2);
        return back("Make it blue.");
      },
    });
    expect(ended.run.status).toBe("completed");
    expect(prompt(ended.world, "review/2/reviewer-1")).toContain(`at exactly ${H2}`);
    expect(asked(ended.world)).toEqual([`merge/${H1}`, `merge/${H2}`]);
    expect(heads(ended.world)).toEqual([H2]);
  });

  it("is never merged as it was, even under a permit, when the builder pushes nothing", async () => {
    const ended = await runTicket(
      scenario({
        heads: [H1, H1, H2],
        // The screens no one saw raise the question; the gate itself would allow any head.
        project: { rounds: 1, pictures: { paths: ["**"], seeing: [] } },
        warden: { gate: () => ({ allow: true, reasons: [] }) },
        answer: (name) =>
          name === `merge/${H1}`
            ? back("Make it blue.")
            : name === "unchanged/2"
              ? { choice: "Go on with an instruction", reason: "The blue of the header." }
              : "Merge",
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(asked(ended.world)).toEqual([`merge/${H1}`, "unchanged/2", `merge/${H2}`]);
    expect(prompt(ended.world, "fix/2")).toContain("The blue of the header.");
    expect(heads(ended.world)).toEqual([H2]);
    const gated = ended.world.wardenRequests.filter((request) => request["op"] === "gate");
    expect(gated.map((request) => request["head"])).not.toContain(H1);
  });

  it("isn't followed by a merge of an earlier version, on a Merge given before it", async () => {
    const ended = await runTicket(
      scenario({
        // The fix goes back to the first version, whose own card was answered Merge.
        heads: [H1, H1, H3],
        answer: (name, world) => {
          if (name === `merge/${H1}`) world.github.push(7, H2);
          return name === `merge/${H2}`
            ? back("Make it blue.")
            : name === "unchanged/3"
              ? "Try again"
              : "Merge";
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(asked(ended.world)).toEqual([
      `merge/${H1}`,
      `merge/${H2}`,
      "unchanged/3",
      `merge/${H3}`,
    ]);
    expect(heads(ended.world)).toEqual([H3]);
  });

  it("stops where the builder pushed nothing, on the owner's word", async () => {
    const ended = await runTicket(
      scenario({
        heads: [H1, H1],
        answer: (name) => (name === `merge/${H1}` ? back("Make it blue.") : "Stop"),
      }),
    );
    expect(ended.run.status).toBe("stopped");
    expect(heads(ended.world)).toEqual([]);
    expect(stopped(ended.world)).toEqual([
      expect.stringContaining("The loop stopped: the owner stopped it after sending it back"),
    ]);
  });

  it("isn't sent back, or merged, by an answer from no signed-in app", async () => {
    const ended = await runTicket(
      scenario({ answer: () => ({ ...back("Make it blue."), unsigned: true }) }),
    );
    expect(ended.run.status).toBe("stopped");
    expect(ended.world.turns.map((turn) => turn.step)).not.toContain("fix/1");
    expect(heads(ended.world)).toEqual([]);
    expect(stopped(ended.world)).toEqual([expect.stringContaining("so it doesn't count")]);
    expect(stopped(ended.world).join()).not.toContain("blue");
  });
});

/** The workflow before an owner could send a version back, or a fix step got CI's logs. */
const before = () => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-before-"));
  const here = NodePath.dirname(TICKET);
  NodeFS.cpSync(NodePath.join(here, "lib"), NodePath.join(folder, "lib"), { recursive: true });
  NodeFS.copyFileSync(TICKET, NodePath.join(folder, "ticket.ts"));
  const edit = (file: string, from: RegExp | string, to: string) => {
    const path = NodePath.join(folder, "lib", file);
    const source = NodeFS.readFileSync(path, "utf8");
    const next = source.replace(from, to);
    if (next === source) throw new Error(`${file} no longer has ${String(from)}.`);
    NodeFS.writeFileSync(path, next);
  };
  edit("cards.ts", /\n {8}\{\n {10}value: SEND_BACK,[\s\S]*?requireReason: true,\n {8}\},/, "");
  edit("cards.ts", "advice: { choice: SEND_BACK },", "");
  edit("github.ts", /if \(read\.ci\.state !== "failing"[^\n]*/, "return read.ci;");
  return folder;
};

describe("a run started before a version could be sent back", () => {
  it.each(["Merge", "Hold"])("goes on as it was, its open card answered %s", async (choice) => {
    const old = before();
    const base = scenario({});
    try {
      const ended = await runTicket({
        ...base,
        agent: (turn, world) => {
          if (turn.step === "build") {
            const app = { slug: "github-actions" };
            world.github.checks.set(H1, [
              { name: "Test", status: "completed", conclusion: "failure", id: 11, app },
            ]);
          }
          return base.agent(turn, world);
        },
        upgrade: { from: NodePath.join(old, "ticket.ts"), at: `merge/${H2}` },
        answer: () => choice,
      });
      expect(ended.world.answered).toEqual([
        {
          name: `merge/${H2}`,
          choice,
          request: expect.objectContaining({ choices: ["Merge", "Hold"] }),
        },
      ]);
      expect(ended.run.status).toBe(choice === "Merge" ? "completed" : "stopped");
      expect(heads(ended.world)).toEqual(choice === "Merge" ? [H2] : []);
      // Its rounds replayed: no agent started again, and no log read for a fix already made.
      expect(ended.world.agentStarts).toEqual(ended.world.turns.map((turn) => turn.step));
      expect(ended.world.github.calls.join()).not.toContain(`/repos/${REPO}/actions/`);
    } finally {
      NodeFS.rmSync(old, { recursive: true, force: true });
    }
  });
});
