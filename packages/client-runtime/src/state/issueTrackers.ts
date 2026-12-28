import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueTrackerConnectionError,
  MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES,
  issueTrackerBindingScopes,
  type IssueTrackerBindProjectInput,
  type IssueTrackerConnection,
  type IssueTrackerConnectionList,
  type IssueTrackerProjectBinding,
} from "@t3tools/contracts/issue";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { mSource, msg, plural, part, type Msg } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as Persistence from "../platform/persistence.ts";

/**
 * Standalone issue trackers (Linear, Jira) per environment: which are connected, as whom, which
 * scopes they reach, and which project is linked to which scope. One query carries all of it, and
 * every mutation refreshes that query, so the settings page never shows a stale status.
 */
export function createIssueTrackerEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  const commandScheduler = createAtomCommandScheduler();
  const connections = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:issue-trackers:connections",
    tag: WS_METHODS.issueTrackersList,
  });
  const refresh = (environmentId: Parameters<typeof connections>[0]["environmentId"]) =>
    connections({ environmentId, input: {} });
  // Read again while the server works on it, so the page follows along.
  const importStatus = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:issue-trackers:import",
    tag: WS_METHODS.issueTrackersImport,
    staleTimeMs: 0,
    refreshIntervalMs: 1_500,
    isFinal: (status) => status?.running !== true,
  });
  // Connect, disconnect and bind all edit one environment's tracker state; serialized so a
  // disconnect cannot race the bind of a project to the tracker being removed.
  const serialPerEnvironment = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };
  return {
    connections,
    /** The Linear projects that can be brought over. Each read asks Linear. */
    importSources: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:issue-trackers:import-sources",
      tag: WS_METHODS.issueTrackersImportSources,
    }),
    importStatus,
    importAct: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issue-trackers:import-act",
      tag: WS_METHODS.issueTrackersImportAct,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: ({ environmentId, input: { projectId, action } }, registry) =>
        Effect.sync(() => {
          registry.refresh(importStatus({ environmentId, input: { projectId } }));
          registry.refresh(importStatus({ environmentId, input: {} }));
          // Only these two change which tracker a project uses.
          if (action._tag === "move" || action._tag === "go-back")
            registry.refresh(refresh(environmentId));
        }),
    }),
    /** Saves a credential the tracker accepted, or removes the stored one with a null token. */
    connect: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issue-trackers:connect",
      tag: WS_METHODS.issueTrackersConnect,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => registry.refresh(refresh(target.environmentId))),
    }),
    bindProject: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issue-trackers:bind-project",
      tag: WS_METHODS.issueTrackersBindProject,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => registry.refresh(refresh(target.environmentId))),
    }),
  };
}

// Tracker packages name their credential and scope in English, so a sentence is translated only
// when it matches a known tracker's whole sentence; any other tracker keeps the English one.
function knownTrackerSentence(
  english: string,
  candidates: ReadonlyArray<string | Msg>,
  resolve: M,
): string {
  const known = candidates.find((candidate) => mSource(candidate) === english);
  return known === undefined ? english : resolve(known);
}

const SERVER_TRACKER_DETAILS = [msg("Issues cannot be browsed for this host yet.")];

/** A tracker's `detail` from the issue list, translated when it is a fixed server line. */
export function issueTrackerDetailText(detail: string, resolve: M = mSource): string {
  return knownTrackerSentence(detail, SERVER_TRACKER_DETAILS, resolve);
}

const isConnectionError = Schema.is(IssueTrackerConnectionError);

/** Why connecting failed, in the tracker's own words rather than the error's "<kind> connection failed:" prefix. */
export function issueTrackerConnectFailure(error: unknown): string | null {
  if (isConnectionError(error)) return error.detail;
  return error instanceof Error ? error.message : null;
}

/** Every project's binding, whichever account it was made with. */
export function issueTrackerBindings(
  list: IssueTrackerConnectionList | null | undefined,
): IssueTrackerConnectionList["bindings"] {
  return { ...list?.bindings, ...list?.accountBindings };
}

/** Whether a project binding reads through this account of the tracker. */
function issueTrackerBindingIsFor(
  binding: IssueTrackerProjectBinding,
  tracker: Pick<IssueTrackerConnection, "tracker" | "accountId">,
): boolean {
  return binding.tracker === tracker.tracker && binding.accountId === tracker.accountId;
}

/**
 * The line under a tracker's name. A connected tracker lists nothing until a project is linked
 * to one of its scopes, so the line says how many are, and what to do when none is.
 */
