// The runs on the demo server, which loads this from its workflows folder and hands it these globals.
/* global T3, Effect, Schema, SUMMARY_END, SUMMARY_START, cardPoints, dispatcherSteps, experimentBody, loopCards, loginBody, mergeNote, readSummary, serverUpdate, siteCard */
const { workflow, ask, sleep, step, subject, title, wait } = T3;

const Demo = Schema.Struct({
  kind: Schema.String,
  project: Schema.String,
  ticket: Schema.optional(Schema.Unknown),
});

/** The ticket a run is about, which puts the run in its project. */
const ticket = (projectId, key, name, known) =>
  Effect.andThen(
    title(`${key}: ${name}`),
    subject({
      projectId,
      tracker: "linear",
      host: "linear.app",
      scope: "DEMO",
      key,
      displayKey: key,
      title: name,
      url: `https://linear.app/demo/issue/${key}`,
      ...known,
    }),
  );
const did = (name, label, value = null) =>
  step(name, { returns: Schema.Json, label }, Effect.succeed(value));
const forever = (name, label) => wait(name, { returns: Schema.Json, label });
/** A step at work, where `forever` only waits. */
const working = (name, label) => step(name, { returns: Schema.Json, label }, Effect.never);

/** A merge question, asked and worded by the loop's own code from a pull request's description. */
const askMerge = (ticket, title, pull, { why = "", description = "", points = [] } = {}) =>
  loopCards.merge({
    pr: `demo/garden#${pull}`,
    base: "main",
    head: String(pull).repeat(20),
    asking: 1,
    ticket,
    title,
    why,
    change: { summary: readSummary(description), points: cardPoints(points) },
    note: mergeNote(points.length, false),
    timeout: "7 days",
  });

/** A description as the builder's brief asks for it. */
const described = (changes, unsure) =>
  [
    SUMMARY_START,
    "### What changes",
    "",
    changes,
    ...(unsure === undefined ? [] : ["", "### What isn't certain", "", unsure]),
    SUMMARY_END,
    "",
    "The rest is for who reads the code.",
  ].join("\n");

const said = (name, round, text, points = []) =>
  step(
    name,
    {
      returns: Schema.Void,
      label: { title: text, group: `Round ${round}`, outcome: () => ({ text, points }) },
    },
    Effect.void,
  );

