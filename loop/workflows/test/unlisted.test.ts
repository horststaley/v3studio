// A merge answered on a device the warden takes no answers from, end to end: the run asks again.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  builds,
  dispatches,
  issue,
  OWNER_SESSION,
  reviews,
  runTicket,
  type Scenario,
  sha,
  type World,
} from "./harness.ts";

const TICKET = NodePath.join(import.meta.dirname, "..", "ticket.ts");
const H1 = sha("first push");
const H2 = sha("second push");

const BROWSER = { label: "Chrome on a Mac", sessionId: "new-browser" };
const TABLET = { label: "Kitchen tablet", sessionId: "old-tablet" };

/** What the warden says of a Merge from a session that isn't on its list. */
const refusal = (head: string, session: string) => [
  `head: holds, ${head} is the open PR's head`,
  "checks: holds, 1 required checks passed, and no hold",
  "reviews: holds, round 1's 2 reviews approve it",
  `merge: refused, the run's merge/<head> step stands without the owner's Merge: question "merge/${head}" was answered from session "${session}", which isn't one of the owner's confirmed sessions`,
];

type Press = { readonly choice: string; readonly from?: typeof BROWSER };

/**
 * A ticket whose merge needs the owner, with a warden that reads the newest answer about a head, as
 * the real one does. `press` gives each answer; `says` is whether the warden says what stops it.
 */
const scenario = (
  press: (name: string, world: World) => Press | undefined,
  over: Partial<Scenario> & { readonly says?: boolean } = {},
): Scenario => {
  const { says = true, ...rest } = over;
  const newest = new Map<string, Press>();
  const heads = [H1, H2];
  let pushed = 0;
  return {
    agent: (turn, world) => {
      if (turn.step === "dispatch") return dispatches();
      if (turn.step === "build") return builds(world, turn, heads[pushed++]!);
      return reviews(world, turn, "approve");
    },
    answer: (name, world) => {
      const pressed = press(name, world);
      const head = /^merge\/([0-9a-f]{40})/.exec(name)?.[1];
      if (pressed !== undefined && head !== undefined) newest.set(head, pressed);
      return pressed;
    },
    warden: {
      gate: ({ head }) => {
        const answer = newest.get(head);
        if (answer === undefined) {
          return { allow: false, reasons: ["the owner answered no merge question for this head"] };
        }
        return answer.from === undefined && answer.choice === "Merge"
          ? { allow: true, reasons: ["the owner answered merge"] }
          : {
              allow: false,
              reasons: refusal(head, answer.from?.sessionId ?? OWNER_SESSION),
              ...(says ? { unlisted_device: true as const } : {}),
            };
      },
    },
    ...rest,
  };
};

const asked = (world: World) => world.answered.map(({ name }) => name);
const merged = (head: string) => [{ number: 7, sha: head, method: "squash" }];
interface Shown {
  readonly title: string;
  readonly choices: ReadonlyArray<unknown>;
  readonly data: unknown;
}
const card = (world: World, name: string) =>
  world.answered.find((answer) => answer.name === name)!.request as unknown as Shown;

