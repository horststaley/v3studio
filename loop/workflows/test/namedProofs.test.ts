// Proofs in an Aristotle project the settings name for a code folder, and the runs a ticket asks
// for, end to end against the fake Aristotle CLI: no real run, key or credit.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { branchOf } from "../lib/decide.ts";
import {
  BASE,
  builds,
  dispatches,
  type FakeAristotle,
  type FakeProject,
  type FakeTask,
  issue,
  REPO,
  reviews,
  runTicket,
  type Scenario,
  sha,
  type Turn,
  type World,
} from "./harness.ts";

const H1 = sha("first push");
const H2 = sha("second push");
const H3 = sha("third push");
const OTHER = sha("the other ticket's push");

const RING = "int ring_push(struct ring *r, int v) { r->data[r->head++] = v; return 0; }\n";
const RING_BEFORE = "int ring_push(struct ring *r, int v) { return -1; }\n";
const HEADER = "struct ring { int head; int data[8]; };\n";
const PARSE = "int parse(const char *s) { return s[0]; }\n";
const PARSE_BEFORE = "int parse(const char *s) { return 0; }\n";

const RING_PROJECT = "aaaaaaaa-0000-4000-8000-000000000001";
const OTHER_PROJECT = "bbbbbbbb-0000-4000-8000-000000000002";
const FOLDERS = [{ folder: "src", id: RING_PROJECT, name: "Ring proofs" }];

/** The project the settings name, as an earlier ticket left it. */
const ringProject = (over: Partial<FakeProject> = {}): FakeProject => ({
  id: RING_PROJECT,
  name: "Ring proofs",
  conversation: true,
  files: { "src/ring.c": RING_BEFORE, "src/ring.h": HEADER },
  properties: [{ declaration_id: "d-old", name: "ring_pop_in_bounds", outcome: "proved" }],
  ...over,
});

const OFFER = {
  worth: true,
  why: "ring_push indexes an array with a counter.",
  files: ["src/ring.c"],
  context: ["src/ring.h"],
  properties: ["ring_push never writes past the end of data."],
};

const proved = (name = "ring_push_in_bounds"): FakeTask => ({
  result: {
    status: "COMPLETE",
    summary: "Proved ring_push stays in bounds.",
    properties: [{ name, outcome: "proved" }],
  },
});
const refuted: FakeTask = {
  result: {
    status: "COMPLETE",
    summary: `ring_push writes data[8]. See https://aristotle.harmonic.fun/projects/${RING_PROJECT}.`,
    properties: [
      {
        name: "ring_push_in_bounds",
        outcome: "refuted",
        evidence_message: "head = 8 writes data[8]",
        states: "For every head, ring_push writes only inside data.",
        at: "src/ring.c",
      },
    ],
  },
};

type Agent = (turn: Turn, world: World) => unknown;

const scenario = ({
  script = [proved()],
  agent,
  prove,
  aristotle,
  github,
  answer,
  ...rest
}: Partial<Scenario> & {
  readonly script?: ReadonlyArray<FakeTask>;
  readonly agent?: Agent;
  readonly prove?: Record<string, unknown>;
}): Scenario => {
  const heads = [H1, H2];
  let pushed = 0;
  /** The heads the gate was asked about: it wants the owner's Merge for each. */
  const gated = new Set<string>();
  return {
    agent: (turn, world) => {
      const own = agent?.(turn, world);
      if (own !== undefined) return own;
      if (turn.step === "dispatch") return dispatches();
      if (turn.step === "build" || turn.step.startsWith("fix/"))
        return builds(world, turn, heads[pushed++]!);
      if (/^proof\/\d+\/offer$/.test(turn.step)) return OFFER;
      return reviews(world, turn, "approve");
    },
    answer: (name, world, ticket) =>
      answer?.(name, world, ticket) ??
      (/^proof\/\d+\/ask/.test(name)
        ? "Prove it"
        : /^spec\/ask/.test(name)
          ? "Check it"
          : name.startsWith("merge/")
            ? "Merge"
            : undefined),
    project: { prove: { wait: "1 hour", watch: "1 second", folders: FOLDERS, ...prove } },
    warden: {
      gate: ({ head }) => {
        const asked = gated.has(head);
        gated.add(head);
        return asked
          ? { allow: true, reasons: ["the owner answered merge"] }
          : { allow: false, reasons: ["the owner answered no merge question for this head"] };
      },
    },
    github: (state) => {
      state.changed = ["src/ring.c", "README.md"];
      state.files.set("src/ring.c", RING);
      state.files.set("src/ring.h", HEADER);
      github?.(state);
    },
    aristotle: { projects: [ringProject()], ...aristotle, script },
    ...rest,
  };
};

const steps = (ended: { steps: ReadonlyArray<{ name: string }> }) =>
  ended.steps.map((step) => step.name);
const sends = (world: World) =>
  (world.aristotle()?.calls ?? []).filter(
    (call) => (call[0] === "submit" || call[0] === "continue") && !call.includes("--dry-run"),
  );
const comments = (world: World, pr = 7) =>
  (world.github.comments.get(pr) ?? []).map((comment) => comment.body);
const card = (world: World, name: string, ticket?: string) =>
  world.answered.find((each) => each.name === name && each.ticket === ticket)!.request as {
    title: string;
    data: { body: string };
    links?: ReadonlyArray<{ url: string }>;
  };
const project = (world: World, id = RING_PROJECT) =>
  world.aristotle()!.projects.find((each) => each.id === id)!;
