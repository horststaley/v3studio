// The internet sites a project's dispatcher may reach: the usual ones, those its owner allowed or
// refused, and the owner's switch for all of them. The loop's settings hold the owner's part; the
// box's egress proxy, which asks through the warden, is what lets a connection out or not.
import type { ProjectId, WorkflowDispatcherSites } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";

import type { Stored } from "./settings.ts";
import * as Workflows from "./Workflows.ts";
import * as WorkflowSettings from "./WorkflowSettings.ts";

/** The settings `loop/workflows` declares, whose entries turn each project's dispatcher on. */
export const LOOP_SETTINGS = "loop";
/** Where the loop's watcher keeps, for each project entry, what it saw at its last look. */
export const WATCHED = /^loop\/dispatcher\/([^/]+)\/watched\/$/;

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, at) => from + at);

/**
 * The sites every dispatcher reaches unless its owner refuses one: GitHub, with what it serves
 * downloads and CI logs from, and the usual package registries. The log hosts are exactly those
 * GitHub names under `domains.actions` at api.github.com/meta: another number may be anyone's.
 */
export const USUAL_SITES: ReadonlyArray<string> = [
  "*.github.com",
  "raw.githubusercontent.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "*.actions.githubusercontent.com",
  ...[...range(0, 19), ...range(30, 49), ...range(100, 199)].map(
    (n) => `productionresultssa${n}.blob.core.windows.net`,
  ),
  "registry.npmjs.org",
  "nodejs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "crates.io",
  "index.crates.io",
  "static.crates.io",
  "static.rust-lang.org",
  "proxy.golang.org",
  "sum.golang.org",
  "rubygems.org",
];

const NAME = "(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?";
/** One site by its whole name, as a dispatcher asks for it. */
const SITE_NAME = new RegExp(`^${NAME}$`);
/** A site as the owner lists it: its name, or `*.` and a name for it and every site under it. */
const SITE = new RegExp(`^(?:\\*\\.)?(?=.{1,253}$)${NAME}$`);

export const isSiteName = (text: string) => text.length <= 253 && SITE_NAME.test(text);

const words = (setting: Schema.Json | undefined): ReadonlyArray<string> =>
  typeof setting === "string"
    ? setting
        .toLowerCase()
        .split(/[\s,]+/)
        .filter((word) => word !== "")
    : [];

/**
 * The sites a dispatcher's settings give it. A word that is no site's name allows nothing; among
 * the refused it stays, and the proxy then lets nothing out rather than overlook a No.
 */
export const sitesOf = (
  values: Readonly<Record<string, Schema.Json>>,
): WorkflowDispatcherSites => ({
  all: values["dispatcher_all_sites"] === true,
  allowed: [
    ...new Set([
      ...USUAL_SITES,
      ...words(values["dispatcher_sites"]).filter((word) => SITE.test(word)),
    ]),
  ],
  refused: [...new Set(words(values["dispatcher_sites_refused"]))],
});

const covers = (listed: ReadonlyArray<string>, site: string) =>
  listed.some((one) =>
    one.startsWith("*.") ? site === one.slice(2) || site.endsWith(one.slice(1)) : site === one,
  );

/** Where `site` stands: a refusal wins over everything; `unasked` is for the owner to say. */
export const standingOf = (
  sites: WorkflowDispatcherSites,
  site: string,
): "allowed" | "refused" | "unasked" =>
  covers(sites.refused, site)
    ? "refused"
    : sites.all || covers(sites.allowed, site)
      ? "allowed"
      : "unasked";

/**
 * The values of the entry whose dispatcher is on for `projectId`: of those the loop's watcher
 * looks at, the one it looked at last. Settings saved with two for one project have only one the
 * loop runs (`dispatchersOf` in `loop/workflows`), which the machine's file, not read here, decides.
 */
export const dispatcherEntryIn = (
  saved: ReadonlyMap<string, Stored>,
  stored: ReadonlyArray<{ readonly key: string; readonly value: Schema.Json }>,
  projectId: ProjectId,
): Readonly<Record<string, Schema.Json>> | undefined => {
  const entries = saved.get(LOOP_SETTINGS)?.values.entries ?? {};
  let latest: { readonly looked: number; readonly name: string } | undefined;
  for (const { key, value } of stored) {
    const name = WATCHED.exec(key)?.[1];
    if (name === undefined || !Object.hasOwn(entries, name)) continue;
    const entry = entries[name];
    if (entry?.on !== true || entry.values["dispatcher"] !== true) continue;
    if (entry.values["project"] !== projectId) continue;
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const { project, looked } = value as { readonly project?: unknown; readonly looked?: unknown };
    if (project !== projectId || typeof looked !== "number") continue;
    if (latest === undefined || looked > latest.looked) latest = { looked, name };
  }
  return latest === undefined ? undefined : entries[latest.name]?.values;
};

export class DispatcherSites extends Context.Service<
  DispatcherSites,
  {
    /** The sites `projectId`'s dispatcher may reach as the settings are now; null with none on. */
    readonly of: (
      projectId: ProjectId,
    ) => Effect.Effect<
      WorkflowDispatcherSites | null,
      Effect.Error<ReturnType<Workflows.Workflows["Service"]["stored"]>>
    >;
  }
>()("t3/workflows/dispatcherSites") {}

export const layer = Layer.effect(
  DispatcherSites,
  Effect.gen(function* () {
    const workflows = yield* Workflows.Workflows;
    const settings = yield* WorkflowSettings.makeStore;
    return DispatcherSites.of({
      of: Effect.fn("DispatcherSites.of")(function* (projectId) {
        const saved = yield* settings.latest;
        const values = dispatcherEntryIn(
          saved,
          yield* workflows.stored("loop/dispatcher/"),
          projectId,
        );
        return values === undefined ? null : sitesOf(values);
      }),
    });
  }),
);
