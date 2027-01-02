import {
  workflowAgentSummary,
  isOwnWorkflowAnswer,
  workflowAnswer,
  workflowWithdrawal,
  workflowOneLine,
  workflowRunNow,
  workflowStepTime,
  type WorkflowBeat,
  type WorkflowFeedRow,
  type WorkflowRunNode,
  workflowFailureCause,
  workflowRunDetail,
  workflowBeatText,
  workflowFeedBeats,
  workflowFeedHeadings,
  workflowSectionText,
  workflowStepText,
  workflowTogetherName,
  type WorkflowFeedSection,
} from "@t3tools/client-runtime/workflows";
import type { WorkflowQuestion } from "@t3tools/contracts/workflow";
import { useGT, useMessages, plural, part as gtPart } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";
import Svg, { Circle, Path } from "react-native-svg";
import { useResolveClassNames } from "uniwind";
import { AppText as Text } from "../../components/ui/AppText";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { readableWorkflowStepName } from "@t3tools/contracts/workflow";
import { Fragment } from "react";
import { SymbolView } from "../../components/ui/AppSymbol";

type StepTone = "working" | "input" | "quiet" | "done" | "failed" | "ended";

// The rail's centre is 10pt in; a row is at least 36pt tall with its mark centred 18pt down. A
// fork's steps are rows of at least 32pt whose dots sit 39pt in and 16pt down, so the branch can be
// drawn without measuring.
const ROW = 36;
const SUB_ROW = 32;

interface Palette {
  readonly working: string;
  readonly input: string;
  readonly muted: string;
  readonly failed: string;
  readonly rail: string;
  readonly screen: string;
}

const colorOf = (
  style: ReturnType<typeof useResolveClassNames>,
  key: "color" | "backgroundColor",
) => String((StyleSheet.flatten(style) as Record<string, unknown>)[key] ?? "transparent");

/** The theme's colours for what is drawn rather than styled: marks and the branch. */
function usePalette(): Palette {
  return {
    working: colorOf(useResolveClassNames("text-primary"), "color"),
    input: colorOf(useResolveClassNames("text-warning-foreground"), "color"),
    muted: colorOf(useResolveClassNames("text-foreground-muted"), "color"),
    failed: colorOf(useResolveClassNames("text-danger-foreground"), "color"),
    rail: colorOf(useResolveClassNames("bg-border"), "backgroundColor"),
    screen: colorOf(useResolveClassNames("bg-screen"), "backgroundColor"),
  };
}

