import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";
import {
  HostCredentialSettings,
  readSourceControlHostSettings,
  type SourceControlAppSignIn,
  type SourceControlDefinition,
} from "@t3tools/source-control-core/shared/definition";
import { PullRequestUnavailableError } from "@t3tools/contracts/pullRequest";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type {
  SourceControlAppAccessInput,
  SourceControlProviderDiscoveryItem,
  SourceControlProviderKind,
} from "@t3tools/contracts/sourceControl";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mSource, msg, type M } from "gt-i18n";

import { sourceControlInstallHintText } from "./contractLabels.ts";

export {
  isMonochromeSourceControlIcon,
  UNKNOWN_SOURCE_CONTROL_CLIENT,
  type ChangeRequestLink,
  type ChangeRequestTerminology,
  hostAccountsFor,
  type HostAccountChoice,
  type HostCredentialSettings,
  type ParsedChangeRequestUrl,
  type ReferenceAutolink,
  type SourceControlAppSignIn,
  type SourceControlDefinition,
  type SourceControlHostCredentials,
  type SourceControlIcon,
} from "@t3tools/source-control-core/shared/definition";

export const sourceControlClients = builtInSourceControlDefinitions;

const isPullRequestUnavailable = Schema.is(PullRequestUnavailableError);

export function pullRequestAuthenticationSettingsProvider(
  failure: unknown,
): SourceControlProviderKind | undefined {
  if (
    !isPullRequestUnavailable(failure) ||
    failure.reason !== "cli-unauthenticated" ||
    (failure.provider !== "bitbucket" && failure.provider !== "bitbucket-data-center")
  ) {
    return undefined;
  }
  return failure.provider;
}

/** The saved per-hostname accounts and tokens of a host whose definition has `credentials`. */
export function readHostCredentialSettings(
  settings: Pick<ServerSettings, "sourceControlHosts">,
  kind: string,
): HostCredentialSettings {
  return readSourceControlHostSettings(HostCredentialSettings, settings.sourceControlHosts[kind]);
}

/** A host's change request term where it opens a sentence: "Merge request merged". */
export function capitalizeTerm(term: string): string {
  return term.charAt(0).toUpperCase() + term.slice(1);
}

/** The repository a remote names, when its host has an app sign-in that could reach it. */
export function appSignInTargetForRemote(remoteUrl: string): {
  readonly definition: SourceControlDefinition;
  readonly appSignIn: SourceControlAppSignIn;
  readonly input: SourceControlAppAccessInput;
} | null {
  const parsed = parseGitRemoteRepository(remoteUrl);
  const provider = sourceControlClients.recognizeRemote(remoteUrl);
  const definition = provider ? sourceControlClients.find(provider.kind) : undefined;
  const appSignIn = definition?.credentials?.appSignIn;
  if (parsed === null || definition === undefined || appSignIn === undefined) return null;
  if (!appSignIn.hosts.includes(parsed.host)) return null;
  // The parser lowercases; keep the remote's own casing for display when it names the same path.
  const asWritten = remoteUrl
    .trim()
    .replace(/\.git\/?$/i, "")
    .split(/[/:]/)
    .slice(-2)
    .join("/");
  const repository = asWritten.toLowerCase() === parsed.path ? asWritten : parsed.path;
  return {
    definition,
    appSignIn,
    input: { provider: definition.kind, host: parsed.host, repository },
  };
}

export const sourceControlProviderReady = (item: SourceControlProviderDiscoveryItem) =>
  item.status === "available" && item.auth.status === "authenticated";

/** The number alone: `gh version 2.45.0 (2025-07-18)` reads as `2.45.0`. */
export function sourceControlToolVersion(item: {
  readonly version: Option.Option<string>;
}): string | null {
  const version = Option.getOrNull(item.version);
  return version?.match(/\d+(?:\.\d+)+/)?.[0] ?? version;
}

/** One short line on how a host stands on a server. `sourceControlHostSetup` says what to do. */
export function sourceControlHostStatus(
  item: SourceControlProviderDiscoveryItem,
  resolve: M = mSource,
): string {
  if (item.status !== "available") return resolve(msg("Not set up on this server"));
  const { auth } = item;
  if (auth.status === "authenticated") {
    const account = Option.getOrNull(auth.account);
    return account ? resolve(msg`Signed in as ${{ account }}`) : resolve(msg("Signed in"));
  }
  if (auth.status !== "unauthenticated") return resolve(msg("Couldn't check the sign-in"));
  return auth.accounts?.some((entry) => entry.authenticated)
    ? resolve(msg`Every ${{ provider: item.label }} host is turned off.`)
    : resolve(msg("Not signed in"));
}

/** What an opened host says about setting it up, or what the server adds about its sign-in. */
export function sourceControlHostSetup(
  item: SourceControlProviderDiscoveryItem,
  resolve: M = mSource,
): string | null {
  const installHint = sourceControlInstallHintText(item.installHint, resolve).replaceAll("`", "");
  if (item.status !== "available") return installHint;
  const { auth } = item;
  const detail = Option.getOrNull(auth.detail);
  if (auth.status === "authenticated") return detail;
  if (auth.status !== "unauthenticated") return detail ?? installHint;
  if (!item.executable) return installHint;
  if (auth.accounts?.some((entry) => entry.authenticated)) return detail;
  return sourceControlClients.find(item.kind)?.credentials
    ? resolve(
        msg`Sign in with the ${{ tool: item.executable }} tool on the server's computer, or save a token here.`,
      )
    : resolve(msg`Sign in with the ${{ tool: item.executable }} tool on the server's computer.`);
}

export type SourceControlHostSettings = NonNullable<SourceControlDefinition["settings"]>;

/** The fields a host declares, in its own order, with what its schema says about each. */
export function sourceControlHostSettingsFields(settings: SourceControlHostSettings) {
  const order = Schema.resolveAnnotations(settings)?.providerSettingsFormSchema?.order ?? [];
  const position = (key: string) => (order.includes(key) ? order.indexOf(key) : order.length);
  return Object.keys(settings.fields)
    .sort((left, right) => position(left) - position(right))
    .flatMap((key) => {
      const field = settings.fields[key]!;
      const annotations = Schema.resolveAnnotationsKey(field) ?? Schema.resolveAnnotations(field);
      const form = annotations?.providerSettingsForm ?? {};
      if (form.hidden) return [];
      return [
        {
          key,
          label: typeof annotations?.title === "string" ? annotations.title : key,
          description:
            typeof annotations?.description === "string" ? annotations.description : undefined,
          placeholder: form.placeholder,
          secret: form.control === "password",
        },
      ];
    });
}