const prompt = (ended: { world: World }, step: string) =>
  ended.world.turns.find((turn) => turn.step === step)!.prompt;
/** Whatever the pull request, the ticket and the agents get names nothing of Aristotle's. */
const namesNothing = (world: World) => {
  const all = [
    ...comments(world),
    ...world.ticketComments,
    ...world.turns.map((turn) => turn.prompt),
  ].join("\n");
  expect(all).not.toContain(RING_PROJECT);
  expect(all).not.toMatch(/https?:\/\/aristotle/);
  expect(all).not.toContain("Ring proofs");
};

describe("a proof of files in a folder whose Aristotle project the settings name", () => {
  it("continues that project for a ticket new to it, sending again the file that differs there", async () => {
    const ended = await runTicket(
      scenario({
        aristotle: {
          script: [],
          projects: [
            ringProject({
              files: {
                "src/ring.c": RING_BEFORE,
                "src/ring.h": HEADER,
                "src/parse.c": PARSE_BEFORE,
                "src/Proofs.lean": "theorem t : True := trivial\n",
                "src/gone.c": "int gone;\n",
                "docs/ring.md": "Old words.\n",
              },
            }),
          ],
        },
        github: (state) => {
          state.files.set("src/parse.c", PARSE);
          state.files.set("docs/ring.md", "New words.\n");
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(sends(ended.world).map(([command, id]) => [command, id])).toEqual([
      ["continue", RING_PROJECT],
    ]);
    const [task] = project(ended.world).tasks;
    expect(task!.files["src/ring.c"]).toBe(RING);
    expect(task!.files["src/parse.c"]).toBe(PARSE);
    expect(task!.prompt).toContain(
      "The project held other versions of these files, which are sent again as they are at that commit: src/parse.c.",
    );
    expect(task!.prompt).toContain("leave them out of what you check: src/gone.c.");
    const { data, links } = card(ended.world, "proof/1/ask");
    expect(data.body).toContain("It continues the Aristotle project “Ring proofs”");
    expect(data.body).toContain("Also sent, as the project holds other versions of them:");
    expect(data.body).toContain("src/parse.c");
    expect(data.body).toContain("src/gone.c");
    expect(data.body).toContain("docs/ring.md");
    expect(links).toEqual([
      { label: "The project on Aristotle", url: `https://aristotle.test/${RING_PROJECT}` },
    ]);
    // The older ticket's property is no result of this proof.
    const [comment] = comments(ended.world);
    expect(comment).toContain("ring_push_in_bounds");
    expect(comment).toMatch(/earlier[\s\S]*ring_pop_in_bounds/i);
    expect(card(ended.world, `merge/${H1}`).title).toContain("1 proved");
    namesNothing(ended.world);
  });

  it.each([
    ["Aristotle doesn't give the project's files", { archives: "refused" as const }, false],
    ["GitHub cuts its list of the files short", {}, true],
    [
      "it holds other code whose name keeps it from being sent",
      { projects: [ringProject({ files: { "src/id_rsa.c": PARSE_BEFORE } })] },
      false,
    ],
    [
      "that name has a character a page would read as its own",
      { projects: [ringProject({ files: { "src/id_rsa`x.c": PARSE_BEFORE } })] },
      false,
    ],
  ])("runs but never counts for the head when %s", async (reason, aristotle, cut) => {
    const ended = await runTicket(
      scenario({
        script: [refuted],
        aristotle: { projects: [ringProject()], ...aristotle, script: [] },
        github: (state) => {
          state.cutTree = cut;
          state.files.set("src/id_rsa.c", PARSE);
          state.files.set("src/id_rsa`x.c", PARSE);
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    const { body } = card(ended.world, "proof/1/ask").data;
    expect(body).toContain(
      "The project's other files may not all be as they are at this version: ",
    );
    // What Aristotle's CLI said can name an account, so only the owner reads it.
    const unread = reason.startsWith("Aristotle doesn't give");
    expect(body?.includes("too large for Acme Orchard")).toBe(unread);
    expect(comments(ended.world)[0]).not.toContain("Acme Orchard");
    expect(comments(ended.world)[0]).not.toContain("id_rsa`x");
    expect(comments(ended.world)[0]).toContain(`This is no proof of ${H1}.`);
    // Its refutation may be of other files, so it sends nothing back.
    expect(steps(ended)).not.toContain("fix/1");
    expect(card(ended.world, `merge/${H1}`).title).toContain(
      "No proof of this version, as its Aristotle project may hold other versions of some files.",
    );
  });

  it.each([
    ["outside every named folder", [{ ...FOLDERS[0]!, folder: "docs" }]],
    [
      "in the folders of two projects",
      [...FOLDERS, { folder: "lib", id: OTHER_PROJECT, name: "Other proofs" }],
    ],
  ])("goes as before for files %s", async (_, folders) => {
    const ended = await runTicket(
      scenario({
        prove: { folders },
        agent: (turn) =>
          turn.step === "proof/1/offer"
            ? { ...OFFER, files: ["src/ring.c", "lib/parse.c"] }
            : undefined,
        github: (state) => {
          state.files.set("lib/parse.c", PARSE);
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(sends(ended.world).map(([command]) => command)).toEqual(["submit"]);
    expect(steps(ended).filter((name) => /turn|look/.test(name))).toEqual([]);
  });

  it("keeps what the run's own project refuted at a passed head while a proof goes to a named one", async () => {
    const elsewhere = {
      result: {
        status: "COMPLETE",
        summary: "parse reads past the end.",
        properties: [{ name: "parse_in_bounds", outcome: "refuted" }],
      },
    } satisfies FakeTask;
    const ended = await runTicket(
      scenario({
        project: {
          rounds: 5,
          prove: {
            wait: "1 hour",
            watch: "1 second",
            folders: [{ ...FOLDERS[0]!, folder: "lib" }],
          },
        },
        script: [refuted, elsewhere, proved("ring_pop_in_bounds")],
        agent: (turn) =>
          turn.step === "proof/2/offer"
            ? { ...OFFER, files: ["lib/parse.c"], context: [] }
            : turn.step.startsWith("fix/")
              ? {
                  pr: 7,
                  head: H3,
                  answers: [{ finding: 1, answer: "rejected", reason: "It holds here." }],
                }
              : undefined,
        github: (state) => {
          state.changed = ["src/ring.c", "lib/parse.c"];
          state.files.set("lib/parse.c", PARSE);
        },
        answer: (name, world) => {
          if (name === "proof/1/ask") world.github.push(7, H2);
          if (name === "proof/2/ask") world.github.push(7, H3);
          return undefined;
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(sends(ended.world).map(([command]) => command)).toEqual([
      "submit",
      "continue",
      "continue",
    ]);
    expect(prompt(ended, "fix/3")).toContain("The property ring_push_in_bounds doesn't hold");
    expect(prompt(ended, "fix/3")).toContain("at an earlier head the pull request moved past");
    expect(prompt(ended, "fix/3")).not.toContain("parse_in_bounds");
  });

  it("keeps what it refuted at a passed head over a proof there that can't count", async () => {
    const ended = await runTicket(
      scenario({
        project: {
          rounds: 5,
          prove: { wait: "1 hour", watch: "1 second", folders: FOLDERS },
        },
        script: [refuted, proved("ring_len_in_bounds"), proved("ring_peek_in_bounds")],
        agent: (turn, world) => {
          if (turn.step === "proof/3/offer") world.github.cutTree = false;
          return turn.step.startsWith("fix/")
            ? {
                pr: 7,
                head: H3,
                answers: [{ finding: 1, answer: "rejected", reason: "It holds here." }],
              }
            : undefined;
        },
        answer: (name, world) => {
          if (name === "proof/1/ask") {
            world.github.push(7, H2);
            world.github.cutTree = true;
          }
          if (name === "proof/2/ask") world.github.push(7, H3);
          return undefined;
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(comments(ended.world)[1]).toContain(`This is no proof of ${H2}.`);
    const fixes = ended.world.turns.filter(({ step }) => step.startsWith("fix/"));
    expect(fixes).toHaveLength(1);
    expect(fixes[0]!.prompt).toContain("The property ring_push_in_bounds doesn't hold");
  });

  it("says what its first proof there asked and got no answer to", async () => {
    const ended = await runTicket(
      scenario({
        script: [
          {
            ...proved(),
            questions: [{ id: "q-1", content: "May head start at 8?" }],
            endsAsking: 0,
          },
        ],
      }),
    );
    expect(ended.run.status).toBe("completed");
    // The look read that nothing was asked there before, so the question is this proof's.
    const look = ended.steps.find(({ name }) => name === "proof/1/look")!;
    expect(look.result).toMatchObject({ state: "ready", before: { questions: [] } });
    const result = ended.steps.find(({ name }) => name === "proof/1/result")!;
    expect(result.outcome).toContain("1 question unanswered");
    expect(result.points).toContain("Not answered: May head start at 8?");
  });

  it("says why it can't be used when the login can't change it, and goes on to the merge", async () => {
    const ended = await runTicket(
      scenario({ aristotle: { script: [], projects: [ringProject({ readOnly: true })] } }),
    );
    expect(ended.run.status).toBe("completed");
    expect(sends(ended.world)).toEqual([]);
    expect(card(ended.world, `merge/${H1}`).title).toContain("No proof: couldn't look at");
  });
});

describe("a send into a named project whose reply was lost", () => {
  const lost = (loseContinue: true | "theirs") =>
    runTicket(
      scenario({
        aristotle: {
          script: [proved()],
          // It holds the head's files already, so they tell nothing of whose task is new there.
          projects: [
            ringProject({
              conversation: false,
              files: { "src/ring.c": RING, "src/ring.h": HEADER },
            }),
          ],
          loseContinue,
        },
        answer: (name) => (name === "proof/1/lost" ? "Go on without it" : undefined),
      }),
    );

  it.each([
    ["though it arrived", true],
    ["and never counts a run its owner started there meanwhile", "theirs"],
  ] as const)("asks the owner at once, %s", async (_, whose) => {
    const ended = await lost(whose);
    expect(ended.run.status).toBe("completed");
    expect(sends(ended.world)).toHaveLength(1);
    expect(steps(ended).filter((name) => name.includes("/look/"))).toEqual([]);
    expect(card(ended.world, "proof/1/lost").title).toContain("Send it again?");
    expect(card(ended.world, `merge/${H1}`).title).toContain("No proof: ");
    expect(comments(ended.world)).toEqual([]);
  });
});

describe("taking turns in one Aristotle project", () => {
  const second = {
    ...issue,
    key: "GEN-90",
    displayKey: "GEN-90",
    title: "Add another thing",
    url: "https://linear.app/team/issue/GEN-90",
  } as typeof issue;

  /** The second ticket's own pull request and head. */
  const ofSecond: Agent = (turn, world) => {
    if (turn.ticket !== "GEN-90") return undefined;
    if (turn.step === "build") {
      world.github.pulls.set(8, {
        number: 8,
        state: "open",
        merged: false,
        head: OTHER,
        headRef: branchOf(second),
        headRepo: REPO,
        base: "main",
      });
      return { pr: 8, head: OTHER };
    }
    return turn.step.startsWith("review/")
      ? { verdict: "approve", head: OTHER, findings: [] }
      : undefined;
  };

  /** Holds from the first run's second watch after both tickets' proofs were offered. */
  const whileBothCame = () => {
    let since: number | undefined;
    return {
      when: (fake: FakeAristotle, world: World) => {
        const watches = fake.projects[0]?.tasks[0]?.watches ?? 0;
        const offered = world.turns.filter(({ step }) => step === "proof/1/offer").length;
        if (watches >= 1 && offered === 2) since ??= watches;
        return since !== undefined && watches >= since + 2;
      },
    };
  };

  it.each([
    ["", 2, undefined],
    [", also over a restart while the second waits for its turn", 8, whileBothCame],
  ])(
    "runs two tickets' proofs in turn, the second saying whom it takes turns with%s",
    async (_, watched, restart) => {
      const ended = await runTicket(
        scenario({
          beside: second,
          ...(restart === undefined ? {} : { restart: restart() }),
          script: [
            { ...proved("first_in_bounds"), hold: true, endOnWatch: watched },
            { ...proved("second_in_bounds"), hold: true, endOnWatch: 2 },
          ],
          agent: ofSecond,
        }),
      );
      expect(ended.run.status).toBe("completed");
      expect(ended.world.second?.run.status).toBe("completed");
      const { tasks } = project(ended.world);
      expect(tasks).toHaveLength(2);
      // No send came before the run before it had ended.
      const calls = ended.world.aristotle()!.calls;
      const [one, two] = calls.flatMap(([command], at) =>
        command === "continue" && !calls[at]!.includes("--dry-run") ? [at] : [],
      );
      const watches = calls.flatMap((call, at) => (call.includes("--non-interactive") ? [at] : []));
      expect(watches.filter((at) => at > one! && at < two!).length).toBeGreaterThanOrEqual(watched);
      expect(watches.filter((at) => at > two!)).toHaveLength(2);
      expect(watches.filter((at) => at < one!)).toEqual([]);
      // Whichever came second names the other.
      const waits = [ended, ended.world.second!].flatMap(({ steps: all }, at) =>
        all.flatMap((step) =>
          step.name === "proof/1/turn" && step.result !== null ? [[at, step.result]] : [],
        ),
      );
      expect(waits).toHaveLength(1);
      for (const [at, ticket] of waits) expect(ticket).toBe(at === 0 ? "GEN-90" : "GEN-89");
      // Each result counts only its own.
      expect(comments(ended.world, 7)).toHaveLength(1);
      expect(comments(ended.world, 8)).toHaveLength(1);
    },
  );

  it("keeps a proof's turn while Aristotle has it paused", async () => {
    const ended = await runTicket(
      scenario({
        beside: second,
        script: [
          {
            ...proved("first_in_bounds"),
            pauses: [
              {
                looks: 8,
                summary: "Aristotle paused at a credit check-in after using 500 credits.",
                properties: [],
              },
            ],
          },
          proved("second_in_bounds"),
        ],
        agent: ofSecond,
        answer: (name) => (/\/paused\/\d+$/.test(name) ? "Go on waiting" : undefined),
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(ended.world.second?.run.status).toBe("completed");
    expect(ended.world.answered.filter(({ name }) => /\/paused\//.test(name))).toHaveLength(1);
    // The second send came only after the looks that found the first paused, and its end.
    const calls = ended.world.aristotle()!.calls;
    const [one, two] = calls.flatMap(([command], at) =>
      command === "continue" && !calls[at]!.includes("--dry-run") ? [at] : [],
    );
    const looks = calls.slice(one! + 1, two).filter(([command]) => command === "show");
    expect(looks.length).toBeGreaterThan(8);
    expect(comments(ended.world, 7)).toHaveLength(1);
    expect(comments(ended.world, 8)).toHaveLength(1);
  });

  describe("when the one whose turn it is pauses, and the other takes it", () => {
    const overtaking = async (over: Parameters<typeof scenario>[0]) => {
      const ended = await runTicket(scenario({ beside: second, agent: ofSecond, ...over }));
      const { world } = ended;
      // Whichever came first was paused.
      const first = world.paused!.run.runId === ended.run.runId;
      const [paused, other] = first ? [ended, world.second!] : [world.second!, ended];
      expect([paused.run.status, other.run.status]).toEqual(["completed", "completed"]);
      const merge = (ticket: string | undefined) =>
        card(world, `merge/${ticket === undefined ? H1 : OTHER}`, ticket).title;
      return {
        world,
        pausedAt: world.paused!.run.detail,
        paused: {
          comments: comments(world, first ? 7 : 8),
          merge: merge(first ? undefined : "GEN-90"),
          steps: paused.steps,
        },
        other: {
          comments: comments(world, first ? 8 : 7),
          merge: merge(first ? "GEN-90" : undefined),
        },
      };
    };
    const quick = (name: string) => ({ ...proved(name), endsUnwatched: true });

    it("never takes for its own what the other's run left there", async () => {
      const { world, pausedAt, paused, other } = await overtaking({
        script: [{ ...quick("first_in_bounds"), signedOutAt: 1 }, proved("second_in_bounds")],
      });
      expect(pausedAt).toContain("proof/1/watch/1");
      expect(project(world).tasks).toHaveLength(2);
      // It says so, and gives its pull request no result.
      expect(paused.comments).toEqual([]);
      expect(paused.merge).toContain("another ticket's run");
      expect(
        paused.steps.findLast(({ name }) => name.startsWith("proof/1/watch/"))?.outcome,
      ).toContain("Another ticket's run went into its Aristotle project");
      expect(other.comments).toHaveLength(1);
      expect(other.merge).toContain("1 proved");
    });

    it("says so too where it paused before it knew its files were there", async () => {
      let failed = false;
      let seen: World | undefined;
      const { pausedAt, paused, other } = await overtaking({
        prove: { wait: "5 seconds" },
        agent: (turn, world) => ofSecond(turn, (seen = world)),
        script: [quick("first_in_bounds"), proved("second_in_bounds")],
        aristotle: {
          script: [],
          projects: [ringProject()],
          // The other's check of its files reads them; from then on Aristotle gives none.
          downloads: ["sent", "limited"],
        },
        github: (state) => {
          // Once, as the first run reads its files again after its send.
          state.failsFile = (ref) => {
            const [sent] = seen?.aristotle()?.projects[0]?.tasks ?? [];
            if (failed || sent?.prompt.includes(ref) !== true) return false;
            return (failed = true);
          };
        },
      });
      expect(pausedAt).toContain("proof/1/confirm");
      expect(paused.comments).toEqual([]);
      expect(paused.merge).toContain("another ticket's run");
      expect(other.merge).toContain("1 proved");
    });

    it("keeps its result where the other's send was refused", async () => {
      const { world, pausedAt, paused, other } = await overtaking({
        script: [{ ...quick("first_in_bounds"), signedOutAt: 1 }],
        aristotle: {
          script: [],
          projects: [ringProject()],
          refusesSends: "You are out of credits.",
          refusesAfter: 1,
        },
      });
      expect(pausedAt).toContain("proof/1/watch/1");
      expect(project(world).tasks).toHaveLength(1);
      expect(paused.comments).toHaveLength(1);
      expect(paused.merge).toContain("1 proved");
      expect(other.comments).toEqual([]);
      expect(other.merge).toContain("No proof");
    });
  });

  it("waits for a run someone else has going there, then looks at the files as that left them", async () => {
    const ended = await runTicket(
      scenario({
        aristotle: {
          script: [],
          projects: [
            ringProject({ otherRun: { looks: 2, files: { "src/parse.c": "int old;\n" } } }),
          ],
        },
        github: (state) => {
          state.files.set("src/parse.c", PARSE);
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(steps(ended)).toContain("proof/1/look/again/3");
    expect(card(ended.world, "proof/1/ask").data.body).toContain("src/parse.c");
    expect(sends(ended.world)).toHaveLength(1);
  });

  it("asks the owner about a run paused there once the wait is over, and can go on without", async () => {
    const ended = await runTicket(
      scenario({
        prove: { wait: "1 second" },
        aristotle: {
          script: [],
          projects: [ringProject({ otherRun: { looks: 1000, status: "PAUSED" } })],
        },
        answer: (name) => (name.endsWith("/late") ? "Go on without it" : undefined),
      }),
    );
    expect(ended.run.status).toBe("completed");
    const late = ended.world.answered.find(({ name }) => name.endsWith("/late"))!;
    expect(card(ended.world, late.name).title).toContain("still waits for you");
    expect(sends(ended.world)).toEqual([]);
    expect(card(ended.world, `merge/${H1}`).title).toContain("another run was still going");
  });

  it("sends nothing to a project that changed after the owner's yes, looks again and asks no second time", async () => {
    const ended = await runTicket(
      scenario({ aristotle: { script: [], projects: [ringProject({ changesAtLook: 2 })] } }),
    );
    expect(ended.run.status).toBe("completed");
    expect(steps(ended)).toContain("proof/1/start/2");
    expect(ended.world.answered.map(({ name }) => name)).toEqual(["proof/1/ask", `merge/${H1}`]);
    expect(sends(ended.world)).toHaveLength(1);
  });

  it("asks again when why its result won't count changed since the owner's yes", async () => {
    const ended = await runTicket(
      scenario({
        aristotle: {
          script: [],
          projects: [ringProject({ files: { "src/id_rsa.c": PARSE_BEFORE }, changesAtLook: 2 })],
        },
        github: (state) => {
          state.files.set("src/id_rsa.c", PARSE);
        },
        answer: (name, world) => {
          if (name === "proof/1/ask") world.github.cutTree = true;
          return undefined;
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(card(ended.world, "proof/1/ask").data.body).toContain("src/id_rsa.c");
    expect(card(ended.world, "proof/1/ask/2").data.body).toContain("more files than GitHub lists");
    expect(sends(ended.world)).toHaveLength(1);
  });

  it("a restart while the proof runs sends nothing twice", async () => {
    const ended = await runTicket(
      scenario({
        script: [{ ...proved(), hold: true, endOnWatch: 3 }],
        restart: { when: (fake) => (fake.projects[0]?.tasks[0]?.watches ?? 0) >= 1 },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(sends(ended.world)).toHaveLength(1);
    expect(project(ended.world).tasks).toHaveLength(1);
    expect(comments(ended.world)).toHaveLength(1);
  });

  it("a restart while it waits for someone else's run there sends once, after the wait", async () => {
    const ended = await runTicket(
      scenario({
        aristotle: { script: [], projects: [ringProject({ otherRun: { looks: 3 } })] },
        restart: {
          when: (fake) => fake.calls.filter((call) => call[0] === "show").length >= 2,
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(sends(ended.world)).toHaveLength(1);
  });
});

describe("a run the ticket asks for before the build", () => {
  const SPEC = {
    files: ["src/ring.c"],
    context: ["src/ring.h"],
    properties: ["ring_push never writes past the end of data."],
  };
  const asksSpec: Agent = (turn) =>
    turn.step === "dispatch" ? { ...dispatches(), spec: SPEC } : undefined;
  const nothingWorth: Agent = (turn) =>
    asksSpec(turn, undefined as never) ??
    (turn.step.endsWith("/offer")
      ? { worth: false, why: "Nothing new.", files: [], context: [], properties: [] }
      : undefined);

  it.each([
    ["in the project the settings name", FOLDERS, "continue"],
    ["in a project of its own", [], "submit"],
  ])(
    "checks the base first, %s, and gives the builder all it found",
    async (_, folders, command) => {
      const ended = await runTicket(
        scenario({ script: [refuted], agent: nothingWorth, prove: { folders } }),
      );
      expect(ended.run.status).toBe("completed");
      const names = steps(ended);
      expect(names.indexOf("spec/result")).toBeGreaterThan(-1);
      expect(names.indexOf("spec/result")).toBeLessThan(names.indexOf("build"));
      expect(sends(ended.world).map(([sent]) => sent)).toEqual([command]);
      const asked = card(ended.world, "spec/ask");
      expect(asked.title).toBe(
        "Use Aristotle credits to check src/ring.c for GEN-89 before the build?",
      );
      expect(asked.data.body).toContain(SPEC.properties[0]);
      expect(asked.data.body).toContain("GEN-89 asks for this.");
      const sent = ended.world.aristotle()!.projects.at(-1)!.tasks[0]!;
      expect(sent.prompt).toContain(`as they are at commit ${BASE}`);
      const build = prompt(ended, "build");
      expect(build).toContain("1. ring_push_in_bounds: refuted, at src/ring.c:12");
      expect(build).toContain("States: For every head, ring_push writes only inside data.");
      expect(build).toContain("Why: head = 8 writes data[8]");
      expect(build).toContain("fix the bug in this pull request");
      // An earlier ticket's property isn't among them, only counted.
      expect(build).not.toContain("ring_pop_in_bounds");
      expect(build.includes("also holds 1 property that reads as it did before this run")).toBe(
        command === "continue",
      );
      expect(prompt(ended, "review/1/reviewer-1")).toContain("ring_push_in_bounds: refuted");
      // There was no pull request yet to say it on.
      expect(comments(ended.world)).toEqual([]);
      namesNothing(ended.world);
    },
  );

  it("tells the builder of a property the project held already and that reads as before", async () => {
    const again = { name: "ring_pop_in_bounds", outcome: "refuted" };
    const LEFT = { status: 2, evidence: 1, evidence_message: "" };
    const ended = await runTicket(
      scenario({
        script: [{ result: { status: "COMPLETE", summary: "", properties: [again] } }],
        aristotle: {
          script: [],
          // As a run that refuted it left it, so this one's check changes nothing of it.
          projects: [ringProject({ properties: [{ declaration_id: "d-old", ...again, ...LEFT }] })],
        },
        agent: nothingWorth,
      }),
    );
    expect(ended.run.status).toBe("completed");
    const build = prompt(ended, "build");
    expect(build).toContain("It stated no properties that are new or read otherwise than before.");
    expect(build).toContain(
      "also holds 1 property that reads as it did before this run, so it may not have been checked again. Refuted: ring_pop_in_bounds.",
    );
  });

  it("tells the builder of a file that can't go without what its name gives away", async () => {
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const ended = await runTicket(
      scenario({
        agent: (turn) =>
          turn.step === "dispatch"
            ? { ...dispatches(), spec: { ...SPEC, files: [`src/${secret}.c`, "docs/spec.md"] } }
            : nothingWorth(turn, undefined as never),
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(sends(ended.world)).toEqual([]);
    expect(prompt(ended, "build")).toContain("some files couldn't go to Aristotle: ");
    // All the ticket asked for, as before documents were left out.
    expect(prompt(ended, "build")).toMatch(/properties of [^\n]*docs\/spec\.md ?` as they are/);
    expect(prompt(ended, "build")).toContain("[removed]");
    expect(prompt(ended, "build")).not.toContain(secret);
  });

  it("builds without one Aristotle refused, and only the owner reads its words", async () => {
    const why = "Acme Orchard needs credits";
    const ended = await runTicket(
      scenario({
        agent: nothingWorth,
        aristotle: { projects: [ringProject()], script: [], refusesSends: why },
      }),
    );
    expect(ended.run.status).toBe("completed");
    // The builder may repeat its reason in public, and Aristotle's can name an account.
    expect(prompt(ended, "build")).toContain(
      "There are no results from it: ` Aristotle didn't start it `.",
    );
    expect(ended.world.turns.map((turn) => turn.prompt).join("\n")).not.toContain("Acme Orchard");
    expect(JSON.stringify(ended.steps.find(({ name }) => name === "spec/start")?.result)).toContain(
      why,
    );
    // Nor does the dispatcher's look, which says where they are.
    expect(ended.proofs).toEqual([
      {
        spec: expect.objectContaining({
          state: "never",
          why: "it was refused before it started, and its step says why",
        }),
      },
    ]);
  });

  it("builds without it when the owner skips, and tells the builder why", async () => {
    const ended = await runTicket(
      scenario({
        agent: nothingWorth,
        answer: (name) => (name === "spec/ask" ? "Skip" : undefined),
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(sends(ended.world)).toEqual([]);
    expect(prompt(ended, "build")).toContain(
      "There are no results from it: ` the owner said no to it `.",
    );
  });

  it("comes before the proof of the finished change, which goes on in the same project", async () => {
    const ended = await runTicket(
      scenario({ script: [refuted, proved()], agent: asksSpec, prove: { folders: [] } }),
    );
    expect(ended.run.status).toBe("completed");
    expect(sends(ended.world).map(([command]) => command)).toEqual(["submit", "continue"]);
    expect(card(ended.world, `merge/${H1}`).title).toContain("1 proved");
  });

  it("is asked of the planner only in a project that proves", async () => {
    const proves = await runTicket(scenario({ agent: nothingWorth, script: [refuted] }));
    expect(prompt(proves, "dispatch")).toContain("submit `spec`");
    expect(prompt(proves, "dispatch")).toContain("Only code, its headers and build files can go");
    const plain = await runTicket(scenario({ project: {}, agent: asksSpec }));
    expect(plain.run.status).toBe("completed");
    expect(prompt(plain, "dispatch")).not.toContain("Aristotle");
    expect(steps(plain).some((name) => name.startsWith("spec/"))).toBe(false);
  });
});

describe("a proof the ticket asks for", () => {
  it.each([
    ["with a proof on each pull request", {}],
    ["with Aristotle's review each night", { each: "night" }],
  ])("is offered of the files it names, though the change is only docs, %s", async (_, prove) => {
    const ended = await runTicket(
      scenario({
        prove,
        github: (state) => {
          state.changed = ["docs/ring.md"];
        },
        agent: (turn) =>
          turn.step === "dispatch"
            ? {
                ...dispatches(),
                proof: {
                  files: ["src/ring.c"],
                  context: ["src/ring.h"],
                  properties: ["ring_push never writes past the end of data."],
                },
              }
            : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    // The builder isn't asked for an offer: the ticket said what to prove.
    expect(steps(ended)).not.toContain("proof/1/offer");
    const asked = card(ended.world, "proof/1/ask");
    expect(asked.title).toBe("Use Aristotle credits to prove src/ring.c for GEN-89?");
    expect(asked.data.body).toContain("ring_push never writes past the end of data.");
    expect(asked.data.body).toContain("GEN-89 asks for this.");
    expect(sends(ended.world)).toHaveLength(1);
    expect(comments(ended.world)[0]).toContain(`Aristotle checked src/ring.c at ${H1}.`);
    expect(prompt(ended, "build")).toContain("the run asks the owner whether Aristotle proves");
    expect(prompt(ended, "build")).not.toContain("no proof is asked for");
  });

  const asking =
    (files: ReadonlyArray<string>, context: ReadonlyArray<string> = []): Agent =>
    (turn) =>
      turn.step === "dispatch"
        ? { ...dispatches(), proof: { files, context, properties: ["It follows docs/spec.md."] } }
        : undefined;
  const NAMED = { files: ["src/ring.c", "docs/spec.md"], context: ["src/ring.h", "README.md"] };

  it("starts without a document it names, and the card, the page and the prompt name it", async () => {
    const ended = await runTicket(
      scenario({
        script: [proved(), proved()],
        agent: (turn) =>
          turn.step === "dispatch"
            ? {
                ...dispatches(),
                spec: { ...NAMED, properties: ["It follows docs/spec.md."] },
                proof: { ...NAMED, properties: ["It follows docs/spec.md."] },
              }
            : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(sends(ended.world)).toHaveLength(2);
    for (const at of ["spec", "proof/1"]) {
      const check = ended.steps.find(({ name }) => name === `${at}/check`)!;
      expect(check.outcome).toBe(
        "Left out docs/spec.md and README.md, which aren't code Aristotle takes",
      );
      expect(check.bookkeeping).not.toBe(true);
      const { title, data } = card(ended.world, `${at}/ask`);
      expect(title).toContain("src/ring.c for GEN-89");
      expect(data.body).toContain(
        "Left out, as Aristotle takes only code and build files: `docs/spec.md`, `README.md`.",
      );
    }
    for (const task of project(ended.world).tasks.slice(-2)) {
      expect(task.prompt).toContain(
        "not sent, as they aren't code you take: docs/spec.md, README.md.",
      );
    }
    expect(Object.keys(project(ended.world).files).toSorted()).toEqual([
      "src/ring.c",
      "src/ring.h",
    ]);
    const build = prompt(ended, "build");
    expect(build).toMatch(/to state and check properties of ` ?src\/ring\.c ?` as they are/);
    expect(build).toMatch(/whether Aristotle proves ` ?src\/ring\.c ?` at the approved commit/);
  });

  it.each([
    [
      "only documents",
      ["docs/spec.md", "README.md"],
      [],
      "none of the files to prove is code Aristotle takes",
    ],
    [
      "a name like a credential's next to code",
      ["src/ring.c"],
      ["deploy/server.pem"],
      "a file looks like it holds a key",
    ],
  ])("is refused for %s, and the merge question says why", async (_, files, context, why) => {
    const ended = await runTicket(scenario({ agent: asking(files, context) }));
    expect(ended.run.status).toBe("completed");
    expect(steps(ended)).not.toContain("proof/1/ask");
    expect(sends(ended.world)).toEqual([]);
    expect(card(ended.world, `merge/${H1}`).title).toContain(`No proof: ${why}.`);
  });

  it("keeps no earlier send of a step cut off right before it sent", async () => {
    const before = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-before-"));
    const here = NodePath.join(import.meta.dirname, "..");
    NodeFS.cpSync(NodePath.join(here, "lib"), NodePath.join(before, "lib"), { recursive: true });
    NodeFS.copyFileSync(NodePath.join(here, "ticket.ts"), NodePath.join(before, "ticket.ts"));
    const path = NodePath.join(before, "lib", "proving.ts");
    const source = NodeFS.readFileSync(path, "utf8");
    const now = "      yield* noted.update((names) =>";
    if (!source.includes(now)) throw new Error(`proving.ts no longer has ${now}`);
    // It stops between what it keeps of the send and the send, once it asked for the balance.
    const stops = "      yield* aristotle.credits(ctx.config);\n      yield* Effect.never;\n";
    NodeFS.writeFileSync(path, source.replace(now, `${stops}${now}`));
    try {
      const ended = await runTicket(
        scenario({
          restart: {
            from: NodePath.join(before, "ticket.ts"),
            when: ({ calls }) => {
              const dry = calls.findLastIndex((call) => call.includes("--dry-run"));
              return dry >= 0 && calls.slice(dry).some(([command]) => command === "balance");
            },
          },
        }),
      );
      expect(ended.run.status).toBe("completed");
      expect(sends(ended.world)).toHaveLength(1);
      const [kept] = ended.proofs as ReadonlyArray<Readonly<Record<string, unknown>>>;
      expect(kept!["proof/1"]).toMatchObject({ state: "ended", sent: { into: RING_PROJECT } });
      expect(kept!["proof/1"]).not.toHaveProperty("lost");
    } finally {
      NodeFS.rmSync(before, { recursive: true, force: true });
    }
  });

  it("leaves a list refused before documents were left out as it was", async () => {
    const before = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-before-"));
    const here = NodePath.join(import.meta.dirname, "..");
    NodeFS.cpSync(NodePath.join(here, "lib"), NodePath.join(before, "lib"), { recursive: true });
    NodeFS.copyFileSync(NodePath.join(here, "ticket.ts"), NodePath.join(before, "ticket.ts"));
    const older = (file: string, changes: ReadonlyArray<readonly [string, string]>) => {
      const path = NodePath.join(before, file);
      const source = changes.reduce(
        (text, [now, then]) => {
          if (!text.includes(now)) throw new Error(`${file} no longer has ${now}`);
          return text.replace(now, then);
        },
        NodeFS.readFileSync(path, "utf8"),
      );
      NodeFS.writeFileSync(path, source);
    };
    older("lib/proving.ts", [
      ["proof.withoutOthers(offered)", "offered"],
      ["...(changed === null ? { why: proof.plainly(problems) } : {}),", ""],
    ]);
    // It stops at the gate at once, so the newer version asks the merge question itself.
    older("lib/warden.ts", [
      [
        'Effect.flatMap(ask(address, { op: "gate", ...request }), (reply) =>',
        'Effect.flatMap(Effect.fail(new Error("the warden is down")), (reply: any) =>',
      ],
    ]);
    older("ticket.ts", [
      ['retry: { times: 5, schedule: Schedule.exponential("10 seconds") },', ""],
    ]);
    try {
      const ended = await runTicket(
        scenario({
          agent: asking(NAMED.files, NAMED.context),
          upgrade: { from: NodePath.join(before, "ticket.ts"), at: "gate/1/1" },
        }),
      );
      expect(ended.run.status).toBe("completed");
      const check = (run: { steps: typeof ended.steps }) =>
        run.steps.find(({ name }) => name === "proof/1/check")!;
      expect(check(ended).result).toEqual({
        state: "refused",
        problems: ["docs/spec.md", "README.md"].map(
          (path) => `${path}: not C, C++, Rust or Verilog, nor a build file they need`,
        ),
      });
      expect(check(ended)).toEqual(check(ended.world.paused!));
      expect(sends(ended.world)).toEqual([]);
      expect(card(ended.world, `merge/${H1}`).title).toContain(
        "No proof: some files couldn't go to Aristotle.",
      );
    } finally {
      NodeFS.rmSync(before, { recursive: true, force: true });
    }
  });

  it("tells the builder of its files without what a name gives away", async () => {
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const ended = await runTicket(
      scenario({
        agent: (turn) =>
          turn.step === "dispatch"
            ? {
                ...dispatches(),
                proof: { files: [`src/${secret}.c`], context: [], properties: ["It is right."] },
              }
            : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(sends(ended.world)).toEqual([]);
    expect(prompt(ended, "build")).toMatch(/whether Aristotle proves ` ?src\/\[removed\]\.c ?`/);
    expect(ended.world.turns.map((turn) => turn.prompt).join("\n")).not.toContain(secret);
    expect(comments(ended.world).join("\n")).not.toContain(secret);
  });

  it("leaves out one that names no files, and offers a proof as for any ticket", async () => {
    const ended = await runTicket(
      scenario({
        agent: (turn) =>
          turn.step === "dispatch"
            ? { ...dispatches(), proof: { files: [], context: [], properties: ["It is right."] } }
            : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(steps(ended)).toContain("proof/1/offer");
  });
});