describe("a merge answered on a device the warden takes none from", () => {
  it("is asked again for the same commit, saying why, and merges once on a listed one's Merge", async () => {
    const ended = await runTicket(
      scenario((name) =>
        name === `merge/${H1}`
          ? { choice: "Merge", from: BROWSER }
          : name === `merge/${H1}/2`
            ? { choice: "Merge" }
            : undefined,
      ),
    );
    expect(ended.run.status).toBe("completed");
    expect(asked(ended.world)).toEqual([`merge/${H1}`, `merge/${H1}/2`]);
    expect(ended.world.github.merges).toEqual(merged(H1));
    const [first, again] = [`merge/${H1}`, `merge/${H1}/2`].map((name) => card(ended.world, name));
    expect(again!.title).toMatch(
      /^Merge \S+, Add a thing\? Your answer came from “Chrome on a Mac”, a device V3 Studio doesn't take merges from\. Answer on one it knows, such as your iPhone\.$/,
    );
    // The same question in all the warden reads.
    expect(again!.data).toEqual(first!.data);
    expect(again!.choices).toEqual(first!.choices);
    expect(JSON.stringify(ended.world.answered)).not.toContain(BROWSER.sessionId);
    expect(ended.steps.find((step) => step.name === "gate/1/2")?.outcome).toBe(
      "Not merged: your answer came from a device V3 Studio doesn't take merges from",
    );
    expect(ended.steps.find((step) => step.name === `merge/${H1}/2`)?.title).toBe(
      "Asks you again whether to merge",
    );
  });

  it("is asked again each time, and merges nothing until a listed one answers", async () => {
    const ended = await runTicket(
      scenario(
        (name) =>
          name === `merge/${H1}`
            ? { choice: "Merge", from: BROWSER }
            : name === `merge/${H1}/2`
              ? { choice: "Merge", from: TABLET }
              : name === `merge/${H1}/3`
                ? { choice: "Hold" }
                : undefined,
        // A run that looks for a change to its ticket before each asking.
        { approved: { title: issue.title, body: "Please add the thing." } },
      ),
    );
    expect(ended.steps.map((step) => step.name)).toEqual(
      expect.arrayContaining(["ticket/1/merge", "ticket/1/merge/2", "ticket/1/merge/3"]),
    );
    expect(ended.run.status).toBe("stopped");
    expect(asked(ended.world)).toEqual([`merge/${H1}`, `merge/${H1}/2`, `merge/${H1}/3`]);
    expect(card(ended.world, `merge/${H1}/3`).title).toContain("“Kitchen tablet”");
    expect(ended.world.github.merges).toEqual([]);
  });

  it("leaves a commit pushed meanwhile to a review and a question of its own", async () => {
    const ended = await runTicket(
      scenario((name, world) => {
        if (name === `merge/${H1}`) return { choice: "Merge", from: BROWSER };
        if (name === `merge/${H1}/2`) world.github.push(7, H2);
        return name.startsWith("merge/") ? { choice: "Merge" } : undefined;
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(ended.world.github.merges).toEqual(merged(H2));
    expect(asked(ended.world)).toEqual([`merge/${H1}`, `merge/${H1}/2`, `merge/${H2}`]);
    expect(ended.steps.filter((step) => step.name.startsWith("review/2/"))).toHaveLength(2);
    expect(card(ended.world, `merge/${H2}`).title).not.toContain("Your answer came from");
  });

  it("isn't asked again once a new commit came in before the gate refused it", async () => {
    const ended = await runTicket(
      scenario((name, world) => {
        if (name !== `merge/${H1}`) return name === `merge/${H2}` ? { choice: "Merge" } : undefined;
        world.github.push(7, H2);
        return { choice: "Merge", from: BROWSER };
      }),
    );
    expect(asked(ended.world)).toEqual([`merge/${H1}`, `merge/${H2}`]);
    expect(ended.world.github.merges).toEqual(merged(H2));
  });

  it("gets today's card from a warden that doesn't say what stops it", async () => {
    const ended = await runTicket(
      scenario(
        (name) =>
          name === `merge/${H1}`
            ? { choice: "Merge", from: BROWSER }
            : name === "refused/1/2"
              ? { choice: "Stop" }
              : undefined,
        { says: false },
      ),
    );
    expect(ended.run.status).toBe("stopped");
    expect(asked(ended.world)).toEqual([`merge/${H1}`, "refused/1/2"]);
    expect(card(ended.world, "refused/1/2").data).toEqual({ body: "no rule lets it merge" });
    expect(ended.world.github.merges).toEqual([]);
  });
});

/** The workflow before it read what the warden says of an unlisted device. */
const before = () => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-before-"));
  NodeFS.cpSync(NodePath.join(NodePath.dirname(TICKET), "lib"), NodePath.join(folder, "lib"), {
    recursive: true,
  });
  NodeFS.copyFileSync(TICKET, NodePath.join(folder, "ticket.ts"));
  const path = NodePath.join(folder, "lib", "warden.ts");
  const source = NodeFS.readFileSync(path, "utf8");
  const older = source.replace("reply.unlisted_device === true", "false");
  if (older === source) throw new Error("warden.ts no longer reads unlisted_device.");
  NodeFS.writeFileSync(path, older);
  return folder;
};

describe("a run begun before the question could be asked again", () => {
  it("keeps its open card, and asks again once its gate runs again", async () => {
    const old = before();
    try {
      const ended = await runTicket(
        scenario(
          (name) =>
            name === `merge/${H1}`
              ? { choice: "Merge", from: BROWSER }
              : name === "refused/1/2"
                ? { choice: "Gate again" }
                : name === `merge/${H1}/2`
                  ? { choice: "Merge" }
                  : undefined,
          { upgrade: { from: NodePath.join(old, "ticket.ts"), at: "refused/1/2" } },
        ),
      );
      expect(ended.run.status).toBe("completed");
      expect(asked(ended.world)).toEqual([`merge/${H1}`, "refused/1/2", `merge/${H1}/2`]);
      expect(ended.steps.find((step) => step.name === "gate/1/2")?.outcome).toBe(
        "Not merged: no rule lets it merge",
      );
      expect(ended.world.github.merges).toEqual(merged(H1));
    } finally {
      NodeFS.rmSync(old, { recursive: true, force: true });
    }
  });
});