/** A step's place on the rail: a ring, filled while it works, ticked when it is done. */
function StepMark(props: { readonly tone: StepTone; readonly palette: Palette }) {
  const { tone, palette } = props;
  const ring =
    tone === "working"
      ? palette.working
      : tone === "input"
        ? palette.input
        : tone === "failed"
          ? palette.failed
          : palette.muted;
  return (
    <Svg width={20} height={20} viewBox="0 0 20 20">
      {/* Keyed by state: react-native-svg keeps a dash pattern once the prop is removed. */}
      <Circle
        key={tone}
        cx={10}
        cy={10}
        r={8.2}
        fill={palette.screen}
        stroke={ring}
        strokeOpacity={tone === "done" || tone === "quiet" || tone === "ended" ? 0.5 : 1}
        strokeWidth={1.6}
        strokeDasharray={tone === "input" ? "2.6 2.2" : undefined}
      />
      {tone === "working" || tone === "input" || tone === "quiet" ? (
        <Circle cx={10} cy={10} r={3.4} fill={ring} fillOpacity={tone === "quiet" ? 0.6 : 1} />
      ) : tone === "done" ? (
        <Path
          d="M6.3 10.3l2.5 2.4 4.9-5"
          fill="none"
          stroke={palette.muted}
          strokeWidth={1.8}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : tone === "failed" ? (
        <Path
          d="M10 6.2v4.6M10 13.6v.1"
          fill="none"
          stroke={palette.failed}
          strokeWidth={1.8}
          strokeLinecap="round"
        />
      ) : (
        <Path d="M6.6 10h6.8" fill="none" stroke={palette.muted} strokeWidth={1.6} />
      )}
    </Svg>
  );
}

/** A fork's step: a small dot on the branch, filled while it works or once it is done. */
function StepDot(props: { readonly tone: StepTone; readonly palette: Palette }) {
  const { tone, palette } = props;
  const color =
    tone === "working"
      ? palette.working
      : tone === "input"
        ? palette.input
        : tone === "failed"
          ? palette.failed
          : palette.muted;
  const filled = tone !== "quiet";
  return (
    <Svg width={10} height={10} viewBox="0 0 10 10">
      <Circle
        cx={5}
        cy={5}
        r={4}
        fill={filled ? color : palette.screen}
        fillOpacity={tone === "done" ? 0.45 : 1}
        stroke={color}
        strokeOpacity={tone === "done" ? 0 : 1}
        strokeWidth={2}
      />
    </Svg>
  );
}

const VERB_TONE = {
  working: "text-primary-text",
  input: "text-warning-foreground",
  quiet: "text-foreground-muted",
} as const;

/** One line of the run: its mark, its name and what came of it, what it is doing, its time. */
function TimelineRow(props: {
  readonly tone: StepTone;
  readonly palette: Palette;
  readonly name: string;
  readonly aside: string | null;
  readonly asideFailed?: boolean;
  readonly verb: string | null;
  readonly verbTone?: keyof typeof VERB_TONE;
  readonly time: string | null;
  readonly sub?: boolean;
  readonly onPress?: () => void;
}) {
  const live = props.tone === "working" || props.tone === "input";
  const label = [props.name, props.verb ?? props.aside ?? "", props.time ?? ""]
    .filter((part) => part !== "")
    .join(", ");
  const body = (
    <>
      {props.sub === true ? (
        <View style={styles.dotSlot}>
          <StepDot tone={props.tone} palette={props.palette} />
        </View>
      ) : (
        <StepMark tone={props.tone} palette={props.palette} />
      )}
      {/* The name is never cut: it wraps, and what came of it goes under a long one. */}
      <View className="min-w-0 flex-1 flex-row flex-wrap items-baseline gap-x-2">
        <Text
          className={cn(
            "max-w-full text-sm",
            live ? "font-t3-medium text-foreground" : "text-foreground-secondary",
          )}
        >
          {props.name}
        </Text>
        {props.aside === null ? null : (
          <Text
            numberOfLines={1}
            className={cn(
              "min-w-0 shrink grow basis-[38%] text-xs",
              props.asideFailed === true ? "text-danger-foreground" : "text-foreground-muted",
            )}
          >
            {props.aside}
          </Text>
        )}
      </View>
      {props.verb === null ? null : (
        <Text className={cn("text-xs leading-5", VERB_TONE[props.verbTone ?? "working"])}>
          {props.verb}
        </Text>
      )}
      {props.time === null ? null : (
        <Text className="min-w-10 text-right text-xs leading-5 text-foreground-muted tabular-nums">
          {props.time}
        </Text>
      )}
    </>
  );
  // The mark stays level with the first line, where the rail meets it.
  const minHeight = props.sub === true ? SUB_ROW : ROW;
  const rowStyle = { minHeight, paddingVertical: (minHeight - 20) / 2 };
  return props.onPress === undefined ? (
    <View className="flex-row items-start gap-2.5" style={rowStyle}>
      {body}
    </View>
  ) : (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={props.onPress}
      className="flex-row items-start gap-2.5 active:opacity-60"
      style={rowStyle}
    >
      {body}
    </Pressable>
  );
}

/** A part of the run as one line, with what it is doing under its name. A tap opens its steps. */
function SectionRow(props: {
  readonly section: WorkflowFeedSection;
  readonly open: boolean;
  readonly palette: Palette;
  readonly onPress: () => void;
}) {
  const { section } = props;
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const { name, under } = workflowSectionText(section, m);
  const asks = section.state === "asks";
  const live = asks || section.state === "working";
  const verb = asks
    ? gt({ context: "workflow run status: it waits on a person" })`Needs you`
    : null;
  // The page's clock ticks by the minute, so a time under way shows from its first full one.
  const took = section.endMs - section.startMs;
  const time = live && took < 60_000 ? null : workflowStepTime(took, m, locale);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: props.open }}
      accessibilityLabel={[name, under, verb, time].filter((part) => part !== null).join(", ")}
      onPress={props.onPress}
      className="flex-row items-start gap-2.5 active:opacity-60"
      style={{ minHeight: ROW, paddingVertical: (ROW - 20) / 2 }}
    >
      <StepMark tone={asks ? "input" : section.state} palette={props.palette} />
      {/* Both lines wrap: folded, this row is all there is to read of its steps. */}
      <View className="min-w-0 flex-1">
        <Text
          className={cn(
            "text-sm",
            live ? "font-t3-medium text-foreground" : "text-foreground-secondary",
          )}
        >
          {name}
        </Text>
        {under === null ? null : (
          <Text
            className={cn(
              "text-xs",
              section.state === "failed" ? "text-danger-foreground" : "text-foreground-muted",
            )}
          >
            {under}
          </Text>
        )}
      </View>
      {verb === null ? null : <Text className={cn("text-xs", VERB_TONE.input)}>{verb}</Text>}
      <Text className="min-w-10 text-right text-xs text-foreground-muted tabular-nums">
        {time ?? ""}
      </Text>
      <View className="h-5 justify-center">
        <SymbolView
          name={props.open ? "chevron.down" : "chevron.right"}
          size={12}
          tintColorClassName="accent-icon-muted"
        />
      </View>
    </Pressable>
  );
}

