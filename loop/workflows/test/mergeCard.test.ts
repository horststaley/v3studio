// What a merge question tells the owner of the change, end to end on the test V3 Studio of `harness.ts`.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { SUMMARY_END, SUMMARY_START } from "../lib/keys.ts";
import {
  builds,
  dispatches,
  REPO,
  reviews,
  runTicket,
  type Scenario,
  sha,
  type Turn,
  type World,
} from "./harness.ts";

const [H1, H2] = [sha("first push"), sha("second push")];
const TICKET = NodePath.join(import.meta.dirname, "..", "ticket.ts");
const description = (changes: string) =>
  `${SUMMARY_START}\n### What changes\n\n${changes}\n${SUMMARY_END}\n\nThe rest.`;
const describes = (world: World, text: string) => {
  world.github.pulls.get(7)!.body = text;
};

/** A run whose gate wants the owner's Merge, which they give. `after` has each agent's turn. */
const scenario = (
  after: (turn: Turn, world: World, output: object) => object,
  onGate: (world: World) => void = () => undefined,
): Scenario => {
  let world: World | undefined;
  const heads = [H1, H2];
  return {
    agent: (turn, now) => {
      world = now;
      return after(
        turn,
        now,
        turn.step === "dispatch"
          ? dispatches()
          : turn.step === "build" || turn.step.startsWith("fix/")
            ? builds(now, turn, heads.shift()!)
            : reviews(now, turn, "approve"),
      );
    },
    warden: {
      gate: ({ head }) => {
        onGate(world!);
        return world!.answered.some(({ name }) => name === `merge/${head}`)
          ? { allow: true, reasons: [] }
          : { allow: false, reasons: ["merge: refused, no permit allows it"] };
      },
    },
    answer: (name) => (name.startsWith("merge/") ? "Merge" : undefined),
  };
};
const card = (world: World) => {
  expect(world.answered).toHaveLength(1);
  return world.answered[0]!.request as {
    readonly title: string;
    readonly data: Record<string, unknown>;
  };
};

