import type { IssueState, IssueTrackerKind } from "@t3tools/contracts/issue";
import { openIssueStage } from "@t3tools/client-runtime/issue-presentation";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleIcon,
  CircleSlashIcon,
  TicketIcon,
  createLucideIcon,
} from "lucide-react";

import { cn } from "~/lib/utils";
import { JiraIcon, LinearIcon, type Icon } from "~/components/Icons";
import { getSourceControlPresentationForKind } from "~/sourceControlPresentation";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { PULL_REQUEST_STATE_PRESENTATION } from "../pullRequest/pullRequestIcons";
import { issueTrackerName } from "@t3tools/client-runtime/issue-list";

export const IssueGlyph = { issue: CircleDotIcon } as const;

const filledCircle = (name: string, filled: string) =>
  createLucideIcon(name, [
    ["path", { d: filled, fill: "currentColor", stroke: "none", key: "filled" }],
    ["circle", { cx: "12", cy: "12", r: "10", key: "ring" }],
  ]);

/** An open issue's ring fills as the work goes on. */
const OPEN_STAGE_ICONS = {
  backlog: CircleDashedIcon,
  todo: CircleIcon,
  started: filledCircle("circle-half-filled", "M12 2a10 10 0 0 1 0 20z"),
  review: filledCircle("circle-mostly-filled", "M12 12V2a10 10 0 1 1-10 10z"),
} as const;

/** Mark per standalone tracker kind; one missing here wears a ticket. */
const STANDALONE_TRACKER_ICONS: Partial<Record<string, Icon>> = {
  linear: LinearIcon,
  jira: JiraIcon,
};

/** A git host's tracker wears the host's own icon and name; a standalone tracker wears its kind. */
export function issueTrackerPresentation(tracker: IssueTrackerKind | string) {
  if (sourceControlClients.find(tracker) !== undefined) {
    return getSourceControlPresentationForKind(tracker);
  }
  return {
    providerName: issueTrackerName(tracker),
    Icon: STANDALONE_TRACKER_ICONS[tracker] ?? TicketIcon,
  };
}

/**
 * Where the app opens a linked pull request, or null when only its address can show it. A git
 * host's tracker shares its own host; a standalone tracker's issue host is the tracker, so the
 * pull request opens on the git host its address names, when that is the project's own.
 */
export function linkedPullRequestTarget(
  tracker: IssueTrackerKind | string,
  issueHost: string | undefined,
  url: string,
  projectRepository: string | undefined,
): { readonly host?: string } | null {
  if (sourceControlClients.find(tracker) !== undefined) {
    return issueHost === undefined ? {} : { host: issueHost };
  }
  const host = sourceControlClients.parseChangeRequestUrl(url)?.link.host;
  const projectHost = projectRepository?.split("/")[0]?.toLowerCase();
  return host !== undefined && host === projectHost ? { host } : null;
}

/**
 * Open and completed borrow the ink the pull-request states use for open and merged, so green
 * and violet mean the same thing on both pages; closed any other way than completed wears a
 * draft's grey, because work that stopped must not look like work that finished. The tracker's own state name is the label,
 * so a workflow tracker's "In Review" reads as itself.
 */
export function issueStatePresentation(state: IssueState) {
  if (state.category === "open") {
    const stage = openIssueStage(state);
    return {
      ...PULL_REQUEST_STATE_PRESENTATION.open,
      label: state.name,
      Icon: stage === null ? CircleDotIcon : OPEN_STAGE_ICONS[stage],
    };
  }
  if (state.closeReason !== undefined && state.closeReason !== "completed") {
    return {
      ...PULL_REQUEST_STATE_PRESENTATION.draft,
      label: state.name,
      Icon: CircleSlashIcon,
    };
  }
  return {
    ...PULL_REQUEST_STATE_PRESENTATION.merged,
    label: state.name,
    Icon: CircleCheckIcon,
  };
}

export function IssueStateGlyph({ state, className }: { state: IssueState; className?: string }) {
  const presentation = issueStatePresentation(state);
  return (
    <Tooltip>
      {/* The list row is itself a button, so the trigger stays a span. */}
      <TooltipTrigger render={<span className="inline-flex shrink-0" />}>
        <presentation.Icon
          role="img"
          aria-label={presentation.label}
          className={cn("size-4 shrink-0", presentation.toneClassName, className)}
        />
      </TooltipTrigger>
      <TooltipPopup>{presentation.label}</TooltipPopup>
    </Tooltip>
  );
}
