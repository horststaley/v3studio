// Every way a project's paid experiment ends without a result: a limit, a price or a program that
// says no, a failure in each part, and answers that are lost.
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { commands, paid, type Script, wholes } from "./paid-harness.ts";

const PARTS = ["train", "load", "score", "unload", "report"] as const;
/** The program fails in `part`, after those before it. */
const failsIn = (part: (typeof PARTS)[number]): Script => ({
  parts: PARTS.slice(0, PARTS.indexOf(part) + 1).map((name, at) => [name, 0, 0, (at + 1) * 1e5]),
  failed: "the machine went away",
  stops: 3,
});

describe("a paid experiment without a result", () => {
  it("ends by each limit before it is passed, and says what was charged", async () => {
    const read = await wholes({
      price: { price: 2_000_001 },
      plan: { faults: { plan: ["refuse: that is above this month's limit"] } },
      go: { faults: { go: ["", "", "refuse: the limit for one experiment is reached"] } },
      // More than the Yes, which no program should come to: it is stopped at once.
      over: {
        parts: [
          ["train", 1, 9, 1_000_000],
          ["train", 2, 9, 2_000_001],
          ["train", 3, 9, 3_000_000],
        ],
      },
    });
    for (const one of Object.values(read)) expect(one.run.status).toBe("stopped");
    expect(read.price.run.detail).toBe(
      "Not started: it could cost $2.000001, more than the $2.00 you said yes to. Nothing was charged.",
    );
    expect(read.plan.run.detail).toBe(
      "Not started: the project's program refused it: “that is above this month's limit”. Nothing was charged.",
    );
    for (const one of [read.price, read.plan]) {
      expect(one.starts).toBe(0);
      expect(commands(one)).not.toContain("go");
    }
    expect(read.go.run.detail).toBe(
      "Stopped: the project's program refused to go on: “the limit for one experiment is reached”. $0.80 was charged.",
    );
    expect(read.over.run.detail).toBe(
      "Stopped: it was charged more than the $2.00 you said yes to. $2.01 was charged, more than the $2.00 you said yes to.",
    );
    expect(commands(read.over).filter((command) => command === "go")).toHaveLength(2);
  });

  // In two, as each run takes some seconds.
  it.each([
    ["training or loading", PARTS.slice(0, 2)],
    ["scoring, unloading or the report", PARTS.slice(2)],
  ])("is stopped, unloaded and not tried again when it fails in %s", async (_, parts) => {
    const read = await wholes(Object.fromEntries(parts.map((part) => [part, failsIn(part)])));
    for (const part of parts) {
      const at = PARTS.indexOf(part);
      const one = read[part]!;
      expect(one.run.status).toBe("stopped");
      expect(one.run.detail).toBe(`It failed: “the machine went away”. $0.${at + 1}0 was charged.`);
      expect(one.starts).toBe(1);
      expect(commands(one).filter((command) => command === "go")).toHaveLength(at + 2);
      expect(commands(one).filter((command) => command === "stop")).toHaveLength(4);
      expect(one.notices).toEqual([]);
    }
  });
});

describe("a paid experiment whose program answers wrongly", () => {
  it("is asked again after an answer that is lost, late or no answer, and starts nothing twice", async () => {
    const wrong = ["lost", "garbage", "misfit", "bare", "broken: the network is down"];
    const p = paid(
      { faults: { bill: wrong, plan: wrong, go: ["lost", ...wrong, "hang"], stop: wrong } },
      { times: { answer: 700, same: 5000, silent: 10_000 } },
    );
    await p.run(
      p.first((workflows) =>
        Effect.gen(function* () {
          const id = yield* p.begin(workflows);
          expect((yield* p.ended(workflows, id)).status).toBe("completed");
          yield* p.left(workflows, id);
          expect(p.starts()).toBe(1);
        }),
      ),
    );
  });
});