export function issueTrackerSummary(
  tracker: IssueTrackerConnection,
  bindings: IssueTrackerConnectionList["bindings"],
  resolve: M = mSource,
): string {
  if (!tracker.connected) {
    // Mid-sentence case, keeping an acronym: "personal API key", "API token".
    const credential = tracker.credential.label
      .split(" ")
      .map((word) => (word === word.toUpperCase() ? word : word.toLowerCase()))
      .join(" ");
    return knownTrackerSentence(
      `Not connected. Add your ${credential} to list its issues.`,
      [
        msg("Not connected. Add your personal API key to list its issues."),
        msg("Not connected. Add your API token to list its issues."),
      ],
      resolve,
    );
  }
  if (tracker.account === null)
    return tracker.detail ?? resolve(msg("The saved credential was rejected."));
  const linked = Object.values(bindings).filter((binding) =>
    issueTrackerBindingIsFor(binding, tracker),
  ).length;
  if (tracker.builtIn === true) {
    return resolve(
      linked === 0
        ? msg("Tickets kept on this server. No project uses them yet.")
        : msg`${plural(
            { count: linked },
            {
              one: part`Tickets kept on this server. ${{ count: linked }} project uses them.`,
              other: part`Tickets kept on this server. ${{ count: linked }} projects use them.`,
            },
          )}`,
    );
  }
  return linked === 0
    ? knownTrackerSentence(
        `Connected as ${tracker.account} · no projects linked yet. Link one to a ${tracker.displayName} ${tracker.scopeNoun} to list its issues.`,
        [
          msg`Connected as ${{ account: tracker.account }} · no projects linked yet. Link one to a Linear team to list its issues.`,
          msg`Connected as ${{ account: tracker.account }} · no projects linked yet. Link one to a Jira project to list its issues.`,
        ],
        resolve,
      )
    : resolve(
        msg`${plural(
          { count: linked },
          {
            one: part`Connected as ${{ account: tracker.account }} · ${{ count: linked }} project linked`,
            other: part`Connected as ${{ account: tracker.account }} · ${{ count: linked }} projects linked`,
          },
        )}`,
      );
}

type TrackerAccount = Pick<IssueTrackerConnection, "tracker" | "accountId">;

export function boundIssueTrackerScopes(
  tracker: TrackerAccount,
  binding: IssueTrackerProjectBinding | undefined,
): ReadonlyArray<string> {
  return binding !== undefined && issueTrackerBindingIsFor(binding, tracker)
    ? issueTrackerBindingScopes(binding)
    : [];
}

export function issueTrackerBindingFor(
  { tracker, accountId }: TrackerAccount,
  current: ReadonlyArray<string>,
  scopes: ReadonlyArray<string>,
): IssueTrackerProjectBinding | null {
  const kept = current.filter((key) => scopes.includes(key));
  const [scope, ...additionalScopes] = [...kept, ...scopes.filter((key) => !kept.includes(key))];
  if (scope === undefined) return null;
  return {
    tracker,
    ...(accountId === undefined ? {} : { accountId }),
    scope,
    ...(additionalScopes.length === 0 ? {} : { additionalScopes }),
  };
}

/** The request that saves a project's picks under this account; an unlink names the account. */
export function issueTrackerBindInput(
  projectId: ProjectId,
  { accountId }: TrackerAccount,
  binding: IssueTrackerProjectBinding | null,
): IssueTrackerBindProjectInput {
  return binding === null && accountId !== undefined
    ? { projectId, binding, accountId }
    : { projectId, binding };
}

/** What the tracker calls several of its scopes: "teams", "projects", "prefixes". */
export function issueTrackerScopeNounPlural(
  tracker: Pick<IssueTrackerConnection, "scopeNoun" | "scopeNounPlural">,
): string {
  return tracker.scopeNounPlural ?? `${tracker.scopeNoun}s`;
}

export function issueTrackerScopeOptions(
  tracker: IssueTrackerConnection,
  bound: ReadonlyArray<string>,
): ReadonlyArray<{ readonly key: string; readonly name: string; readonly addable: boolean }> {
  const offered = new Set(tracker.scopes.map((scope) => scope.key));
  const full = bound.length > MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES;
  return [
    ...tracker.scopes,
    ...bound.filter((key) => !offered.has(key)).map((key) => ({ key, name: key })),
  ].map((scope) => ({ ...scope, addable: !full || bound.includes(scope.key) }));
}

export function hasIssueTrackerTeams(
  tracker: IssueTrackerConnection,
  bindings: IssueTrackerConnectionList["bindings"],
): boolean {
  return (
    tracker.scopes.length > 0 ||
    Object.values(bindings).some((binding) => issueTrackerBindingIsFor(binding, tracker))
  );
}

/** Every account of every tracker, each tracker's first account before its added ones. */
export function issueTrackerAccounts(
  list: IssueTrackerConnectionList | null | undefined,
): ReadonlyArray<IssueTrackerConnection> {
  return (list?.trackers ?? []).flatMap((tracker) => [
    tracker,
    ...(list?.accounts ?? []).filter((account) => account.tracker === tracker.tracker),
  ]);
}

/**
 * What a person calls a tracker account beside another: its name, with its workspace when the
 * other is an account of the same tracker. The built-in one is "V3 Studio tickets".
 */
function trackerName(
  account: Pick<IssueTrackerConnection, "tracker" | "displayName" | "workspace" | "builtIn">,
  beside: Pick<IssueTrackerConnection, "tracker">,
  resolve: M,
): string {
  if (account.builtIn === true) return resolve(msg`${{ tracker: account.displayName }} tickets`);
  return account.tracker === beside.tracker && account.workspace
    ? `${account.displayName} (${account.workspace})`
    : account.displayName;
}