/** The rail beside a row: from the row above to its mark, and on unless the row is last. */
function Rail(props: { readonly first: boolean; readonly last: boolean }) {
  if (props.first && props.last) return null;
  return (
    <View
      pointerEvents="none"
      className="absolute w-0.5 bg-border"
      style={{
        left: 9,
        top: props.first ? ROW / 2 : 0,
        ...(props.last ? { height: props.first ? 0 : ROW / 2 } : { bottom: 0 }),
      }}
    />
  );
}

/** Where a fork leaves the rail above its first step, and where it rejoins below its last. */
function BranchOut(props: { readonly palette: Palette }) {
  return (
    <Svg
      pointerEvents="none"
      width={32}
      height={24}
      viewBox="0 0 32 24"
      style={[styles.absolute, { left: 9, top: SUB_ROW / 2 - 24 }]}
    >
      <Path
        d="M1 0V3Q1 10 8 10H23Q30 10 30 17V24"
        fill="none"
        stroke={props.palette.rail}
        strokeWidth={2}
      />
    </Svg>
  );
}

function BranchBack(props: { readonly palette: Palette }) {
  return (
    <>
      <Svg
        pointerEvents="none"
        width={32}
        height={16}
        viewBox="0 0 32 16"
        style={[styles.absolute, { left: 9, top: SUB_ROW / 2 }]}
      >
        <Path
          d="M30 0Q30 8 23 8H8Q1 8 1 15V16"
          fill="none"
          stroke={props.palette.rail}
          strokeWidth={2}
        />
      </Svg>
      <View
        pointerEvents="none"
        className="absolute w-0.5 bg-border"
        style={{ left: 9, top: SUB_ROW, bottom: 0 }}
      />
    </>
  );
}

const styles = StyleSheet.create({
  absolute: { position: "absolute" },
  // The dot's slot puts its centre on the branch, 39pt in.
  dotSlot: {
    width: 20,
    height: 20,
    marginLeft: 29,
    alignItems: "center",
    justifyContent: "center",
  },
});

/** A heading over the steps of one group, such as a review round, on the rail. */
function GroupHeading(props: { readonly title: string }) {
  return (
    <View className="justify-end pb-0.5 ps-7" style={{ height: 28 }}>
      <Text numberOfLines={1} className="font-t3-medium text-xs text-foreground-muted">
        {props.title}
      </Text>
    </View>
  );
}

interface TimelineItem {
  readonly key: string;
  readonly startMs: number;
  /** Its steps hang off a branch, which carries the rail past them. */
  readonly branch?: boolean;
  readonly body: ReactNode;
}

/** Rows on one rail, which goes on past the last one while more may come. */
const TimelineItems = (props: {
  readonly items: ReadonlyArray<TimelineItem>;
  readonly live: boolean;
  readonly openedAtMs: number;
}) =>
  props.items.map((item, index) => (
    <Animated.View
      key={item.key}
      entering={item.startMs > props.openedAtMs ? FadeIn.duration(180) : undefined}
    >
      <Rail
        first={index === 0}
        last={item.branch === true || (index === props.items.length - 1 && !props.live)}
      />
      {item.body}
    </Animated.View>
  ));