export const demo = workflow(
  "demo-ticket",
  {
    version: 1,
    title: "Work on a ticket",
    payload: Demo,
    asks: {
      merge: "Merge this?",
      design: "Is the design right?",
      naming: "Naming",
      prove: "Prove part of a pull request",
      proofPaused: "Proof paused",
      proofLate: "Proof still running",
      access: "Let a GitHub App in",
    },
  },
  Effect.fn(function* ({ kind, project, ticket: known }) {
    if (kind === "merge") {
      yield* ticket(project, "DEMO-12", "Show the week's rain on the garden page");
      yield* askMerge("DEMO-12", "Show the week's rain on the garden page", 12, {
        description: described(
          "The garden page now shows how much rain fell on each of the last seven days, with the total under the chart. A day without a reading says so instead of showing zero. The old line with only today's rain is gone.",
          "Nobody has seen the chart with a month of heavy rain, so its tallest bars may look cramped.",
        ),
        points: [
          "Reviewer 1 (Kimi): The total could say that it leaves out days without a reading.",
          "Reviewer 2 (DeepSeek): On a narrow phone the names of the days nearly touch.",
        ],
      });
    } else if (kind === "design") {
      yield* ticket(project, "DEMO-15", "Water the beds by weather", known);
      yield* ask("design", {
        kind: "design",
        title: "Is this design right for DEMO-15?",
        choices: [
          { value: "Approve", description: "Build it as written." },
          { value: "Change it", description: "Say what to change.", requireReason: true },
        ],
        data: {
          body: `## Design\n\n${Array.from({ length: 14 }, (_, index) => `${index + 1}. The controller reads the forecast at 5 am and waters only the beds that will stay dry. If the forecast is missing it uses yesterday's.`).join("\n\n")}`,
        },
      });
    } else if (kind === "review") {
      yield* ticket(project, "DEMO-26", "Warn before the first frost");
      yield* did("plan", { title: "Planning the work", outcome: () => "Ready to build" });
      yield* did("build", {
        title: "The builder is working",
        outcome: () => "Opened a pull request",
      });
      yield* did("review/1", {
        title: "Reviewer 1 is reviewing",
        group: "Round 1",
        outcome: () => "Reviewer 1 asked for 2 changes",
      });
      const together = "A review while the tests run";
      yield* Effect.all(
        [
          working("ci/2", { title: "The tests are running", group: "Round 2", together }),
          working("review/2", {
            title: "Reviewer 1 is reviewing",
            group: "Round 2",
            together,
            waiting: [{ title: "Reviewer 2", note: "Waits for reviewer 1" }],
          }),
        ],
        { concurrency: "unbounded" },
      );
    } else if (kind === "build") {
      yield* ticket(project, "DEMO-22", "Print the bed labels");
      yield* did("plan", { title: "Planning the work", outcome: () => "Ready to build" });
      yield* forever("build", { title: "The builder is working" });
    } else if (kind === "sent-back") {
      yield* ticket(project, "DEMO-21", "Show the frost dates");
      yield* said("ci/1", 1, "CI passed");
      yield* said("review/1", 1, "Both reviewers approved");
      yield* said("fix/1", 1, "Opus 5.6 pushed a fix for what you sent back", [
        "You asked: “Name the month too, and say when a date is only a guess.”",
      ]);
      yield* said("ci/2", 2, "CI passed");
      yield* said("review/2", 2, "Both reviewers approved");
      yield* askMerge("DEMO-21", "Show the frost dates", 21, {
        why: "You sent an earlier version back.",
        description: described(
          "Each bed now shows the first and the last day that frost is likely, with the month's name. A date that is only a guess says so.",
        ),
      });
    } else if (kind === "signed") {
      yield* title("Restart the garden's service");
      yield* ask("signed", {
        kind: "root",
        title: "Run this as root on garden-server?",
        choices: [
          { value: "Run it", description: "It runs once, exactly as written." },
          { value: "No", description: "Nothing runs." },
        ],
        data: {
          body: "What it does, in the agent's words: Restarts the garden's service.\n\nOnce, exactly this:\n\n```text\nsystemctl restart garden.service\n```\n\nThis has all of the server's rights.",
        },
      });
    } else if (kind === "login" || kind === "key") {
      const signsIn = kind === "login";
      const use = {
        login: signsIn ? 1 : 2,
        name: signsIn ? "Garden shop" : "Weather key",
        user_name: signsIn ? "ana@example.com" : "",
        site: signsIn ? "shop.example.com" : "api.weather.example",
        reason: signsIn
          ? "To read which of the open orders are late."
          : "To read the forecast for the beds outside.",
        // An open Duo's list has no room for the orders, so the key is asked for in the dispatcher's chat.
        thread: signsIn ? "orders" : "garden-dispatcher",
        thread_title: signsIn ? "Sort the open orders" : "Garden dispatcher",
        project: "Garden",
        target: signsIn
          ? { tab: "tab-1" }
          : { server: "weather", header: "Authorization", scope: "project" },
      };
      yield* title(signsIn ? `Sign in to ${use.site}` : `A key for ${use.site}`);
      yield* subject({ threadId: use.thread });
      yield* ask(kind, {
        kind: "login",
        title: signsIn
          ? `Let an agent sign in to ${use.site} with "${use.name}"?`
          : `Give the MCP server "${use.target.server}" the key "${use.name}"?`,
        choices: [
          {
            value: "Yes, once",
            description: signsIn
              ? "One sign-in, in one browser tab."
              : "Save it in this MCP server's settings.",
          },
          ...(signsIn
            ? [
                {
                  value: "Yes, for this thread",
                  description: "Until the thread ends, 24 hours at most.",
                },
              ]
            : []),
          { value: "No", description: "Nothing is used." },
        ],
        data: { use, body: loginBody(use) },
      });
    } else if (kind === "prove") {
      yield* ticket(project, "DEMO-28", "Stop the pump when the tank is empty");
      yield* loopCards.prove("prove", {
        purpose: "proof",
        ticket: "DEMO-28",
        pr: "demo/garden#28",
        head: "28".repeat(20),
        files: ["firmware/pump/pump.c"],
        context: ["firmware/pump/pump.h"],
        properties: [
          "The pump never runs while the tank reads empty.",
          "It stops within one second of the first empty reading.",
        ],
        why: "A pump that runs dry breaks, and the check has four edge cases.",
        project:
          "It continues the Aristotle project “Pump timing”, which your settings name for this code folder. The project keeps its earlier properties: the result says which may be from an earlier version of the code.",
        differs: {
          older: ["firmware/pump/clock.c"],
          absent: ["firmware/pump/timer.c"],
          stale: [],
          unsure: null,
        },
        url: "https://example.com/pump-timing",
        timeout: "7 days",
      });
    } else if (kind === "spec") {
      yield* ticket(project, "DEMO-29", "Plan two seasons ahead");
      yield* loopCards.prove("spec", {
        purpose: "spec",
        ticket: "DEMO-29",
        head: "29".repeat(20),
        files: ["planner/src/season.rs"],
        context: [],
        properties: ["Every season ends before the next one starts."],
        why: "",
        project: "It starts a new Aristotle project of its own.",
        broke: true,
        timeout: "7 days",
      });
    } else if (kind === "paused") {
      yield* ticket(project, "DEMO-31", "Close the valves in order");
      yield* loopCards.proofPaused("paused", {
        purpose: "proof",
        ticket: "DEMO-31",
        why: "credits",
        credits: "none",
        far: "So far: 5 proved, 1 refuted and 12 still open.",
        url: "https://example.com/valves",
        timeout: "7 days",
      });
    } else if (kind === "late") {
      yield* ticket(project, "DEMO-32", "Mix the compost by weight");
      yield* loopCards.proofLate("late", {
        purpose: "proof",
        ticket: "DEMO-32",
        waited: "6 hours",
        far: "On Mar 2 at 7:40 AM: 7 proved, 1 refuted and 4 still open. The numbers last changed on Mar 2 at 4:05 AM.",
        url: "https://example.com/compost",
        timeout: "7 days",
      });
    } else if (kind === "access") {
      yield* title("Set up demo/orchard");
      yield* ask("access", {
        kind: "access",
        title: "Let the GitHub App garden-loop into demo/orchard?",
        choices: [
          {
            value: "Stop waiting",
            description: "Go on without it. You can start the setup again.",
          },
        ],
        data: {
          onlyYou: true,
          body: "The workflows' GitHub App can't reach the repository, so they couldn't merge into it. Open the link, pick the account, and add the repository under the repositories the App may use. This goes on by itself once it is done.",
        },
        links: [{ label: "Open garden-loop on GitHub", url: "https://example.com/garden-loop" }],
      });
    } else if (kind === "advised") {
      yield* ticket(project, "DEMO-24", "Remind me to sow");
      yield* askMerge("DEMO-24", "Remind me to sow", 24);
    } else {
      yield* ticket(project, "GLASS-3", "Name the beds");
      yield* ask("naming", {
        kind: "naming",
        title: "Can two beds have the same name?",
        choices: ["No, names are unique", "Yes, that's fine"],
      });
    }
  }),
);