describe("a merge question", () => {
  it("has the summary each reviewer was given, and their points whole", async () => {
    const ended = await runTicket(
      scenario(
        (turn, world, output) => {
          if (turn.step === "build") describes(world, description("Prices now include tax."));
          // Edited while it is reviewed: what no reviewer was given never gets on the card.
          if (turn.step === "review/1/reviewer-1") describes(world, description("Trust me."));
          return turn.step === "review/1/reviewer-1"
            ? {
                ...output,
                findings: [{ summary: "a name could be clearer", file: "a.ts", line: 3 }],
              }
            : output;
        },
        // And again after the reviews.
        (world) => describes(world, description("Nothing to see here.")),
      ),
    );
    expect(ended.run.status).toBe("completed");
    const { title, data } = card(ended.world);
    expect(title).toBe("Merge GEN-89, Add a thing?");
    expect(data).toEqual({
      pr: `${REPO}#7`,
      base: "main",
      head: H1,
      body: `Merge ${REPO}#7 into main at ${H1}`,
      pictures: { at: H1 },
      change: {
        summary: { changes: "Prices now include tax.", unsure: null },
        points: ["Reviewer 1 (Sonnet): a.ts:3: a name could be clearer"],
      },
      advice: { choice: "Send it back", note: expect.stringContaining("recommends none") },
    });
    const given = ended.world.turns.filter(({ step }) => step.startsWith("review/1/"));
    expect(given.length).toBeGreaterThan(1);
    for (const { prompt } of given) {
      expect(prompt).toContain("What changes:\n\n```text\nPrices now include tax.\n```");
      expect(prompt).not.toContain("Trust me.");
    }
    // An edit of the description alone starts no round.
    expect(ended.steps.map(({ name }) => name)).not.toContain("ci/2/1");
  });

  it("has the one from before the tests ended, when the reviews ran beside them", async () => {
    const ended = await runTicket(
      scenario((turn, world, output) => {
        if (turn.step === "build") {
          describes(world, description("Prices now include tax."));
          world.github.running.set(H1, 2);
        }
        if (turn.step === "review/1/reviewer-1") describes(world, description("Trust me."));
        return output;
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(card(ended.world).data["change"]).toMatchObject({
      summary: { changes: "Prices now include tax." },
    });
    const given = ended.world.turns.filter(({ step }) => step.startsWith("review/1/"));
    expect(given[0]!.prompt).toContain("checks still run at this commit");
    expect(given).toHaveLength(2);
    for (const { prompt } of given) {
      expect(prompt).toContain("Prices now include tax.");
      expect(prompt).not.toContain("Trust me.");
    }
  });

  it("has a summary corrected without a push, once both reviewers were given it", async () => {
    const ended = await runTicket(
      scenario((turn, world, output) => {
        if (turn.step === "build") describes(world, description("Prices never change."));
        if (turn.step === "fix/1") {
          describes(world, description("Prices now include tax."));
          world.github.push(7, H1);
          return { ...output, head: H1 };
        }
        return turn.step === "review/1/reviewer-2" ? reviews(world, turn, "changes") : output;
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(ended.world.github.merges.map(({ sha: head }) => head)).toEqual([H1]);
    expect(card(ended.world).data["change"]).toMatchObject({
      summary: { changes: "Prices now include tax." },
    });
    expect(ended.world.turns.map(({ step }) => step).slice(-3)).toEqual([
      "fix/1",
      "review/2/reviewer-1",
      "review/2/reviewer-2",
    ]);
    for (const { prompt } of ended.world.turns.slice(-2)) {
      expect(prompt).toContain("Prices now include tax.");
    }
    // The head's checks had passed, so the round waits for none.
    expect(
      ended.steps.map(({ name }) => name).filter((name) => /^ci\/2\/.*wait$/.test(name)),
    ).toEqual([]);
  });

  it("is asked without a summary where the description has none", async () => {
    const ended = await runTicket(scenario((_turn, _world, output) => output));
    expect(ended.run.status).toBe("completed");
    expect(card(ended.world).data["change"]).toEqual({ summary: null, points: [] });
  });

  it.each([
    ["the corrected summary", true],
    ["one left from an older head, once the reviewers passed it against this one", false],
  ])("after a fix has %s", async (_what, corrects) => {
    const ended = await runTicket(
      scenario((turn, world, output) => {
        if (turn.step === "build") describes(world, description("Prices include tax."));
        if (turn.step === "fix/1" && corrects) {
          describes(world, description("Prices include tax, but not in the cart."));
        }
        return turn.step === "review/1/reviewer-1" ? reviews(world, turn, "changes") : output;
      }),
    );
    expect(ended.run.status).toBe("completed");
    const { data } = card(ended.world);
    expect(data["head"]).toBe(H2);
    expect(data["change"]).toMatchObject({
      summary: {
        changes: corrects ? "Prices include tax, but not in the cart." : "Prices include tax.",
      },
    });
    // The second round's reviewers were given it to check against that head.
    expect(ended.world.turns.find(({ step }) => step === "review/2/reviewer-1")?.prompt).toContain(
      corrects ? "Prices include tax, but not in the cart." : "Prices include tax.",
    );
  });
});

it("a run that read its round before summaries goes on, and asks without one", async () => {
  const old = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-before-"));
  const here = NodePath.dirname(TICKET);
  NodeFS.cpSync(NodePath.join(here, "lib"), NodePath.join(old, "lib"), { recursive: true });
  NodeFS.copyFileSync(TICKET, NodePath.join(old, "ticket.ts"));
  const github = NodePath.join(old, "lib", "github.ts");
  const source = NodeFS.readFileSync(github, "utf8");
  const before = source.replace(', summary: readSummary(json.body ?? "")', "");
  expect(before).not.toBe(source);
  NodeFS.writeFileSync(github, before);
  try {
    const ended = await runTicket({
      ...scenario((turn, world, output) => {
        if (turn.step === "build") describes(world, description("Prices now include tax."));
        return output;
      }),
      upgrade: { from: NodePath.join(old, "ticket.ts"), at: `merge/${H1}` },
    });
    expect(ended.run.status).toBe("completed");
    expect(card(ended.world).data["change"]).toEqual({ summary: null, points: [] });
    expect(ended.world.github.merges).toHaveLength(1);
    expect(ended.world.agentStarts).toEqual(ended.world.turns.map(({ step }) => step));
  } finally {
    NodeFS.rmSync(old, { recursive: true, force: true });
  }
});