/**
 * The run as it went, one line per step that took time or involved someone, read top to bottom,
 * in its workflow's words. A tap opens the step. A question is answered right under the step that
 * asks it.
 */
export function WorkflowTimeline(props: {
  readonly rows: ReadonlyArray<WorkflowFeedRow>;
  readonly node: WorkflowRunNode;
  /** This device's session on the run's environment: an answer it gave reads as yours. */
  readonly sessionId: string | null;
  /** The question a step waits on a person for. */
  readonly question: (beat: WorkflowBeat) => WorkflowQuestion | null;
  readonly loose: ReadonlyArray<WorkflowQuestion>;
  /** `stepNamed` under its step's own row when that says the step in its words: not among all. */
  readonly renderQuestion: (question: WorkflowQuestion, stepNamed: boolean) => ReactNode;
  readonly pausedAt: WorkflowBeat | null;
  readonly pause: ReactNode;
  readonly onOpenStep: (step: string) => void;
  /** The names of the sections that are open. */
  readonly opened: ReadonlySet<string>;
  readonly onFold: (section: string) => void;
  /** When the run was opened here: steps that start after it arrive with a short fade. */
  readonly openedAtMs: number;
}) {
  const { node } = props;
  const { run } = node;
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const nowMs = useNowMinuteMs(props.node.run.endedAt === null);
  const palette = usePalette();
  const asks = (beat: WorkflowBeat) =>
    beat.status === "running" && (beat.kind === "ask" || props.question(beat) !== null);

  const toneOf = (beat: WorkflowBeat): StepTone =>
    beat.status === "failed"
      ? "failed"
      : asks(beat)
        ? "input"
        : beat.status === "running"
          ? beat.kind === "sleep" || beat.kind === "wait" || beat.kind === "queue"
            ? "quiet"
            : "working"
          : "done";
  const verbOf = (beat: WorkflowBeat): string | null => {
    if (beat.status !== "running") return null;
    if (asks(beat))
      return props.question(beat) === null
        ? null
        : gt({ context: "workflow run status: it waits on a person" })`Needs you`;
    switch (beat.kind) {
      case "agent":
        return gt`working`;
      case "sleep":
        return gt`sleeping`;
      case "wait":
        return gt`waiting`;
      case "queue":
        return beat.ahead === undefined || beat.ahead === 0
          ? gt({ context: "a workflow step waits for a free place" })`queued, next in line`
          : gt`${plural(
              { count: beat.ahead },
              {
                one: gtPart`queued, ${{ count: beat.ahead }} ahead`,
                other: gtPart`queued, ${{ count: beat.ahead }} ahead`,
              },
            )}`;
      default:
        return gt`under way`;
    }
  };
  const asideOf = (beat: WorkflowBeat): string | null => {
    if (beat.status === "failed") {
      return workflowFailureCause(beat.detail, m) ?? workflowOneLine(beat.detail ?? gt`failed`);
    }
    if (beat.status === "running") return null;
    switch (beat.kind) {
      case "agent": {
        // An outcome already says what came of it; what the agent said is a tap away.
        if (beat.outcome !== null) return null;
        const said = workflowAgentSummary(beat).said;
        return said === null ? null : workflowOneLine(said);
      }
      case "ask": {
        const answer = workflowAnswer(beat.result);
        if (answer !== null)
          return isOwnWorkflowAnswer(answer, props.sessionId)
            ? gt`You answered ${{ choice: answer.choice }}`
            : answer.answeredBy === null
              ? gt`Answered ${{ choice: answer.choice }}`
              : gt`${{ who: answer.answeredBy }} answered ${{ choice: answer.choice }}`;
        const withdrawal = workflowWithdrawal(beat.result);
        return withdrawal === null
          ? gt`nobody answered`
          : gt`withdrawn by ${{ by: withdrawal.by }}`;
      }
      case "run": {
        const child = node.children.find(
          (candidate) => candidate.run.runId === beat.childRun?.runId,
        );
        return child === undefined ? null : workflowRunNow(child, m, { locale, nowMs });
      }
      default:
        return null;
    }
  };
  // The page has no ticking clock, so a step under way shows no time.
  const timeOf = (beat: WorkflowBeat) =>
    beat.status === "running" ? null : workflowStepTime(beat.endMs - beat.startMs, m, locale);
  const beatRow = (beat: WorkflowBeat, sub = false) => (
    <TimelineRow
      tone={toneOf(beat)}
      palette={palette}
      name={workflowBeatText(beat)}
      aside={asideOf(beat)}
      asideFailed={beat.status === "failed"}
      verb={verbOf(beat)}
      verbTone={
        asks(beat)
          ? "input"
          : beat.kind === "sleep" || beat.kind === "wait" || beat.kind === "queue"
            ? "quiet"
            : "working"
      }
      time={timeOf(beat)}
      sub={sub}
      onPress={() => props.onOpenStep(beat.name)}
    />
  );
  const under = (beat: WorkflowBeat) => {
    const asked = props.question(beat);
    return (
      <>
        {asked === null ? null : (
          <View className="mt-1 mb-2 ms-8">{props.renderQuestion(asked, true)}</View>
        )}
        {beat === props.pausedAt ? <View className="mt-1 mb-2 ms-8">{props.pause}</View> : null}
      </>
    );
  };

  const items: TimelineItem[] = [];
  const headings = workflowFeedHeadings(props.rows);
  /** What waits for these steps to end, such as the next reviewer. */
  const addWaiting = (items: Array<TimelineItem>, beats: ReadonlyArray<WorkflowBeat>) => {
    for (const beat of beats) {
      for (const one of beat.waiting) {
        items.push({
          key: `waiting:${one.title}`,
          startMs: beat.startMs,
          body: (
            <TimelineRow
              tone="quiet"
              palette={palette}
              name={one.title}
              aside={null}
              verb={one.note}
              verbTone="quiet"
              time={null}
            />
          ),
        });
      }
    }
  };
  const addRow = (items: TimelineItem[], row: WorkflowFeedRow) => {
    const heading = headings.get(row);
    if (heading !== undefined) {
      const first = row.kind === "together" ? row.beats[0] : row.kind === "quick" ? null : row;
      items.push({
        key: `heading:${first?.name ?? heading}`,
        startMs: row.kind === "together" ? (row.beats[0]?.startMs ?? 0) : row.startMs,
        body: <GroupHeading title={heading} />,
      });
    }
    if (row.kind === "quick") {
      const names = row.steps.map((step) => step.name);
      const labels = row.steps.map((step) => workflowStepText(step, m));
      items.push({
        key: names[0] ?? "quick",
        startMs: row.startMs,
        body: (
          <TimelineRow
            tone="done"
            palette={palette}
            name={
              labels.length <= 2
                ? labels.join(" · ")
                : gt`${{ names: labels.slice(0, 2).join(" · ") }} and ${{ count: labels.length - 2 }} more`
            }
            aside={null}
            verb={null}
            time={workflowStepTime(Math.max(0, row.endMs - row.startMs), m, locale)}
            onPress={() => props.onOpenStep(names[0] ?? "")}
          />
        ),
      });
      return;
    }
    if (row.kind === "section") {
      const open = props.opened.has(row.name);
      const inside: TimelineItem[] = [];
      if (open) for (const each of row.rows) addRow(inside, each);
      items.push({
        key: `section:${row.name}`,
        startMs: row.startMs,
        body: (
          <>
            <SectionRow
              section={row}
              open={open}
              palette={palette}
              onPress={() => props.onFold(row.name)}
            />
            {open ? (
              <View className="ms-5">
                <TimelineItems items={inside} live={false} openedAtMs={props.openedAtMs} />
              </View>
            ) : (
              // What waits on a person is never only inside the fold.
              workflowFeedBeats([row]).map((beat) => (
                <Fragment key={beat.name}>{under(beat)}</Fragment>
              ))
            )}
          </>
        ),
      });
      return;
    }
    if (row.kind === "together") {
      const running = row.beats.filter((beat) => beat.status === "running").length;
      const working = row.beats.some(
        (beat) =>
          beat.status === "running" &&
          beat.kind !== "sleep" &&
          beat.kind !== "wait" &&
          beat.kind !== "queue",
      );
      const startMs = Math.min(...row.beats.map((beat) => beat.startMs));
      const endMs = Math.max(...row.beats.map((beat) => beat.endMs));
      items.push({
        key: row.beats[0]?.name ?? "together",
        startMs,
        branch: true,
        body: (
          <>
            <View>
              {/* From the fork's mark down to its branch, however many lines its name takes. */}
              <View
                pointerEvents="none"
                className="absolute w-0.5 bg-border"
                style={{ left: 9, top: ROW / 2 + 10, bottom: 24 - SUB_ROW / 2 }}
              />
              <TimelineRow
                tone={
                  row.beats.some(asks)
                    ? "input"
                    : working
                      ? "working"
                      : running > 0
                        ? "quiet"
                        : row.beats.some((beat) => beat.status === "failed")
                          ? "failed"
                          : "done"
                }
                palette={palette}
                name={workflowTogetherName(row.beats, m)}
                aside={null}
                verb={working ? gt`${{ count: running }} running` : null}
                time={running > 0 ? null : workflowStepTime(endMs - startMs, m, locale)}
              />
            </View>
            <View>
              <BranchOut palette={palette} />
              {row.beats.map((beat, index) => {
                const first = index === 0;
                const last = index === row.beats.length - 1;
                return (
                  <View key={beat.name}>
                    {first && last ? null : (
                      <View
                        pointerEvents="none"
                        className="absolute w-0.5 bg-border"
                        style={{
                          left: 38,
                          top: first ? SUB_ROW / 2 : 0,
                          ...(last ? { height: SUB_ROW / 2 } : { bottom: 0 }),
                        }}
                      />
                    )}
                    {last ? <BranchBack palette={palette} /> : null}
                    {beatRow(beat, true)}
                    {under(beat)}
                  </View>
                );
              })}
            </View>
          </>
        ),
      });
      addWaiting(items, row.beats);
      return;
    }
    items.push({
      key: row.name,
      startMs: row.startMs,
      body: (
        <>
          {beatRow(row)}
          {under(row)}
        </>
      ),
    });
    addWaiting(items, [row]);
  };
  for (const row of props.rows) addRow(items, row);
  for (const asked of props.loose) {
    items.push({
      key: asked.name,
      startMs: Date.parse(asked.askedAt),
      body: (
        <>
          <TimelineRow
            tone="input"
            palette={palette}
            name={readableWorkflowStepName(asked.name)}
            aside={null}
            verb={gt({ context: "workflow run status: it waits on a person" })`Needs you`}
            verbTone="input"
            time={null}
          />
          <View className="mt-1 mb-2 ms-8">{props.renderQuestion(asked, false)}</View>
        </>
      ),
    });
  }
  if (run.status === "paused" && props.pausedAt === null) {
    items.push({
      key: "pause",
      startMs: Date.parse(run.updatedAt),
      body: (
        <>
          <TimelineRow
            tone="failed"
            palette={palette}
            name={gt({ context: "workflow run status" })`Paused`}
            aside={null}
            verb={null}
            time={null}
          />
          <View className="mt-1 mb-2 ms-8">{props.pause}</View>
        </>
      ),
    });
  }
  const ended = run.endedAt !== null;
  // A finished run needs no closing row; one that stopped another way says how.
  if (ended && run.status !== "completed") {
    items.push({
      key: "end",
      startMs: Date.parse(run.endedAt),
      body: (
        <TimelineRow
          tone="ended"
          palette={palette}
          name={
            run.status === "stopped"
              ? gt({ context: "how a workflow run ended" })`Stopped`
              : run.status === "skipped"
                ? gt({ context: "how a workflow run ended" })`Skipped`
                : gt({ context: "how a workflow run ended" })`Cancelled`
          }
          aside={workflowRunDetail(run)}
          verb={null}
          time={null}
        />
      ),
    });
  }

  return (
    <View>
      <TimelineItems items={items} live={!ended} openedAtMs={props.openedAtMs} />
      {ended ? null : (
        <View
          pointerEvents="none"
          className="h-5 w-0 border-l-2 border-dashed border-border"
          style={{ marginLeft: 9 }}
        />
      )}
    </View>
  );
}