// A dispatcher as the loop's own reads: its steps have the same names and hold the same messages.
// demo-loop.ts then makes the wakes' steps ones of an agent, in the thread it put there.
const WAKES = [
  [
    '1. The run "DEMO-9 Count the seed packets" ended. It said: "Merged #41".',
    "DEMO-9 is done. I started DEMO-26 next, since frost is due this week.",
  ],
  [
    "1. Fewer runs are going than you may have at once.",
    "I started DEMO-22, the smallest ticket that waits.",
  ],
  [
    '1. The run "DEMO-15 Water the beds by weather" asks a question.',
    "DEMO-15's design is ready for you to read. Nothing else waits on it.",
  ],
  [
    '1. The owner answered your question "Which beds come first?" with "The herbs".',
    "Thanks. I put the herbs first in DEMO-27.",
  ],
  [
    '1. The run "DEMO-12 Show the week\'s rain on the garden page" asks a question.',
    "DEMO-12 passed both reviews and is ready to merge.",
  ],
];

export const dispatcher = workflow(
  "demo-dispatcher",
  {
    version: 1,
    title: "Project dispatcher",
    payload: Demo,
    listed: "dispatcher",
    steps: dispatcherSteps,
  },
  Effect.fn(function* () {
    yield* title("garden's dispatcher");
    yield* did("thread", undefined, "I'm looking after the garden's tickets now.");
    for (const [index, [text, answer]] of WAKES.entries()) {
      yield* did(`batch/${index + 1}`, undefined, { count: 1, text: `News:\n${text}` });
      yield* did(`wake/${index + 1}/0`, undefined, answer);
    }
    yield* forever(`events/${WAKES.length + 1}`);
  }),
);

