import { RefreshIcon } from "~/components/ui/refresh-icon";
import { ChevronDownIcon } from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { type ComponentProps, useState, type ReactNode } from "react";
import { textDirection } from "../../textDirection";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type {
  SourceControlDiscoveryResult,
  SourceControlProviderDiscoveryItem,
  SourceControlProviderKind,
  VcsDiscoveryItem,
} from "@t3tools/contracts/sourceControl";
import type { VcsDriverKind } from "@t3tools/contracts/vcs";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { useSettingsScope } from "./SettingsScopeContext";
import { ProjectDefaultsSettings } from "./ProjectDefaultsSettings";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { cn } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Collapsible, CollapsibleContent } from "../ui/collapsible";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import { T, useGT, useMessages, Var } from "gt-react";
import type { MessageResolver } from "../../i18n/messages";

import { GitIcon, JujutsuIcon, type Icon } from "../Icons";
import { IssueTrackerSettings } from "./IssueTrackerSettings";
import { SourceControlHostSettings } from "./SourceControlHostSettings";
import { SourceControlAccountSettings } from "./SourceControlAccountSettings";
import { SourceControlAppSignInSettings } from "./SourceControlAppSignInSettings";
import { SourceControlTokenSettings } from "./SourceControlTokenSettings";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import { SourceControlWritingSettingsSection } from "./SourceControlWritingSettings";
import {
  SettingsPageContainer,
  SettingsSection,
  useSettingsSearchTarget,
  useSettingsSearchTargetId,
} from "./settingsLayout";
import { useSearchableSetting, sourceControlHostSettingsSearchId } from "./settingsSearch";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { sourceControlInstallHintText } from "@t3tools/client-runtime/contract-labels";
import { isSourceControlProviderOffered } from "@t3tools/client-runtime/operations/projects";
import { isSourceControlHostInUse, splitByUse } from "@t3tools/client-runtime/settings-in-use";
import {
  sourceControlClients,
  sourceControlHostSetup,
  sourceControlHostStatus,
  sourceControlToolVersion,
} from "@t3tools/client-runtime/source-control-clients";
import { sourceControlIcon } from "~/sourceControlPresentation";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const EMPTY_DISCOVERY_RESULT: SourceControlDiscoveryResult = {
  versionControlSystems: [],
  sourceControlProviders: [],
};

const VCS_ICONS: Partial<Record<VcsDriverKind, Icon>> = {
  git: GitIcon,
  jj: JujutsuIcon,
};

const SOURCE_CONTROL_SKELETON_ROWS = ["primary", "secondary"] as const;
function optionLabel(value: Option.Option<string>): string | null {
  return Option.getOrNull(value);
}

function isProviderDiscoveryItem(
  item: VcsDiscoveryItem | SourceControlProviderDiscoveryItem,
): item is SourceControlProviderDiscoveryItem {
  return "auth" in item;
}

function RedactedAccount(props: { readonly account: string | null }) {
  const gt = useGT();
  return (
    <RedactedSensitiveText
      value={props.account}
      ariaLabel={gt`Toggle source control account visibility`}
      revealTooltip={gt`Click to reveal account`}
      hideTooltip={gt`Click to hide account`}
    />
  );
}

function itemStatusDot(item: VcsDiscoveryItem | SourceControlProviderDiscoveryItem): string {
  if (isProviderDiscoveryItem(item)) {
    return item.status === "available" && item.auth.status === "authenticated"
      ? "bg-success"
      : "bg-muted-foreground/35";
  }
  if (item.status !== "available") return "bg-warning";
  return "bg-success";
}

function sourceControlItemIcon(
  item: VcsDiscoveryItem | SourceControlProviderDiscoveryItem,
): ReactNode {
  const host = isProviderDiscoveryItem(item) ? sourceControlClients.find(item.kind) : undefined;
  const Icon = isProviderDiscoveryItem(item)
    ? host && sourceControlIcon(host)
    : VCS_ICONS[item.kind];
  return Icon ? <Icon className="size-4.5 text-foreground/80" aria-hidden /> : null;
}

