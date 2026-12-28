import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { TicketBackup } from "../../apps/server/src/issue/BuiltInIssueBackup.ts";

const STATES = [
  { name: "Backlog", category: "open", closeReason: null },
  { name: "Todo", category: "open", closeReason: null },
  { name: "In Progress", category: "open", closeReason: null },
  { name: "In Review", category: "open", closeReason: null },
  { name: "Done", category: "closed", closeReason: "completed" },
  { name: "Canceled", category: "closed", closeReason: "canceled" },
] as const;

type Ticket = readonly [
  title: string,
  state: (typeof STATES)[number]["name"],
  labels: ReadonlyArray<string>,
  body?: string,
];

/** The ticket that a waiting run is about, and that names a pull request. */
const WATER = "Water the beds by weather";
const PULL_REQUEST = "https://github.com/demo/garden/pull/41";

const GARDEN: ReadonlyArray<Ticket> = [
  [
    "Say in plain words why a bed was not watered, with the forecast that was used, the reading of each sensor in it, and who changed its schedule last, so that nobody has to open three pages to find out",
    "Backlog",
    ["beds", "watering", "loop"],
  ],
  ["Show the week's rain on the garden page", "Backlog", ["watering"]],
  ["Keep a photo of each bed for every month", "Backlog", ["beds"]],
  ["Warn when the rain barrel is almost empty", "Todo", ["watering", "loop"]],
  ["Name the beds", "Todo", ["beds"]],
  [
    WATER,
    "In Progress",
    ["loop", "watering"],
    `The controller waters every bed at 6 am. It should read the forecast first.\n\nThe work is in ${PULL_REQUEST}.`,
  ],
  ["Move the herbs to their own page", "In Progress", ["beds"]],
  ["Let two people share one garden", "In Review", ["loop"]],
  ["Frost warnings the evening before", "In Review", []],
  ["Draw the garden's plan", "Done", ["beds"]],
  ["Add a bed", "Done", ["beds"]],
  ["Remove a bed and keep its notes", "Done", ["beds"]],
  ["Turn the pump off after an hour", "Done", ["watering"]],
  ["Read the soil sensors every ten minutes", "Done", ["watering"]],
  ["Sort the seeds by when they are sown", "Done", []],
  ["Print the plan", "Canceled", []],
  ["Count the birds", "Canceled", ["loop"]],
];

const WORKSHOP: ReadonlyArray<Ticket> = [
  ["Say where each tool hangs", "Backlog", ["tools"]],
  ["Keep a list of the wood that is left", "Backlog", []],
  ["Remind me to oil the bench", "Todo", ["bench"]],
  ["A page for borrowed tools", "Todo", ["tools"]],
  ["Cut lists that fit on one board", "In Progress", ["bench"]],
  ["Show the drill's battery", "In Review", ["tools"]],
  ["Draw the shelves", "Done", ["bench"]],
  ["Add a tool with its photo", "Done", ["tools"]],
  ["Search the tools", "Done", ["tools"]],
  ["Measure the noise", "Canceled", []],
];

const OWNER = { kind: "owner", name: "You", ref: null };

/** What the demo's own workflow is told of the ticket its waiting run is about. */
export const waterTicket = (garden: string) => {
  const key = `GEN-${1000 + GARDEN.findIndex(([title]) => title === WATER)}`;
  return {
    projectId: garden,
    tracker: "v3studio",
    host: "v3studio",
    scope: "GEN",
    key,
    title: WATER,
    url: `v3studio://tickets/${key}`,
  };
};

/** Made-up tickets of two projects in every state, and one of no project, for `tickets import`. */
export const demoTickets = Effect.fn("demoTickets")(function* (projects: {
  readonly garden: string;
  readonly workshop: string;
}) {
  const now = yield* DateTime.now;
  const daysAgo = (days: number) =>
    DateTime.formatIso(DateTime.subtract(now, { hours: days * 24 }));
  const scope = (prefix: string, tickets: ReadonlyArray<Ticket>) => ({
    prefix,
    nextNumber: 1000 + tickets.length,
    createdAt: daysAgo(60),
    states: STATES,
    labels: [...new Set(tickets.flatMap(([, , labels]) => labels))].map((name) => ({
      name,
      color: null,
    })),
  });
  const issues = (
    prefix: string,
    projectId: string | null,
    tickets: ReadonlyArray<Ticket>,
    first = 1000,
  ) =>
    tickets.map(([title, state, labels, body = ""], index) => ({
      prefix,
      number: first + index,
      title,
      body,
      state,
      createdBy: OWNER,
      createdAt: daysAgo(40 - index),
      updatedAt: daysAgo(index * 0.7),
      closedAt: state === "Done" || state === "Canceled" ? daysAgo(index * 0.7) : null,
      projectId,
      labels,
      comments: [],
      history: [],
    }));
  const lost: ReadonlyArray<Ticket> = [["Find a home for the old bench", "Todo", []]];
  return {
    format: "v3studio-tickets",
    version: 1,
    exportedAt: daysAgo(0),
    scopes: [scope("GEN", [...GARDEN, ...lost]), scope("SHOP", WORKSHOP), scope("ATT", [])],
    issues: [
      ...issues("GEN", projects.garden, GARDEN),
      ...issues("GEN", null, lost, 1000 + GARDEN.length),
      ...issues("SHOP", projects.workshop, WORKSHOP),
    ],
  } satisfies Omit<typeof TicketBackup.Encoded, "issues"> & { readonly issues: unknown };
});