/** The account a project reads its issues through when that isn't this one; null for none. */
function linkedElsewhere(
  tracker: TrackerAccount,
  binding: IssueTrackerProjectBinding | undefined,
  accounts: ReadonlyArray<IssueTrackerConnection>,
): IssueTrackerConnection | "unknown" | null {
  if (binding === undefined || issueTrackerBindingIsFor(binding, tracker)) return null;
  return accounts.find((account) => issueTrackerBindingIsFor(binding, account)) ?? "unknown";
}

/** What a tracker that reads a project is called on this tracker's page: "Uses Linear". */
function usesWords(
  tracker: IssueTrackerConnection,
  elsewhere: IssueTrackerConnection | "unknown",
  resolve: M,
): string {
  return elsewhere === "unknown"
    ? resolve(msg("Uses another tracker"))
    : resolve(msg`Uses ${{ tracker: trackerName(elsewhere, tracker, resolve) }}`);
}

/**
 * What a project's row on a tracker's page reads: the scopes it picked, else the tracker it uses
 * instead, as "Uses Linear", else "Not linked".
 */
export function issueTrackerProjectValue(
  tracker: IssueTrackerConnection,
  picked: ReadonlyArray<string>,
  binding: IssueTrackerProjectBinding | undefined,
  accounts: ReadonlyArray<IssueTrackerConnection>,
  resolve: M = mSource,
): string {
  if (picked.length > 0) {
    return picked
      .map((key) => tracker.scopes.find((scope) => scope.key === key)?.name ?? key)
      .join(", ");
  }
  const elsewhere = linkedElsewhere(tracker, binding, accounts);
  return elsewhere === null ? resolve(msg("Not linked")) : usesWords(tracker, elsewhere, resolve);
}

/** The menu's choice that picks none of this tracker's scopes. */
export function issueTrackerNoScopeChoice(
  tracker: IssueTrackerConnection,
  binding: IssueTrackerProjectBinding | undefined,
  accounts: ReadonlyArray<IssueTrackerConnection>,
  resolve: M = mSource,
): string {
  if (tracker.builtIn === true) return resolve(msg({ context: "a project's tickets" })`Don't use`);
  const elsewhere = linkedElsewhere(tracker, binding, accounts);
  return elsewhere === null ? resolve(msg("Not linked")) : usesWords(tracker, elsewhere, resolve);
}

/** The menu's choice for one of a tracker's scopes: "Use V3 Studio tickets (GEN)", "Mobile (MOB)". */
export function issueTrackerScopeChoice(
  tracker: IssueTrackerConnection,
  scope: { readonly key: string; readonly name: string },
  resolve: M = mSource,
): string {
  return tracker.builtIn === true
    ? // The tracker's bare name: "tickets" sits in the sentence, as each language places it.
      resolve(msg`Use ${{ tracker: tracker.displayName }} tickets (${{ prefix: scope.key }})`)
    : `${scope.name} (${scope.key})`;
}

/**
 * What picking `scopes` for a project on this tracker's page saves, and the question to ask first
 * when it takes the project from another tracker; null when it changes nothing, as picking none
 * for a project this tracker never read, which must keep the other tracker's link.
 */
export function issueTrackerProjectChange(input: {
  readonly tracker: IssueTrackerConnection;
  readonly project: string;
  readonly picked: ReadonlyArray<string>;
  readonly scopes: ReadonlyArray<string>;
  readonly binding: IssueTrackerProjectBinding | undefined;
  readonly accounts: ReadonlyArray<IssueTrackerConnection>;
  readonly resolve?: M;
}): {
  readonly binding: IssueTrackerProjectBinding | null;
  readonly ask: { readonly title: string; readonly message: string } | null;
} | null {
  const { tracker, picked, scopes, accounts } = input;
  const resolve = input.resolve ?? mSource;
  if (scopes.length === 0 && picked.length === 0) return null;
  const binding = issueTrackerBindingFor(tracker, picked, scopes);
  const elsewhere =
    binding === null || picked.length > 0
      ? null
      : linkedElsewhere(tracker, input.binding, accounts);
  if (elsewhere === null) return { binding, ask: null };
  const to = trackerName(tracker, elsewhere === "unknown" ? tracker : elsewhere, resolve);
  if (elsewhere === "unknown") {
    return {
      binding,
      ask: {
        title: resolve(msg`Move ${{ project: input.project }} from another tracker to ${{ to }}?`),
        message: resolve(
          msg("Its tickets there stay, but the app and its workflows stop reading them."),
        ),
      },
    };
  }
  return {
    binding,
    ask: {
      title: resolve(
        msg`Move ${{ project: input.project }} from ${{ from: trackerName(elsewhere, tracker, resolve) }} to ${{ to }}?`,
      ),
      message:
        elsewhere.builtIn === true
          ? resolve(
              msg(
                "Its tickets stay on this server, but the app and its workflows stop reading them.",
              ),
            )
          : resolve(
              msg`Its ${{ tracker: elsewhere.displayName }} tickets stay in ${{ place: elsewhere.displayName }}, but the app and its workflows stop reading them.`,
            ),
    },
  };
}
