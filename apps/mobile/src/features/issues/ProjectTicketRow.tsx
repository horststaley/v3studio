import { ticketRunNode, type TicketGroupView } from "@t3tools/client-runtime/state/project-tickets";
import { workflowRunState } from "@t3tools/client-runtime/workflows";
import type { IssueState } from "@t3tools/contracts/issue";
import type { ProjectTicket } from "@t3tools/contracts/projectTickets";
import { formatCount } from "@t3tools/shared/usageFormat";
import { useGT, useMessages } from "gt-react-native";
import { memo, type ReactNode } from "react";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { ListRowLabel } from "../pull-requests/PullRequestListRow";
import { WORKFLOW_TONE_CLASS } from "../workflows/WorkflowsScreen";
import { issueStatus } from "./issuePresentation";

/** A state's name and how many tickets it has; a tap folds or opens it. */
export function TicketGroupHeading(props: {
  readonly group: TicketGroupView;
  readonly onToggle: () => void;
}) {
  const { group } = props;
  const locale = useFormattingLocale();
  const status = issueStatus(group.state);
  const empty = group.count === 0 && group.more === null;
  const count = `${formatCount(group.count, locale)}${group.counted ? "" : "+"}`;
  return (
    <Pressable
      accessibilityRole={empty ? "header" : "button"}
      accessibilityLabel={`${status.label}, ${count}`}
      accessibilityState={empty ? undefined : { expanded: group.open }}
      disabled={empty}
      onPress={props.onToggle}
      className="min-h-12 flex-row items-center gap-2 px-4 pt-2 active:opacity-70"
    >
      <SymbolView name={status.icon} size={16} tintColorClassName={status.tint} />
      <Text
        className={cn(
          "shrink font-t3-medium text-base",
          empty ? "text-foreground-muted" : "text-foreground",
        )}
        numberOfLines={1}
      >
        {status.label}
      </Text>
      <Text className="text-sm text-foreground-muted tabular-nums">{count}</Text>
      <View className="flex-1" />
      {empty ? null : (
        <SymbolView
          name="chevron.down"
          size={12}
          tintColorClassName="accent-icon-muted"
          style={{ transform: [{ rotate: group.open ? "0deg" : "-90deg" }] }}
        />
      )}
    </Pressable>
  );
}

function RowChip(props: {
  readonly icon: AppSymbolName;
  readonly accessibilityLabel: string;
  /** Absent for a pull request this app cannot open. */
  readonly onPress: (() => void) | undefined;
  readonly children: ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole={props.onPress ? "button" : undefined}
      accessibilityLabel={props.accessibilityLabel}
      disabled={!props.onPress}
      hitSlop={6}
      onPress={props.onPress}
      className="min-h-8 flex-row items-center gap-1.5 rounded-lg bg-subtle px-2.5 active:opacity-70"
    >
      <SymbolView name={props.icon} size={13} tintColorClassName="accent-icon-muted" />
      {props.children}
    </Pressable>
  );
}

export const ProjectTicketRow = memo(function ProjectTicketRow(props: {
  readonly ticket: ProjectTicket;
  /** What the ticket can move to; empty when it cannot be moved from here. */
  readonly states: ReadonlyArray<IssueState>;
  readonly showsRun: boolean;
  readonly canOpenPullRequest: boolean;
  readonly onOpen: (ticket: ProjectTicket) => void;
  readonly onState: (ticket: ProjectTicket, state: string) => void;
  readonly onOpenRun: (runId: string) => void;
  readonly onOpenPullRequest: (ticket: ProjectTicket) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { ticket } = props;
  const { pullRequest } = ticket;
  const run = props.showsRun ? ticket.run : null;
  const status = issueStatus(ticket.state);
  const others = props.states.filter(({ name }) => name !== ticket.state.name);
  const glyph = <SymbolView name={status.icon} size={18} tintColorClassName={status.tint} />;
  const runState = run === null ? null : workflowRunState(ticketRunNode(run), m);
  return (
    <View className="flex-row">
      {others.length === 0 ? (
        <View className="w-12 items-center pt-3">{glyph}</View>
      ) : (
        <View className="self-start">
          <Menu
            title={gt`Issue state`}
            actions={others.map(({ name }) => ({ id: name, title: name }))}
            onPressAction={({ nativeEvent }) => props.onState(ticket, nativeEvent.event)}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Change the state of ${{ ticket: ticket.displayKey }}, now ${{ state: status.label }}`}
              className="h-12 w-12 items-center pt-3 active:opacity-70"
            >
              {glyph}
            </Pressable>
          </Menu>
        </View>
      )}
      <View className="min-w-0 flex-1 gap-1.5 border-b border-border-subtle py-2.5 pr-4">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={[
            ticket.displayKey,
            ticket.title,
            status.label,
            ...ticket.labels.map((label) => label.name),
          ].join(", ")}
          onPress={() => props.onOpen(ticket)}
          className="gap-1 active:opacity-70"
        >
          <View className="flex-row items-center gap-1.5">
            <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
              {ticket.displayKey}
            </Text>
            <Text className="text-2xs text-foreground-muted tabular-nums">
              <RelativeTime timestamp={ticket.updatedAt} />
            </Text>
          </View>
          <Text className="font-t3-medium text-base leading-5 text-foreground" numberOfLines={2}>
            {ticket.title}
          </Text>
          {ticket.labels.length === 0 ? null : (
            <View className="flex-row items-center gap-1">
              {ticket.labels.slice(0, 2).map((label) => (
                <ListRowLabel
                  key={label.name}
                  label={label}
                  textClassName="text-foreground-muted"
                />
              ))}
              {ticket.labels.length > 2 ? (
                <Text className="shrink-0 text-2xs text-foreground-muted">
                  +{ticket.labels.length - 2}
                </Text>
              ) : null}
            </View>
          )}
        </Pressable>
        {runState === null && pullRequest === null ? null : (
          <View className="flex-row flex-wrap gap-2">
            {run === null || runState === null ? null : (
              <RowChip
                icon="point.3.connected.trianglepath.dotted"
                accessibilityLabel={gt`Workflow run: ${{ run: run.title }}, ${{ state: runState.word }}`}
                onPress={() => props.onOpenRun(run.runId)}
              >
                <Text className={cn("font-t3-medium text-xs", WORKFLOW_TONE_CLASS[runState.tone])}>
                  {runState.word}
                </Text>
              </RowChip>
            )}
            {pullRequest === null ? null : (
              <RowChip
                icon={PullRequestGlyph.pullRequest}
                accessibilityLabel={gt`Pull request ${{ number: String(pullRequest.number) }} in ${{ repository: pullRequest.repository }}`}
                onPress={
                  props.canOpenPullRequest ? () => props.onOpenPullRequest(ticket) : undefined
                }
              >
                <Text className="font-t3-medium text-xs text-foreground-muted tabular-nums">
                  #{pullRequest.number}
                </Text>
              </RowChip>
            )}
          </View>
        )}
      </View>
    </View>
  );
});
