// The internet sites a project's dispatcher may reach: the usual ones, those its owner allowed or
// refused, and the owner's switch for all of them. The loop's settings hold the owner's part; the
// box's egress proxy, which asks through the warden, is what lets a connection out or not.
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowDispatcherSites } from "@t3tools/contracts/workflow";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";

import type { Stored } from "./settings.ts";
import * as Workflows from "./Workflows.ts";
import * as WorkflowSettings from "./WorkflowSettings.ts";

/** The settings `loop/workflows` declares, whose entries turn each project's dispatcher on. */
const LOOP_SETTINGS = "loop";
/** Where the loop keeps what it knows of each project entry's dispatcher. */
export const DISPATCHER_STORE = "loop/dispatcher/";
/** Where the loop's watcher keeps, for each project entry, what it saw at its last look. */
const WATCHED = /^loop\/dispatcher\/([^/]+)\/watched\/$/;
/** The watcher looks each minute at each dispatcher the loop has on, and at no other. */
const WATCHED_WITHIN_MS = 3 * 60_000;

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

/** No name of the box's own or the proxy's, which the proxy opens to no one. */
const NAME =
  "(?!(?:.*\\.)?(?:localhost|loop\\.internal)$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?";
/** One site by its whole name, as a dispatcher asks for it. */
const SITE_NAME = new RegExp(`^${NAME}$`);
/** A site as the owner lists it: its name, or `*.` and a name for it and every site under it. */
const SITE = new RegExp(`^(?:\\*\\.)?(?=.{1,253}$)${NAME}$`);

/** GitHub, which no dispatcher reaches over SSH: its pushes go through the loop's gate. */
export const isGitHub = (site: string) => site === "github.com" || site.endsWith(".github.com");

/** A dispatcher's sites, with those its owner said no to over SSH, which it can't ask for again. */
export type DispatcherSiteLists = WorkflowDispatcherSites & {
  readonly sshRefused: ReadonlyArray<string>;
};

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
export const sitesOf = (values: Readonly<Record<string, Schema.Json>>): DispatcherSiteLists => {
  const sshRefused = words(values["dispatcher_ssh_sites_refused"]);
  return {
    all: values["dispatcher_all_sites"] === true,
    allowed: [
      ...new Set([
        ...USUAL_SITES,
        ...words(values["dispatcher_sites"]).filter((word) => SITE.test(word)),
      ]),
    ],
    refused: [...new Set(words(values["dispatcher_sites_refused"]))],
    ssh: [...new Set(words(values["dispatcher_ssh_sites"]))].filter(
      (word) => isSiteName(word) && !isGitHub(word) && !sshRefused.includes(word),
    ),
    sshRefused,
  };
};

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

/** Where `site` stands over SSH, which no Yes to it over https, or to all sites, opens. */
export const sshStandingOf = (
  sites: DispatcherSiteLists,
  site: string,
): "allowed" | "refused" | "unasked" =>
  covers(sites.refused, site) || sites.sshRefused.includes(site)
    ? "refused"
    : sites.ssh.includes(site)
      ? "allowed"
      : "unasked";

/**
 * The values of the entry whose dispatcher the loop has on for `projectId`: on as saved now, and
 * looked at lately, as the watcher looks only at one a project, on by the machine file too.
 */
export const dispatcherEntryIn = (
  saved: ReadonlyMap<string, Stored>,
  stored: ReadonlyArray<{ readonly key: string; readonly value: Schema.Json }>,
  projectId: ProjectId,
  now: number,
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
    if (looked > now || now - looked > WATCHED_WITHIN_MS) continue;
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
      DispatcherSiteLists | null,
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
          yield* workflows.stored(DISPATCHER_STORE),
          projectId,
          yield* Clock.currentTimeMillis,
        );
        return values === undefined ? null : sitesOf(values);
      }),
    });
  }),
);