function SourceControlItemMark({
  item,
}: {
  readonly item: VcsDiscoveryItem | SourceControlProviderDiscoveryItem;
}) {
  const dotClassName = itemStatusDot(item);
  const icon = sourceControlItemIcon(item);

  if (!icon) {
    return <span className={cn("size-2 shrink-0 rounded-full", dotClassName)} aria-hidden />;
  }

  return (
    <span className="relative inline-flex size-5 shrink-0 items-center justify-center">
      {icon}
      <span
        className={cn(
          "pointer-events-none absolute -left-0.5 -top-0.5 size-2 rounded-full ring-2 ring-background",
          dotClassName,
        )}
        aria-hidden
      />
    </span>
  );
}

function itemSummary({
  item,
  resolve,
}: {
  readonly item: VcsDiscoveryItem | SourceControlProviderDiscoveryItem;
  readonly resolve: MessageResolver;
}) {
  if (isProviderDiscoveryItem(item)) {
    const account = optionLabel(item.auth.account);
    if (item.status !== "available" || item.auth.status !== "authenticated" || account === null) {
      return <span>{sourceControlHostStatus(item, resolve)}</span>;
    }
    return (
      <span>
        <T>
          Signed in as{" "}
          <Var>
            <RedactedAccount account={account} />
          </Var>
        </T>
      </span>
    );
  }
  const installHint = sourceControlInstallHintText(item.installHint, resolve);
  if (item.status !== "available") {
    return (
      <span>
        <T>
          Not available on this server: <Var>{installHint}</Var>
        </T>
      </span>
    );
  }

  return (
    <span>
      <T>Available</T>
    </span>
  );
}

