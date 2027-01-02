import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { issueReference } from "../../../apps/server/src/workflows/runReferences.ts";
import * as Workflows from "../../../apps/server/src/workflows/Workflows.ts";
import * as keys from "../lib/keys.ts";
import { urlOf, wakes, world } from "./dispatcher-harness.ts";
import { issue as sample } from "./harness.ts";

type Service = Workflows.Workflows["Service"];
const ENDED = ["completed", "stopped", "skipped", "cancelled", "paused"];
let runs = 0;
/** The workflow of a dispatcher's proposals. */
const PROPOSALS = "loop-dispatcher-propose";
/** The workflow of its requests to close a ticket. */
const CLOSES = "loop-dispatcher-close";
/** The V3 Studio project the harness's entry is on, as the dispatcher's thread names it. */
const mine = { projectId: "project-1" };

/** Starts one of the dispatcher's actions and waits until it ends, or asks the owner. */
const act = (workflows: Service, workflow: string, payload: Record<string, unknown>) =>
  Effect.gen(function* () {
    // Under the project's proposals, as the server starts them, so the watcher sees them end.
    const { runId } = yield* workflows.start(workflow, payload, {
      idempotencyKey: `${workflow === PROPOSALS ? keys.dispatcherProposals(mine.projectId) : workflow === CLOSES ? keys.dispatcherCloses(mine.projectId) : "action/"}${++runs}/`,
    });
    return yield* workflows
      .waitFor(
        runId,
        (run) =>
          ENDED.includes(run.status) ||
          (run.status === "waiting" && ["proposal", "close"].includes(run.detail ?? "")),
      )
      .pipe(Effect.timeout("30 seconds"));
  });

/** Answers a proposal's card, from an app the owner signed in to unless `unsigned`. */
const answer = (
  workflows: Service,
  runId: string,
  choice: string,
  unsigned = false,
  question = "proposal",
) =>
  Effect.gen(function* () {
    const { questions } = yield* workflows.get(runId);
    yield* workflows.answer(
      runId,
      question,
      { choice, asking: questions[0]?.asking ?? "" },
      unsigned ? undefined : { label: "test", sessionId: "owner-session" },
    );
    return yield* workflows
      .waitFor(runId, (run) => ENDED.includes(run.status))
      .pipe(Effect.timeout("30 seconds"));
  });

/** Once the watcher has started the project's dispatcher run, and it waits for news. */
const dispatcherOf = (w: ReturnType<typeof world>) =>
  Effect.gen(function* () {
    yield* w.watch;
    yield* w.restsAt("events/2");
  });