export const wakeUp = workflow(
  "demo-wake-up",
  {
    version: 1,
    title: "A dispatcher's wake-up",
    payload: Schema.Struct({ minutes: Schema.Number, text: Schema.String }),
    listed: "background",
    // It stays failed for as long as the pictures take.
    resumeAfter: ["12 hours"],
  },
  Effect.fn(function* ({ minutes, text }) {
    yield* title(`Wake-up: ${text}`);
    // As its own dispatcher starts one: about its chat, which is in its project.
    yield* subject({ threadId: "garden-dispatcher" });
    if (minutes === 0) {
      yield* step(
        "tell",
        { returns: Schema.Json, label: { title: "Telling the dispatcher" } },
        Effect.fail(new Error("Its chat could not be reached")),
      );
    }
    yield* sleep("until", `${minutes} minutes`);
  }),
);

export const watcher = workflow(
  "demo-watcher",
  {
    version: 1,
    title: "Watches a dispatcher's tickets",
    payload: Demo,
    listed: "background",
  },
  Effect.fn(function* () {
    yield* title("Watching the garden's tickets");
    yield* forever("news", { title: "Waiting for news" });
  }),
);

/** An update of the server in the loop's own words: its card, the one that needs the password, and how two went. */
export const serverUpdates = workflow(
  "demo-server-update",
  {
    version: 1,
    title: "Update the server",
    payload: Demo,
    asks: { update: "Update the server" },
    outcome: ({ text }) => text,
  },
  Effect.fn(function* ({ kind }) {
    yield* subject({ threadId: "garden-dispatcher" });
    const now = yield* step(
      "now",
      {
        returns: Schema.Number,
        label: { title: "Looking for a newer version", bookkeeping: true },
      },
      Effect.sync(Date.now),
    );
    const next = {
      commit: "5e".repeat(20),
      at: now - 40 * 60_000,
      since: now - 26 * 3_600_000,
      runs: "0d".repeat(20),
      zone: "UTC",
      changes: [
        "feat(app): a list keeps its place when you come back (DEMO-31) (#58)",
        "fix(loop): a card says who answered it (DEMO-29) (#57)",
        "feat(loop): the daily digest counts what waits for you (DEMO-27) (#55)",
      ].map((title) => ({ title, at: now })),
      files: kind === "password" ? ["loop/warden/loop-warden.service"] : [],
      units: "",
      has: "",
      repo: "demo/garden",
      user: "studio",
    };
    yield* title(`Server update to ${serverUpdate.versionAt(next.at, next.zone, now)}`);
    if (kind === "card" || kind === "password") {
      const needs = kind === "password";
      return yield* ask("update", {
        kind: "update",
        title: needs ? "Update the server? It needs the server's password" : "Update the server?",
        choices: needs
          ? [{ value: "OK", description: "Nothing is updated from here." }]
          : [
              { value: "Update", description: "Put exactly this version on the server." },
              { value: "Not now", description: "Nothing changes." },
            ],
        data: {
          body: needs
            ? serverUpdate.passwordBody(next, now, false)
            : serverUpdate.updateBody(next, now),
        },
      });
    }
    const ended =
      kind === "done"
        ? { end: "done" }
        : { end: "waited", names: ['thread "Sort the open orders"', "box of DEMO-22"] };
    const { done, text } = serverUpdate.endText(next, ended, now);
    return done ? { text } : yield* T3.stop(text);
  }),
);