function DiscoveryItemRow({
  item,
  onFocus,
  offered,
  children,
}: {
  readonly item: VcsDiscoveryItem | SourceControlProviderDiscoveryItem;
  readonly onFocus?: () => void;
  /** A provider's switch chooses whether the project pickers offer it; a VCS switch only reports. */
  readonly offered?: {
    readonly checked: boolean;
    readonly disabled: boolean;
    readonly onChange: (checked: boolean) => void;
  };
  readonly children?: ReactNode;
}) {
  const messages = useMessages();
  const gt = useGT();
  const version = sourceControlToolVersion(item);
  const [isExpanded, setIsExpanded] = useState(false);
  const hasDetails = children !== undefined;
  const searchTargetId = useSettingsSearchTargetId();
  const [seenSearchTargetId, setSeenSearchTargetId] = useState<string | null>(null);
  const searchId = sourceControlHostSettingsSearchId(item.kind);
  const targetRef = useSettingsSearchTarget<HTMLDivElement>(searchId);
  const targetsThisRow = searchTargetId === searchId;
  if (targetsThisRow && !isExpanded && seenSearchTargetId !== searchTargetId) {
    setIsExpanded(true);
  }
  if (seenSearchTargetId !== searchTargetId) setSeenSearchTargetId(searchTargetId);

  return (
    <div
      id={searchId}
      ref={targetRef}
      tabIndex={-1}
      onFocus={onFocus}
      className="outline-none first:rounded-t-xl last:rounded-b-xl transition-colors hover:bg-muted/20"
    >
      <div data-settings-scroll-target className="px-3 py-3 sm:px-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <SourceControlItemMark item={item} />
              <span className="truncate text-sm font-medium text-foreground">{item.label}</span>
              {version ? <code className="text-xs text-muted-foreground">{version}</code> : null}
            </div>
            <p className="flex min-w-0 flex-wrap items-center gap-x-1 text-xs leading-normal text-muted-foreground/80">
              {itemSummary({ item, resolve: messages })}
            </p>
          </div>
          <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
            {hasDetails ? (
              <Button
                size="icon-xs"
                variant="ghost-muted"
                onClick={() => setIsExpanded((open) => !open)}
                aria-expanded={isExpanded}
                aria-label={gt`Toggle ${{ label: item.label }} details`}
              >
                <ChevronDownIcon
                  className={cn("size-3.5 transition-transform", isExpanded && "rotate-180")}
                />
              </Button>
            ) : null}
            {offered ? (
              <SharedTooltipTrigger
                render={
                  <Switch
                    checked={offered.checked}
                    disabled={offered.disabled}
                    onCheckedChange={offered.onChange}
                    aria-label={gt`Offer ${{ label: item.label }} when adding or publishing a project`}
                  />
                }
                label={
                  <>
                    <T>Offer when adding or publishing a project</T>
                  </>
                }
              />
            ) : (
              <Switch
                checked={item.status === "available"}
                disabled
                aria-label={gt`${{ label: item.label }} availability`}
              />
            )}
          </div>
        </div>
      </div>

      {hasDetails ? (
        <Collapsible open={isExpanded} onOpenChange={setIsExpanded}>
          <CollapsibleContent>
            <div className="px-3 pb-4 pt-1 sm:px-4">{children}</div>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </div>
  );
}

/** The code hosts in use, then the rest behind "More code hosts". */
export function SourceControlHosts({
  hosts,
  settings,
  projectHosts,
  panel,
  onOffer,
  ...section
}: Pick<ComponentProps<typeof SettingsSection>, "id" | "title" | "headerAction"> & {
  readonly hosts: ReadonlyArray<SourceControlProviderDiscoveryItem>;
  readonly settings: ServerSettings | undefined;
  readonly projectHosts: ReadonlySet<string | undefined>;
  /** A host's own settings, where it has some. */
  readonly panel: (item: SourceControlProviderDiscoveryItem) => ReactNode;
  /** Absent when the switches can't be changed here. */
  readonly onOffer: ((kind: SourceControlProviderKind, offered: boolean) => void) | undefined;
}) {
  const messages = useMessages();
  const gt = useGT();
  // A host someone is changing keeps its place, or it would close and lose what they typed.
  const [placed, setPlaced] = useState<ReadonlyMap<SourceControlProviderKind, boolean>>(
    () => new Map(),
  );
  const byUse = splitByUse(
    hosts.filter((item) => placed.get(item.kind) !== false),
    (item) => isSourceControlHostInUse(item, settings, projectHosts),
  );
  const shown = hosts.filter((item) => placed.get(item.kind) ?? byUse.shown.includes(item));
  const more = hosts.filter((item) => !shown.includes(item));
  const row = (item: SourceControlProviderDiscoveryItem) => {
    const setup = sourceControlHostSetup(item, messages);
    const details = panel(item);
    return (
      <DiscoveryItemRow
        key={`provider:${item.kind}`}
        item={item}
        onFocus={() => {
          if (!placed.has(item.kind)) {
            setPlaced((current) => new Map(current).set(item.kind, shown.includes(item)));
          }
        }}
        offered={{
          checked: isSourceControlProviderOffered(
            settings?.offeredSourceControlProviders,
            item.kind,
          ),
          disabled: onOffer === undefined,
          onChange: (checked) => onOffer?.(item.kind, checked),
        }}
      >
        {setup === null && details === undefined ? undefined : (
          <div className="grid gap-4">
            {setup === null ? null : (
              <p className="text-xs leading-normal wrap-anywhere text-muted-foreground">{setup}</p>
            )}
            {details}
          </div>
        )}
      </DiscoveryItemRow>
    );
  };
  return (
    <>
      <SettingsSection {...section}>{shown.map(row)}</SettingsSection>
      {more.length > 0 ? (
        <FoldedSettingsSection
          id="more-code-hosts"
          title={gt`More code hosts`}
          summary={more.map((item) => item.label).join(", ")}
          opensFor={more.map((item) => sourceControlHostSettingsSearchId(item.kind))}
        >
          {more.map(row)}
        </FoldedSettingsSection>
      ) : null}
    </>
  );
}

function SourceControlSectionSkeleton({
  id,
  title,
  headerAction,
}: {
  readonly id?: string | undefined;
  readonly title: ReactNode;
  readonly headerAction?: ReactNode;
}) {
  return (
    <SettingsSection id={id} title={title} headerAction={headerAction}>
      {SOURCE_CONTROL_SKELETON_ROWS.map((row) => (
        <div key={row} className="first:rounded-t-xl last:rounded-b-xl px-3 py-3 sm:px-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex items-center gap-2">
                <span className="relative inline-flex size-5 shrink-0 items-center justify-center">
                  <Skeleton className="size-4.5" />
                  <Skeleton
                    shape="pill"
                    className="pointer-events-none absolute -left-0.5 -top-0.5 size-2"
                    aria-hidden
                  />
                </span>
                <Skeleton shape="pill" className="h-4 w-28" />
                <Skeleton shape="pill" className="h-5 w-14" />
              </div>
              <Skeleton shape="pill" className="h-3 w-full max-w-xs" />
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Skeleton className="size-7" />
              <Skeleton shape="pill" className="h-5 w-9" />
            </div>
          </div>
        </div>
      ))}
    </SettingsSection>
  );
}

function EmptySourceControlDiscovery({
  error,
  isPending,
  onScan,
}: {
  readonly error: string | null;
  readonly isPending: boolean;
  readonly onScan: () => void;
}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const hasError = error !== null;

  return (
    <SettingsSection id={searchableSetting("source-control").id} title={gt`Server environment`}>
      <Empty>
        <EmptyMedia variant="icon">
          <PullRequestGlyph.pullRequest />
        </EmptyMedia>
        <EmptyHeader>
          <EmptyTitle>
            {hasError ? gt`Could not scan the server environment` : gt`Nothing detected yet`}
          </EmptyTitle>
          <EmptyDescription>
            {hasError
              ? error
              : gt`Install Git on the server, add optional hosting integrations or credentials your workspace needs, then rescan.`}
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button size="sm" variant="outline" onClick={onScan} disabled={isPending}>
            <RefreshIcon size="sm" refreshing={isPending} />
            <T>Scan</T>
          </Button>
        </EmptyContent>
      </Empty>
    </SettingsSection>
  );
}

export function SourceControlSettingsPanel() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const messages = useMessages();
  const projects = useProjects();
  const { scope, environment, connectedEnvironments, configPending } = useSettingsScope();

  const environmentId =
    environment?.connection.phase === "connected" ? environment.environmentId : null;
  const aggregate = scope.environmentIds.length !== 1 && connectedEnvironments.length > 1;
  const environmentSuffix =
    aggregate && environment ? (
      <>
        {" · "}
        <span dir={textDirection(environment.label)}>{environment.label}</span>
      </>
    ) : null;
  const discovery = useEnvironmentQuery(
    environmentId === null
      ? null
      : sourceControlEnvironment.discovery({
          environmentId,
          input: {},
        }),
    messages,
  );
  const result = discovery.data ?? EMPTY_DISCOVERY_RESULT;
  const versionControlSystems = result.versionControlSystems.filter((item) => item.implemented);
  const hasVersionControlSystems = versionControlSystems.length > 0;
  const hasDiscoveryItems = hasVersionControlSystems || result.sourceControlProviders.length > 0;
  const isInitialScanPending = discovery.isPending && discovery.data === null;
  const handleScan = () => {
    discovery.refresh();
  };
  // A CLI login on the server host changes nothing the client reads, so returning to the window
  // asks again. Discovery runs every hosting CLI, too costly for a timer nobody asked for.
  useLiveRefresh(
    () => {
      if (!discovery.isPending) discovery.refresh();
    },
    {
      enabled: environmentId !== null,
      key: `source-control-discovery:${environmentId}`,
      intervalMs: null,
    },
  );
  const projectHosts = new Set(
    projects
      .filter((project) => project.environmentId === environmentId)
      .map((project) => project.repositoryIdentity?.provider),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "save source control providers",
  });
  const canUpdateSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const hostSettingsPanel = (item: SourceControlProviderDiscoveryItem) => {
    const definition = sourceControlClients.find(item.kind);
    if (!definition?.settings || environmentId === null) return undefined;
    const { credentials } = definition;
    if (credentials) {
      return (
        <div className="grid gap-6">
          {credentials.appSignIn && item.appSignIn === true ? (
            <SourceControlAppSignInSettings
              key={`sign-in-${environmentId}`}
              environmentId={environmentId}
              definition={definition}
              appSignIn={credentials.appSignIn}
              account={Option.getOrNull(item.auth.account)}
              onChanged={handleScan}
            />
          ) : null}
          {credentials.appSignIn && item.appSignIn === true ? (
            <div className="flex items-center gap-3 text-2xs text-muted-foreground">
              <span aria-hidden className="h-px flex-1 bg-border" />
              <T>Or use your own credentials</T>
              <span aria-hidden className="h-px flex-1 bg-border" />
            </div>
          ) : null}
          <SourceControlTokenSettings
            key={`token-${environmentId}`}
            environmentId={environmentId}
            definition={definition}
            credentials={credentials}
            onSaved={handleScan}
          />
          {item.status === "available" ? (
            <SourceControlAccountSettings
              key={environmentId}
              environmentId={environmentId}
              definition={definition}
              credentials={credentials}
              auth={item.auth}
              onSaved={handleScan}
            />
          ) : null}
        </div>
      );
    }
    return (
      <SourceControlHostSettings
        key={environmentId}
        environmentId={environmentId}
        definition={{ ...definition, settings: definition.settings }}
        onSaved={handleScan}
      />
    );
  };
  const scanButton = (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-xs"
          variant="ghost-muted"
          onClick={handleScan}
          disabled={discovery.isPending}
          aria-label={gt`Rescan server environment`}
        >
          <RefreshIcon refreshing={discovery.isPending} />
        </Button>
      }
      label={
        <>
          <T>Rescan Git and hosting integrations</T>
        </>
      }
    />
  );

  return (
    <SettingsPageContainer>
      <ProjectDefaultsSettings category="source-control" />
      {environmentId === null && !configPending ? (
        <SettingsSection id={searchableSetting("source-control").id} title={gt`Server environment`}>
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>
              Connect an environment to inspect its version control tools and hosting integrations.
            </T>
          </p>
        </SettingsSection>
      ) : environmentId === null || isInitialScanPending ? (
        <>
          <SourceControlSectionSkeleton
            id={environmentId === null ? searchableSetting("source-control").id : undefined}
            title={
              <>
                {gt`Version Control`}
                {environmentSuffix}
              </>
            }
            headerAction={environmentId === null ? undefined : scanButton}
          />
          <SourceControlSectionSkeleton title={gt`Source control providers`} />
        </>
      ) : hasDiscoveryItems ? (
        <>
          {hasVersionControlSystems ? (
            <SettingsSection
              id={searchableSetting("source-control").id}
              title={
                <>
                  {gt`Version Control`}
                  {environmentSuffix}
                </>
              }
              headerAction={scanButton}
            >
              {versionControlSystems.map((item) => (
                <DiscoveryItemRow key={`vcs:${item.kind}`} item={item} />
              ))}
            </SettingsSection>
          ) : null}

          {result.sourceControlProviders.length > 0 ? (
            <SourceControlHosts
              key={environmentId}
              id={hasVersionControlSystems ? undefined : searchableSetting("source-control").id}
              title={
                hasVersionControlSystems ? (
                  gt`Source control providers`
                ) : (
                  <>
                    {gt`Source control providers`}
                    {environmentSuffix}
                  </>
                )
              }
              headerAction={hasVersionControlSystems ? null : scanButton}
              hosts={result.sourceControlProviders}
              settings={environment?.serverConfig?.settings}
              projectHosts={projectHosts}
              panel={hostSettingsPanel}
              onOffer={
                canUpdateSettings && environmentId !== null
                  ? (kind, offered) =>
                      void updateSettings({
                        environmentId,
                        input: { patch: { offeredSourceControlProviders: { [kind]: offered } } },
                      })
                  : undefined
              }
            />
          ) : null}
        </>
      ) : (
        <EmptySourceControlDiscovery
          error={discovery.error}
          isPending={discovery.isPending}
          onScan={handleScan}
        />
      )}
      {environmentId === null ? null : (
        <IssueTrackerSettings key={environmentId} environmentId={environmentId} />
      )}

      <SourceControlWritingSettingsSection />
    </SettingsPageContainer>
  );
}