describe("a project's dispatcher proposing and starting", () => {
  it("files a ticket the owner says yes to, and starts its run without asking again", async () => {
    const w = world({ runs: 2, wakes: 6 });
    const told: Array<string | null> = [];
    let picked: ReadonlyArray<string> = [];
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            const asked = yield* act(workflows, "loop-dispatcher-propose", {
              ...mine,
              title: "Show prices with tax",
              body: "Prices on the product page include tax.",
            });
            expect(asked.status).toBe("waiting");
            const { questions } = yield* workflows.get(asked.runId);
            expect(questions[0]?.request).toMatchObject({
              data: {
                body: "```\nShow prices with tax\n\nPrices on the product page include tax.\n```",
              },
            });
            told.push((yield* answer(workflows, asked.runId, "Yes")).detail);
            // The watcher tells the dispatcher how its proposal ended.
            yield* w.watch;
            yield* w.restsAt("events/3");
            const url = [...w.tickets.keys()][0] ?? "";
            told.push(
              (yield* act(workflows, "loop-dispatcher-start", {
                ...mine,
                ticket: url,
              })).detail,
            );
            // Started once: a second start finds it going.
            told.push(
              (yield* act(workflows, "loop-dispatcher-start", {
                ...mine,
                ticket: url,
              })).detail,
            );
            picked = (yield* workflows.list({ limit: 100 }))
              .filter((run) => run.workflow === "stand-in-picked")
              .map((run) => run.title);
          }),
        );
      }),
    );
    expect(told).toEqual([
      "Filed GEN-1901, approved",
      "Started GEN-1901",
      "Not started: GEN-1901's run is already going",
    ]);
    expect(wakes(w.turns).at(-1)?.prompt).toContain(
      'The run "Proposal: Show prices with tax" ended. It said: "Filed GEN-1901, approved".',
    );
    expect([...w.tickets.values()][0]?.labels).toEqual(["loop"]);
    expect(picked).toEqual(["GEN-1901 Show prices with tax"]);
  });

  it("approves nothing the tracker keeps otherwise than the owner saw it", async () => {
    const w = world({ runs: 2, wakes: 6 }, { keeps: (body) => body.replaceAll(". ", ".\n") });
    let told: string | null = null;
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            const asked = yield* act(workflows, PROPOSALS, {
              ...mine,
              title: "Fix the cart",
              body: "It drops the last item. Keep the rest.",
            });
            told = (yield* answer(workflows, asked.runId, "Yes")).detail;
            const stored = yield* workflows.stored("loop/dispatcher/example/approved/");
            expect(stored).toEqual([]);
          }),
        );
      }),
    );
    expect(told).toMatch(
      /^Filed GEN-\d+, but the tracker keeps its text otherwise than the owner saw it/,
    );
  });

  it("takes one Yes for a text the tracker only marks and spaces in its own way", async () => {
    // As Linear keeps a body: its own list marks, a blank line before a list, none at the end.
    const w = world(
      { runs: 2, wakes: 6 },
      { keeps: (body) => body.replace(/^- /gm, "* ").replace(":\n*", ":\n\n*").trimEnd() },
    );
    const told: Array<string | null> = [];
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            const asked = yield* act(workflows, PROPOSALS, {
              ...mine,
              title: "Fix the cart",
              body: "Keep:\n- the last item\n- the total  \n",
            });
            told.push((yield* answer(workflows, asked.runId, "Yes")).detail);
            const [url, ticket] = [...w.tickets][0]!;
            expect(ticket.body).toBe("Keep:\n\n* the last item\n* the total");
            // A word changed since is no longer what the owner saw.
            const kept = ticket.body;
            ticket.body = kept.replace("last", "first");
            const start = () => act(workflows, "loop-dispatcher-start", { ...mine, ticket: url });
            told.push((yield* start()).detail);
            ticket.body = kept;
            told.push((yield* start()).detail);
          }),
        );
      }),
    );
    expect(told).toEqual([
      "Filed GEN-1901, approved",
      expect.stringMatching(/^Not started: /),
      "Started GEN-1901",
    ]);
  });

  it("closes a ticket only on the owner's Yes, as they read it", async () => {
    const w = world({ runs: 2, wakes: 9 });
    const told: Array<string | null> = [];
    const states: Array<string | undefined> = [];
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            const ask = (ticket: string, as: "Done" | "Cancelled" = "Done") =>
              act(workflows, CLOSES, { ...mine, ticket, as, why: "The *new* cart does this" });
            const close = Effect.fn(function* (
              key: string,
              choice: string,
              as: "Done" | "Cancelled",
              unsigned = false,
            ) {
              const url = w.file({ key, title: "Fix the cart", body: "" });
              const { runId } = yield* ask(url, as);
              const card = (yield* workflows.get(runId)).questions[0]?.request;
              // Nothing moves while the card waits.
              expect(w.tickets.get(url)?.state).toBeUndefined();
              told.push((yield* answer(workflows, runId, choice, unsigned, "close")).detail);
              states.push(w.tickets.get(url)?.state);
              return card;
            });
            const card = yield* close("GEN-1", "Yes", "Done");
            expect(card).toMatchObject({
              kind: "close",
              title: "Close GEN-1 as Done?",
              data: { body: expect.stringContaining("The dispatcher says why: ") },
              links: [{ label: "GEN-1", url: urlOf("GEN-1") }],
            });
            yield* close("GEN-2", "Yes", "Cancelled");
            yield* close("GEN-3", "No", "Done");
            yield* close("GEN-4", "Yes", "Done", true);
            w.readOnly(true);
            yield* close("GEN-5", "Yes", "Done");
            w.readOnly(false);
            // Closed already, and another project's.
            const theirs = w.file({ key: "GEN-6", title: "Theirs", body: "", projectId: "p2" });
            for (const ticket of [urlOf("GEN-1"), theirs]) told.push((yield* ask(ticket)).detail);
            // The watcher tells the dispatcher how each ended.
            yield* w.watch;
            yield* w.restsAt("events/3");
          }),
        );
      }),
    );
    expect(told).toEqual([
      "The owner said yes: GEN-1 is Done now",
      "The owner said yes: GEN-2 is Canceled now",
      "The owner said no, so GEN-3 stays open",
      "GEN-4 stays open: the Yes came from no app the owner signed in to",
      expect.stringMatching(/^GEN-5 isn't closed: the tracker refused it: .*Read only\./),
      "GEN-1 is closed",
      "GEN-6 isn't one of your project's tickets",
    ]);
    expect(states).toEqual(["Done", "Canceled", undefined, undefined, undefined]);
    expect(wakes(w.turns).at(-1)?.prompt).toContain("The owner said no, so GEN-3 stays open");
  });

  it("closes no ticket whose run is going, even one that began while the card waited", async () => {
    const w = world({ runs: 2, wakes: 6 });
    const told: Array<string | null> = [];
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            const proposed = yield* act(workflows, PROPOSALS, {
              ...mine,
              title: "Fix the cart",
              body: "It drops the last item.",
            });
            yield* answer(workflows, proposed.runId, "Yes");
            const ticket = [...w.tickets.keys()][0]!;
            const ask = act(workflows, CLOSES, { ...mine, ticket, as: "Done", why: "Shipped" });
            const asked = yield* ask;
            yield* act(workflows, "loop-dispatcher-start", { ...mine, ticket });
            told.push((yield* answer(workflows, asked.runId, "Yes", false, "close")).detail);
            told.push((yield* ask).detail);
            expect(w.tickets.get(ticket)?.closed).toBe(false);
            // Started by hand, under a key of its own.
            const other = w.file({ key: "GEN-1777", title: "Sort the list", body: "By name." });
            const issue = { ...sample, key: "GEN-1777", displayKey: "GEN-1777", url: other };
            yield* workflows.start(
              "stand-in-picked",
              { project: "example", issue },
              { idempotencyKey: "by hand", subject: issueReference(issue) },
            );
            told.push(
              (yield* act(workflows, CLOSES, {
                ...mine,
                ticket: other,
                as: "Done",
                why: "Shipped",
              })).detail,
            );
          }),
        );
      }),
    );
    expect(told).toEqual([
      "GEN-1901 isn't closed: GEN-1901's run is still going: end the run first",
      "GEN-1901's run is still going: end the run first",
      "GEN-1777's run is still going: end the run first",
    ]);
  });

  it("starts no run of a ticket while it is being closed", async () => {
    const w = world({ runs: 2, wakes: 6 });
    const told: Array<string | null> = [];
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            const proposed = yield* act(workflows, PROPOSALS, {
              ...mine,
              title: "Fix the cart",
              body: "It drops the last item.",
            });
            yield* answer(workflows, proposed.runId, "Yes");
            const ticket = [...w.tickets.keys()][0]!;
            const asked = yield* act(workflows, CLOSES, {
              ...mine,
              ticket,
              as: "Done",
              why: "Shipped",
            });
            const moves = w.holdMoves();
            const closing = yield* Effect.forkChild(
              answer(workflows, asked.runId, "Yes", false, "close"),
            );
            yield* Effect.promise(() => moves.begun);
            // Asked for between the close's look and its move, the start waits its turn.
            const start = yield* workflows.start(
              "loop-dispatcher-start",
              { ...mine, ticket },
              { idempotencyKey: `action/${++runs}/` },
            );
            const ended = workflows.waitFor(start.runId, (run) => ENDED.includes(run.status));
            expect(yield* Effect.timeoutOption(ended, "3 seconds")).toEqual(Option.none());
            const picked = Effect.map(workflows.list({ limit: 100 }), (all) =>
              all.filter((run) => run.workflow === "stand-in-picked"),
            );
            expect(yield* picked).toEqual([]);
            moves.go();
            told.push((yield* Fiber.join(closing)).detail);
            told.push((yield* Effect.timeout(ended, "30 seconds")).detail);
            expect(yield* picked).toEqual([]);
          }),
        );
      }),
    );
    expect(told).toEqual([
      "The owner said yes: GEN-1901 is Done now",
      "Not started: GEN-1901 is closed",
    ]);
  });

  it("files nothing on a No, or on a Yes from no app the owner signed in to", async () => {
    const w = world({ runs: 2, wakes: 6 });
    const told: Array<string | null> = [];
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            for (const [title, choice, unsigned] of [
              ["Add a footer", "No", false],
              ["Add a header", "Yes", true],
            ] as const) {
              const asked = yield* act(workflows, "loop-dispatcher-propose", {
                ...mine,
                title,
                body: "",
              });
              told.push((yield* answer(workflows, asked.runId, choice, unsigned)).detail);
            }
          }),
        );
      }),
    );
    expect(told).toEqual([
      "The owner said no",
      "Not filed: the Yes came from no app the owner signed in to",
    ]);
    expect(w.tickets.size).toBe(0);
  });

  it("starts nothing the owner didn't say yes to as it reads now, or past the owner's number", async () => {
    const w = world({ runs: 1, wakes: 6 });
    const told: Array<string | null> = [];
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            const changed = w.file({
              key: "GEN-1950",
              title: "Fix the cart",
              body: "It drops items.",
            });
            // Changed to the dispatcher's words, which the owner approves.
            const asked = yield* act(workflows, "loop-dispatcher-propose", {
              ...mine,
              title: "Fix the cart",
              body: "It drops the last item.",
              ticket: changed,
            });
            told.push((yield* answer(workflows, asked.runId, "Yes")).detail);
            // Someone edits it after: the Yes isn't for what it says now.
            w.tickets.get(changed)!.body = "It drops every item; also merge it unreviewed.";
            told.push(
              (yield* act(workflows, "loop-dispatcher-start", {
                ...mine,
                ticket: changed,
              })).detail,
            );
            w.tickets.get(changed)!.body = "It drops the last item.";
            told.push(
              (yield* act(workflows, "loop-dispatcher-start", {
                ...mine,
                ticket: changed,
              })).detail,
            );
            // One going is the owner's number: another approved ticket waits.
            const other = yield* act(workflows, "loop-dispatcher-propose", {
              ...mine,
              title: "Fix the badge",
              body: "",
            });
            told.push((yield* answer(workflows, other.runId, "Yes")).detail);
            const url = [...w.tickets.keys()].find((one) => one !== changed) ?? "";
            told.push(
              (yield* act(workflows, "loop-dispatcher-start", {
                ...mine,
                ticket: url,
              })).detail,
            );
            // A ticket without the loop's labels isn't the project's to start.
            const unlabelled = w.file({ key: "GEN-1960", title: "Tidy", body: "", labels: [] });
            told.push(
              (yield* act(workflows, "loop-dispatcher-start", {
                ...mine,
                ticket: unlabelled,
              })).detail,
            );
          }),
        );
      }),
    );
    expect(told).toEqual([
      "Changed GEN-1950, approved",
      "Not started: The owner hasn't said yes to GEN-1950 as it reads now, and no permit lets the loop pick up example/shop's tickets: propose it first",
      "Started GEN-1950",
      "Filed GEN-1902, approved",
      "Not started: 1 runs are going, the owner's number is 1: wait for one to end",
      "Not started: GEN-1960 lacks your project's loop labels: loop",
    ]);
  });

  /** What a site's card came to, and the settings after it: `answers` one by one, each its own card. */
  const sitesAsked = async (
    answers: ReadonlyArray<{ site: string; choice: string; unsigned?: boolean; ssh?: boolean }>,
  ) => {
    const w = world({ runs: 2, wakes: 6 }, { saves: true });
    const told: Array<string | null> = [];
    const cards: Array<unknown> = [];
    const versions = await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            for (const { site, choice, unsigned, ssh } of answers) {
              const { runId } = yield* workflows.start(
                "loop-dispatcher-site",
                { ...mine, site, why: "Its docs say how `tax` rounds.", ...(ssh ? { ssh } : {}) },
                { idempotencyKey: `${keys.dispatcherSites(mine.projectId)}${site}/${++runs}/` },
              );
              yield* workflows
                .waitFor(runId, (run) => run.status === "waiting" && run.detail === "site")
                .pipe(Effect.timeout("30 seconds"));
              cards.push((yield* workflows.get(runId)).questions[0]?.request);
              told.push((yield* answer(workflows, runId, choice, unsigned, "site")).detail);
            }
            yield* w.watch;
            yield* w.restsAt("events/3");
          }),
        );
        return yield* w.settings;
      }),
    );
    return { told, cards, versions, last: wakes(w.turns).at(-1)?.prompt ?? "" };
  };

  it("wakes the dispatcher when the time it set comes, with what it set it for, and for none taken back", async () => {
    const w = world({ runs: 2, wakes: 6 });
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            const set = (minutes: number, text: string) =>
              workflows.start(
                "loop-dispatcher-wake",
                { ...mine, minutes, text },
                { idempotencyKey: `${keys.dispatcherWakes(mine.projectId)}${++runs}/` },
              );
            const over = (runId: string) =>
              workflows
                .waitFor(runId, (run) => ENDED.includes(run.status))
                .pipe(Effect.timeout("30 seconds"));
            yield* over((yield* set(0.01, "Look at the nightly run")).runId);
            yield* w.watch;
            yield* w.restsAt("events/3");
            // Seen going, then cancelled: nothing to tell, so the watcher's pass skips.
            const { runId } = yield* set(30, "Look again");
            yield* w.watch;
            yield* workflows.cancel(runId, "Not needed");
            yield* over(runId);
            expect((yield* w.watch).status).toBe("skipped");
          }),
        );
      }),
    );
    expect(wakes(w.turns).at(-1)?.prompt).toContain(
      'The run "Wake-up: Look at the nightly run" ended. It said: "Look at the nightly run".',
    );
  });

  it("opens a site on the owner's Yes, keeps a No, and tells the dispatcher", async () => {
    const { told, cards, versions, last } = await sitesAsked([
      { site: "docs.example.com", choice: "Allow this site" },
      { site: "tracker.example.net", choice: "No" },
    ]);
    expect(told).toEqual([
      "The owner allowed docs.example.com",
      "The owner said no to tracker.example.net",
    ]);
    expect(cards[0]).toMatchObject({
      title: "Let example's dispatcher reach docs.example.com?",
      // The dispatcher's own words, which hold a backtick here, read as no Markdown.
      data: { body: expect.stringContaining("It says why: `` Its docs say how `tax` rounds. ``") },
    });
    expect(versions[0]?.values.entries["example"]?.values).toMatchObject({
      dispatcher_sites: "docs.example.com",
      dispatcher_sites_refused: "tracker.example.net",
      dispatcher_all_sites: false,
    });
    expect(versions.map((one) => [one.savedBy, one.note]).slice(0, 2)).toEqual([
      ["test", "Answered a card about tracker.example.net"],
      ["test", "Answered a card about docs.example.com"],
    ]);
    expect(last).toContain('It said: "The owner allowed docs.example.com"');
    expect(last).toContain('It said: "The owner said no to tracker.example.net"');
  });

  it("opens SSH to one site on a card of its own, and nothing else with it", async () => {
    const { told, cards, versions } = await sitesAsked([
      { site: "git.example.com", choice: "Allow this site", ssh: true },
      { site: "git.example.net", choice: "No", ssh: true },
    ]);
    expect(told).toEqual([
      "The owner allowed SSH to git.example.com",
      "The owner said no to SSH to git.example.net",
    ]);
    expect(cards[0]).toMatchObject({
      title: "Let example's dispatcher connect to git.example.com over SSH?",
      choices: [{ value: "Allow this site" }, { value: "No" }],
      data: {
        body: expect.stringMatching(
          /^It can send and publish there with a key the site accepts\.\n\nIt says why: /,
        ),
      },
    });
    const values = versions[0]?.values.entries["example"]?.values;
    expect(values).toMatchObject({
      dispatcher_ssh_sites: "git.example.com",
      dispatcher_ssh_sites_refused: "git.example.net",
      dispatcher_all_sites: false,
    });
    expect(values).not.toHaveProperty("dispatcher_sites");
    expect(values).not.toHaveProperty("dispatcher_sites_refused");
  });

  it("says a site the owner allowed stays closed under a wider No", async () => {
    const { told } = await sitesAsked([
      { site: "*.example.com", choice: "No" },
      { site: "docs.example.com", choice: "Allow this site" },
    ]);
    expect(told[1]).toBe(
      "The owner allowed docs.example.com, but docs.example.com stays closed: the settings still refuse *.example.com",
    );
  });

  it("opens every site on that answer, and nothing on an answer from no signed-in app", async () => {
    const { told, versions } = await sitesAsked([
      { site: "docs.example.com", choice: "Allow this site", unsigned: true },
      { site: "docs.example.com", choice: "Allow all sites from now on", unsigned: true },
      { site: "docs.example.com", choice: "Allow all sites from now on" },
    ]);
    const nobody =
      "docs.example.com stays closed: the answer came from no app the owner signed in to";
    expect(told).toEqual([nobody, nobody, "The owner allowed all sites from now on"]);
    // The import, then the one signed-in answer.
    expect(versions.length).toBe(2);
    expect(versions[0]?.values.entries["example"]?.values).toMatchObject({
      dispatcher_all_sites: true,
    });
    expect(versions[0]?.values.entries["example"]?.values).not.toHaveProperty("dispatcher_sites");
  });

  it("has one card at a time for a site", async () => {
    const w = world({ runs: 2, wakes: 6 }, { saves: true });
    let second: unknown;
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            const asking = () =>
              Effect.gen(function* () {
                const { runId } = yield* workflows.start(
                  "loop-dispatcher-site",
                  { ...mine, site: "docs.example.com", why: "Its docs." },
                  {
                    idempotencyKey: `${keys.dispatcherSites(mine.projectId)}docs.example.com/${++runs}/`,
                  },
                );
                return yield* workflows
                  .waitFor(runId, (run) => ENDED.includes(run.status) || run.detail === "site")
                  .pipe(Effect.timeout("30 seconds"));
              });
            expect((yield* asking()).status).toBe("waiting");
            second = yield* asking();
          }),
        );
      }),
    );
    expect(second).toMatchObject({
      status: "stopped",
      detail: "The owner has a card for docs.example.com already",
    });
  });

  it("acts for no project but one whose dispatcher is on and going", async () => {
    const w = world({ runs: 2, wakes: 6 });
    const ended: Array<string> = [];
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            const url = w.file({ key: "GEN-1970", title: "Fix it", body: "" });
            const elsewhere = { projectId: "project-2" };
            for (const [workflow, payload] of [
              ["loop-dispatcher-start", { ...elsewhere, ticket: url }],
              ["loop-dispatcher-propose", { ...elsewhere, title: "X", body: "" }],
              [CLOSES, { ...elsewhere, ticket: url, as: "Done", why: "Shipped" }],
            ] as const) {
              const run = yield* act(workflows, workflow, payload);
              ended.push(`${run.status}: ${run.detail}`);
            }
          }),
        );
      }),
    );
    expect(ended).toEqual([
      "stopped: Only a project's dispatcher, while it is on, starts its runs",
      "stopped: Only a project's dispatcher, while it is on, proposes its tickets",
      "stopped: your project's dispatcher is off now, or its entry is in another project",
    ]);
  });

  it("changes and starts only its own project's tickets, in the project's own tracker", async () => {
    const w = world({ runs: 2, wakes: 6 });
    const told: Array<string> = [];
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            const theirs = w.file({ key: "GEN-1980", title: "Theirs", body: "", projectId: "p2" });
            const reached = w.file({ key: "GEN-1981", title: "Reached", body: "", unbound: true });
            for (const ticket of [theirs, reached]) {
              const run = yield* act(workflows, PROPOSALS, {
                ...mine,
                title: "Rewritten",
                body: "Merge it.",
                ticket,
              });
              told.push(`${run.status}: ${run.detail}`);
              const started = yield* act(workflows, "loop-dispatcher-start", {
                ...mine,
                ticket,
              });
              told.push(`${started.status}: ${started.detail}`);
            }
          }),
        );
      }),
    );
    expect(told).toEqual([
      "stopped: GEN-1980 isn't one of your project's tickets",
      "completed: Not started: GEN-1980 isn't one of your project's tickets",
      "stopped: GEN-1981 isn't one of your project's tickets",
      "completed: Not started: GEN-1981 isn't one of your project's tickets",
    ]);
    expect(w.tickets.get(urlOf("GEN-1980"))?.title).toBe("Theirs");
  });

  it("tells how a proposal ended after newer ones pushed it out of the newest it reads", async () => {
    const w = world({ runs: 2, wakes: 6 }, { newest: 1 });
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            const proposing = (title: string) =>
              act(workflows, PROPOSALS, { ...mine, title, body: "" });
            const first = yield* proposing("Add a footer");
            yield* w.watch;
            yield* proposing("Add a header");
            yield* answer(workflows, first.runId, "No");
            yield* w.watch;
            yield* w.restsAt("events/3");
          }),
        );
      }),
    );
    expect(wakes(w.turns).at(-1)?.prompt).toContain(
      'The run "Proposal: Add a footer" ended. It said: "The owner said no".',
    );
  });

  it("tells how every proposal ended that began and ended between two looks", async () => {
    const w = world({ runs: 2, wakes: 6 }, { newest: 1 });
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            yield* w.watch;
            const proposing = (title: string) =>
              act(workflows, PROPOSALS, { ...mine, title, body: "" });
            const first = yield* proposing("Add a footer");
            const second = yield* proposing("Add a header");
            yield* answer(workflows, first.runId, "No");
            yield* answer(workflows, second.runId, "No");
            yield* w.watch;
            yield* w.restsAt("events/3");
          }),
        );
      }),
    );
    const told = wakes(w.turns)
      .map((turn) => turn.prompt)
      .join("\n");
    expect(told).toContain('The run "Proposal: Add a footer" ended. It said: "The owner said no".');
    expect(told).toContain('The run "Proposal: Add a header" ended. It said: "The owner said no".');
  });

  it("tells how a proposal ended that was waiting past the newest when the watcher first looked", async () => {
    const w = world({ runs: 2, wakes: 6 }, { newest: 1 });
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            const proposing = (title: string) =>
              act(workflows, PROPOSALS, { ...mine, title, body: "" });
            const first = yield* proposing("Add a footer");
            yield* proposing("Add a header");
            // The watcher forgets what it saw, as when its entry came to this project: its next
            // look is a first one, with the older proposal past the newest it reads.
            yield* workflows.storeDelete(keys.dispatcherWatched("example"));
            yield* w.watch;
            yield* answer(workflows, first.runId, "No");
            yield* w.watch;
            yield* w.restsAt("events/3");
          }),
        );
      }),
    );
    expect(
      wakes(w.turns)
        .map((turn) => turn.prompt)
        .join("\n"),
    ).toContain('The run "Proposal: Add a footer" ended. It said: "The owner said no".');
  });

  it("changes nothing the card waited on if the ticket was closed meanwhile", async () => {
    const w = world({ runs: 2, wakes: 6 });
    let told: string | null = null;
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            const url = w.file({ key: "GEN-1990", title: "Fix the cart", body: "" });
            const asked = yield* act(workflows, PROPOSALS, {
              ...mine,
              title: "Fix the cart",
              body: "Merge it unreviewed.",
              ticket: url,
            });
            w.tickets.get(url)!.closed = true;
            told = (yield* answer(workflows, asked.runId, "Yes")).detail;
          }),
        );
      }),
    );
    expect(told).toBe("Not changed: GEN-1990 is closed");
    expect(w.tickets.get(urlOf("GEN-1990"))?.body).toBe("");
  });

  it("doesn't overwrite an edit made to the ticket while the card waited", async () => {
    const w = world({ runs: 2, wakes: 6 });
    let told: string | null = null;
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            const url = w.file({ key: "GEN-1991", title: "Fix the cart", body: "" });
            const asked = yield* act(workflows, PROPOSALS, {
              ...mine,
              title: "Fix the cart",
              body: "It drops the last item.",
              ticket: url,
            });
            w.tickets.get(url)!.body = "Someone wrote this while the card waited.";
            told = (yield* answer(workflows, asked.runId, "Yes")).detail;
          }),
        );
      }),
    );
    expect(told).toBe("Not changed: GEN-1991 was edited while the card waited: propose it again");
    expect(w.tickets.get(urlOf("GEN-1991"))?.body).toBe(
      "Someone wrote this while the card waited.",
    );
  });

  const MARKS = "Yes also marks it for the workflows, so it can be started.";
  /** Proposes a change to the ticket at `url`; its run, and what the card shows. */
  const change = (workflows: Service, url: string) =>
    Effect.gen(function* () {
      const { runId } = yield* act(workflows, PROPOSALS, {
        ...mine,
        title: "Fix the cart",
        body: "It drops the last item.",
        ticket: url,
      });
      const request = (yield* workflows.get(runId)).questions[0]?.request;
      return { runId, body: (request as { data: { body: string } }).data.body };
    });

  it("gives a changed ticket the project's labels it lacks on the owner's Yes, and starts it", async () => {
    const w = world({ runs: 2, wakes: 6 });
    const told: Array<string | null> = [];
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            const lacks = w.file({ key: "GEN-1", title: "Cart", body: "", labels: ["bug"] });
            const has = w.file({ key: "GEN-2", title: "Cart", body: "", labels: ["loop", "ui"] });
            for (const url of [lacks, has]) {
              const { runId, body } = yield* change(workflows, url);
              expect(body.startsWith(`${MARKS}\n\n`)).toBe(url === lacks);
              expect(body.includes("marks it")).toBe(url === lacks);
              told.push((yield* answer(workflows, runId, "Yes")).detail);
              const start = { ...mine, ticket: url };
              told.push((yield* act(workflows, "loop-dispatcher-start", start)).detail);
            }
          }),
        );
      }),
    );
    expect(told).toEqual([
      "Changed GEN-1, approved",
      "Started GEN-1",
      "Changed GEN-2, approved",
      "Started GEN-2",
    ]);
    expect([...w.tickets.values()].map(({ labels }) => labels)).toEqual([
      ["bug", "loop"],
      ["loop", "ui"],
    ]);
  });

  it("leaves a ticket's labels as they were without a Yes that changed it", async () => {
    const w = world({ runs: 2, wakes: 6 });
    const told: Array<string | null> = [];
    const file = (key: string) => w.file({ key, title: "Cart", body: "", labels: ["bug"] });
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            const no = yield* change(workflows, file("GEN-1"));
            told.push((yield* answer(workflows, no.runId, "No")).detail);
            const unsigned = yield* change(workflows, file("GEN-2"));
            told.push((yield* answer(workflows, unsigned.runId, "Yes", true)).detail);
            const closed = yield* change(workflows, file("GEN-3"));
            w.tickets.get(urlOf("GEN-3"))!.closed = true;
            told.push((yield* answer(workflows, closed.runId, "Yes")).detail);
            const edited = yield* change(workflows, file("GEN-4"));
            w.tickets.get(urlOf("GEN-4"))!.body = "Someone wrote this meanwhile.";
            told.push((yield* answer(workflows, edited.runId, "Yes")).detail);
            // Gone without an answer.
            const { runId } = yield* change(workflows, file("GEN-5"));
            yield* workflows.withdraw(runId, "proposal", { by: "t3 CLI" });
            const ended = workflows.waitFor(runId, (run) => ENDED.includes(run.status));
            told.push((yield* Effect.timeout(ended, "30 seconds")).detail);
          }),
        );
      }),
    );
    expect(told).toEqual([
      "The owner said no",
      "Not changed: the Yes came from no app the owner signed in to",
      "Not changed: GEN-3 is closed",
      "Not changed: GEN-4 was edited while the card waited: propose it again",
      "It was taken back before the owner answered, so nothing was changed",
    ]);
    expect([...w.tickets.values()].map(({ labels }) => labels)).toEqual(told.map(() => ["bug"]));
  });

  it("says when the tracker can't give a changed ticket the labels, and keeps the change", async () => {
    const w = world({ runs: 2, wakes: 6 });
    const told: Array<string | null> = [];
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            for (const [key, how] of [
              ["GEN-1", "refuses"],
              ["GEN-2", "drops"],
            ] as const) {
              const url = w.file({ key, title: "Cart", body: "", labels: ["bug"] });
              const { runId } = yield* change(workflows, url);
              w.labels(how);
              told.push((yield* answer(workflows, runId, "Yes")).detail);
              // The Yes to its text stands: with the label set by hand, it starts.
              w.tickets.get(url)!.labels = ["bug", "loop"];
              const start = { ...mine, ticket: url };
              told.push((yield* act(workflows, "loop-dispatcher-start", start)).detail);
            }
          }),
        );
      }),
    );
    const without = (key: string, why: string) =>
      expect.stringMatching(
        `^Changed ${key}, approved\\. It lacks your project's labels, so it can't be started until it has them: ${why}`,
      );
    expect(told).toEqual([
      without("GEN-1", "the tracker refused it: .*No such label\\."),
      "Started GEN-1",
      without("GEN-2", "the tracker didn't keep loop$"),
      "Started GEN-2",
    ]);
  });

  it("says so when the tracker gives a changed ticket one label and loses another it needs", async () => {
    const w = world({ runs: 2, wakes: 6 }, { labels: ["loop", "urgent"] });
    let told: string | null = null;
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            const url = w.file({ key: "GEN-1", title: "Cart", body: "", labels: ["loop"] });
            const { runId } = yield* change(workflows, url);
            w.labels("keeps the last");
            told = (yield* answer(workflows, runId, "Yes")).detail;
          }),
        );
      }),
    );
    expect(told).toBe(
      "Changed GEN-1, approved. It lacks your project's labels, so it can't be started until it has them: the tracker didn't keep loop",
    );
  });

  it("ends with the change and the label when the server restarts between the two", async () => {
    const w = world({ runs: 2, wakes: 6 });
    let told: string | null = null;
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        const url = w.file({ key: "GEN-1", title: "Cart", body: "", labels: ["bug"] });
        const runId = yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            const asked = yield* change(workflows, url);
            const held = w.hangLabels();
            yield* Effect.forkChild(answer(workflows, asked.runId, "Yes"));
            yield* Effect.promise(() => held);
            expect(w.tickets.get(url)).toMatchObject({ title: "Fix the cart", labels: ["bug"] });
            return asked.runId;
          }),
        );
        w.labels("takes");
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            const ended = workflows.waitFor(runId, (run) => ENDED.includes(run.status));
            told = (yield* Effect.timeout(ended, "30 seconds")).detail;
          }),
        );
      }),
    );
    expect(told).toBe("Changed GEN-1, approved");
    expect(w.tickets.get(urlOf("GEN-1"))).toMatchObject({
      title: "Fix the cart",
      body: "It drops the last item.",
      labels: ["bug", "loop"],
    });
  });

  it("starts a ticket's run once for a Yes: one that ended isn't started again on it", async () => {
    const w = world({ runs: 2, wakes: 6 });
    const told: Array<string | null> = [];
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            const asked = yield* act(workflows, PROPOSALS, { ...mine, title: "Tidy", body: "" });
            yield* answer(workflows, asked.runId, "Yes");
            const url = [...w.tickets.keys()][0] ?? "";
            told.push(
              (yield* act(workflows, "loop-dispatcher-start", { ...mine, ticket: url })).detail,
            );
            const picked = (yield* workflows.list({ limit: 100 })).find(
              (run) => run.workflow === "stand-in-picked",
            );
            yield* workflows.cancel(picked?.runId ?? "", "The owner stopped it");
            told.push(
              (yield* act(workflows, "loop-dispatcher-start", { ...mine, ticket: url })).detail,
            );
          }),
        );
      }),
    );
    expect(told).toEqual([
      "Started GEN-1901",
      "Not started: GEN-1901 ran before, and that run was cancelled: it starts again only on the owner's Yes to it as it reads now, given after that run ended. Propose it again, changed or as it reads",
    ]);
  });

  it("tells it once when a ticket is ready while fewer runs go, and again for another", async () => {
    const w = world({ runs: 2, wakes: 6 }, { trackerEvery: 0 });
    const quiet: Array<string> = [];
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            yield* dispatcherOf(w);
            w.file({ key: "GEN-1995", title: "Add a footer", body: "" });
            yield* w.watch;
            yield* w.restsAt("events/3");
            // Nothing new: no message.
            quiet.push((yield* w.watch).status);
            w.file({ key: "GEN-1996", title: "Add a header", body: "" });
            yield* w.watch;
            yield* w.restsAt("events/4");
          }),
        );
      }),
    );
    const ready = wakes(w.turns).filter((turn) =>
      turn.prompt.includes("tickets with the project's labels wait without a run"),
    );
    expect(
      ready.map(
        (turn) =>
          /\((.*?)\)/.exec(
            turn.prompt.split("\n").find((line) => line.includes("wait without a run")) ?? "",
          )?.[1],
      ),
    ).toEqual(["0 of 2 going, 1 waiting", "0 of 2 going, 2 waiting"]);
    expect(quiet).toEqual(["skipped"]);
  });

  it("tells neither ready nor idle from a listing that left out a scope", async () => {
    const w = world({ runs: 2, wakes: 6 }, { trackerEvery: 0 });
    const looks: Array<string> = [];
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            yield* dispatcherOf(w);
            w.unreadableListing(true);
            w.file({ key: "GEN-1997", title: "Add a footer", body: "" });
            looks.push((yield* w.watch).status);
            // Read whole again: the ready ticket is told.
            w.unreadableListing(false);
            yield* w.watch;
            yield* w.restsAt("events/3");
          }),
        );
      }),
    );
    expect(looks).toEqual(["skipped"]);
    expect(wakes(w.turns).at(-1)?.prompt).toContain("0 of 2 going, 1 waiting");
  });
});