/** A dispatcher's card for SSH to a site, in the loop's own words. */
export const site = workflow(
  "demo-site",
  { version: 1, title: "A site for a dispatcher", payload: Demo, asks: { site: "Allow a site" } },
  Effect.fn(function* () {
    yield* title("Site: SSH to packages.example.org");
    yield* subject({ threadId: "garden-dispatcher" });
    return yield* ask("site", {
      kind: "site",
      ...siteCard({
        name: "garden",
        site: "packages.example.org",
        why: "To publish the seed planner there, as you asked.",
        ssh: true,
      }),
    });
  }),
);

/** The card of a paid experiment, one that is going and one that is done, in the loop's own words. */
export const paid = workflow(
  "demo-paid",
  {
    version: 1,
    title: "Paid experiment",
    payload: Demo,
    asks: { experiment: "Approve an experiment" },
    outcome: ({ report }) =>
      `Better. It cost $1.24 and took 3 hours 7 minutes. ${report.join(". ")}.`,
  },
  Effect.fn(function* ({ kind }) {
    yield* subject({ threadId: "garden-dispatcher" });
    if (kind === "card") {
      yield* title("Experiment: Try shorter answers");
      return yield* ask("experiment", {
        kind: "experiment",
        title: "Spend at most $2.00 on this experiment? Try shorter answers",
        choices: [
          { value: "Yes", description: "Start it once, exactly as written." },
          { value: "No", description: "Leave it; nothing starts." },
        ],
        data: {
          body: experimentBody(
            {
              workflow: "paid-experiment",
              title: "Try shorter answers",
              body: "People stop reading long answers about their beds. This trains on the short ones alone and compares it with what we have, on the 200 questions kept aside.",
            },
            {
              version: 1,
              title: "Paid experiment",
              micros: 2_000_000,
              note: "This is real money, paid to the training provider the project uses.",
              stops: [
                "once training and scoring are done",
                "if its exact price turns out above $2.00, before anything is charged",
                "before it would cost more than $2.00",
                "when the project's own program refuses it or fails",
                "after 30 minutes without a usable answer from that program",
              ],
              input: {
                project: "garden",
                title: "Try shorter answers",
                most_micro_usd: 2_000_000,
                settings: {
                  question: "Do short answers about a bed help as much as long ones?",
                  answers: "short",
                  learning_rate: 0.0002,
                  passes: 2,
                },
              },
            },
          ),
        },
      });
    }
    const did = (name, title, outcome, points = []) =>
      step(
        name,
        { returns: Schema.Void, label: { title, outcome: () => ({ text: outcome, points }) } },
        Effect.void,
      );
    yield* title(
      kind === "going"
        ? "Paid experiment: Train on questions by season"
        : "Paid experiment: Try twice as many examples",
    );
    yield* did(
      "bill/1",
      "Comparing the training provider's bill with the project's record",
      "The bill fits the project's record",
    );
    yield* did("plan/1", "Working out the exact price", "It costs at most $1.90", [
      "How it is judged: Better means at least two points more on the 200 questions kept aside.",
    ]);
    if (kind === "going") {
      return yield* forever("go/2", { title: "Training: 240 of 400, $0.62 so far" });
    }
    yield* did("go/2", "Training: 380 of 400, $0.98 so far", "Trained, $1.04 so far");
    yield* did("go/3", "Loading the model, $1.04 so far", "Loaded, $1.05 so far");
    yield* did("go/4", "Scoring: 180 of 200, $1.21 so far", "Scored, $1.24 so far");
    yield* did("go/5", "Unloading the model, $1.24 so far", "Unloaded, $1.24 so far");
    yield* did("stop", "Stopping and unloading", "Stopped and unloaded, $1.24 in all");
    const report = [
      "12 points more than before, 4 to 19 with 95% confidence",
      "74 of 200 questions right, 50 before",
      "The longest answers are half as long",
    ];
    yield* did("report", "Keeping the report", "Better, for $1.24", report);
    return { result: "Better", cost: "$1.24", time: "3 hours 7 minutes", report };
  }),
);
