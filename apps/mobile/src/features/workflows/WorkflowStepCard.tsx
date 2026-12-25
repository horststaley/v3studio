import {
  buildWorkflowFeed,
  buildWorkflowTimeline,
  workflowRunChildren,
  workflowAgentSummary,
  isOwnWorkflowAnswer,
  workflowAnswer,
  workflowCommitUrl,
  workflowFailureCause,
  workflowShownResult,
  workflowStepDetails,
  workflowRunTitle,
  workflowLatestReplyId,
  workflowShortCommit,
  workflowStepCommits,
  workflowStepReferences,
  workflowWithdrawal,
  type WorkflowBeat,
  type WorkflowRunNode,
} from "@t3tools/client-runtime/workflows";
import { plainLine } from "@t3tools/shared/String";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ThreadId,
  type WorkflowRunDetail,
  type WorkflowRunReference,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { T, Var, useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { environmentThreadDetails } from "../../state/threads";
import { WorkflowStepPictures } from "./WorkflowStepPictures";
import { useWorkflowSubjectOpener, workflowSubjectLine } from "./WorkflowSubject";

export function reportFailure(title: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  Dialog.alert(title, String(squashAtomCommandFailure(result)));
}

/** Markdown's emphasis marks, which plain text would show as asterisks and backticks. */
export const plain = (text: string) => text.replace(/\*\*|__|`/g, "");

export function Card(props: { readonly tone?: "input" | "failed"; readonly children: ReactNode }) {
  return (
    <View
      className={cn(
        "gap-2 rounded-2xl border p-4",
        props.tone === "input"
          ? "border-warning-border bg-warning"
          : props.tone === "failed"
            ? "border-danger-border bg-danger/5"
            : "border-border bg-card",
      )}
    >
      {props.children}
    </View>
  );
}

export function Facts(props: {
  readonly facts: ReadonlyArray<{ readonly label: string; readonly value: string }>;
}) {
  if (props.facts.length === 0) return null;
  return (
    <View className="flex-row flex-wrap gap-1.5">
      {props.facts.map((fact) => (
        <View key={fact.label} className="max-w-full flex-row gap-1 rounded-md bg-subtle px-2 py-1">
          <Text className="text-xs text-foreground-muted">{fact.label}</Text>
          <Text className="shrink font-t3-medium text-xs text-foreground">{fact.value}</Text>
        </View>
      ))}
    </View>
  );
}

// A point past this many characters opens whole with a tap.
const POINT_FOLDED = 280;

/** Points under a line, such as findings and their answers: a long one opens whole with a tap. */
export function Points(props: { readonly points: ReadonlyArray<string> }) {
  if (props.points.length === 0) return null;
  return (
    <View className="gap-1">
      {props.points.map((point, index) => (
        // Points can repeat; their place keeps each its own.
        // oxlint-disable-next-line react/no-array-index-key
        <View key={index} className="flex-row gap-2">
          <Text className="text-sm text-foreground-muted">•</Text>
          <Point text={point} />
        </View>
      ))}
    </View>
  );
}

function Point(props: { readonly text: string }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  if (props.text.length <= POINT_FOLDED) {
    return <Text className="min-w-0 flex-1 text-sm text-foreground">{props.text}</Text>;
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      accessibilityHint={open ? gt`Shows less of it` : gt`Shows all of it`}
      className="min-w-0 flex-1 gap-0.5"
      onPress={() => setOpen(!open)}
    >
      <Text className="text-sm text-foreground" numberOfLines={open ? undefined : 2}>
        {props.text}
      </Text>
      <Text className="text-xs text-primary">{open ? gt`Show less` : gt`Show all`}</Text>
    </Pressable>
  );
}

/** A step's or a run's raw facts, behind "Show details", one name and value to a line. */
export function Details(props: {
  readonly lines: ReadonlyArray<{ readonly label: string | null; readonly value: string }>;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  if (props.lines.length === 0) return null;
  return (
    <View className="gap-1.5">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        className="self-start py-1 active:opacity-60"
        onPress={() => setOpen(!open)}
      >
        <Text className="text-xs text-foreground-muted underline">
          {open ? gt`Hide details` : gt`Show details`}
        </Text>
      </Pressable>
      {open
        ? props.lines.map((line) => (
            <View key={`${line.label}:${line.value}`} className="gap-0.5">
              {line.label === null ? null : (
                <Text className="text-xs text-foreground-muted">{line.label}</Text>
              )}
              <Text selectable className="text-sm text-foreground">
                {line.value}
              </Text>
            </View>
          ))
        : null}
    </View>
  );
}

// What an agent said last, as its sheet shows it while it works: a few lines of plain text.
const LATEST_SHOWN = 400;

const NO_ITEMS = Atom.make<ReadonlyArray<ThreadStructureVisibleTurnItem>>([]);
const NO_TEXT = Atom.make<string | null>(null);

/**
 * What the agent of a step under way said last, from its thread's own items, as the web reads
 * them: the thread list carries no message text. The items hold still while text streams; only
 * the latest message's text is read as it grows.
 */
function useLatestSaid(
  environmentId: EnvironmentId,
  thread: WorkflowBeat["thread"],
): string | null {
  const ref =
    thread === null
      ? null
      : scopeThreadRef(
          EnvironmentId.make(thread.environmentId ?? environmentId),
          ThreadId.make(thread.threadId),
        );
  const items = useAtomValue(
    ref === null ? NO_ITEMS : environmentThreadDetails.quietVisibleTurnItemsAtom(ref),
  );
  const latest = workflowLatestReplyId(items);
  const said = useAtomValue(
    ref === null || latest === null
      ? NO_TEXT
      : environmentThreadDetails.assistantMessageTextAtom(ref, latest),
  );
  const line = said === null ? "" : plainLine(plain(said), LATEST_SHOWN);
  return line === "" ? null : line;
}

/** Why a step failed: a known kind of failure in words first, with what the step said under it. */
export function FailureText({ detail }: { readonly detail: string }) {
  const m = useMessages();
  const cause = workflowFailureCause(detail, m);
  return cause === null ? (
    <Text className="text-sm text-danger-foreground">{detail}</Text>
  ) : (
    <View className="gap-0.5">
      <Text className="text-sm text-danger-foreground">{cause}</Text>
      <Text className="text-xs text-foreground-muted">{detail}</Text>
    </View>
  );
}

/**
 * All of one step, as its sheet shows it. While it runs: how long it has gone and what its agent
 * said last. Once done: what it came to, its points, and links to what it touched. Its result's
 * own fields show only behind "Show details".
 */
export function BeatCard(props: {
  readonly beat: WorkflowBeat;
  readonly environmentId: EnvironmentId;
  /** What the run touched, for the step's links. */
  readonly references: ReadonlyArray<WorkflowRunReference>;
  /** This device's session on the run's environment: an answer it gave reads as yours. */
  readonly sessionId: string | null;
  /** Null where this device cannot open the step's thread. */
  readonly onOpenThread: ((thread: NonNullable<WorkflowBeat["thread"]>) => void) | null;
  readonly onOpenRun: (runId: string) => void;
}) {
  const { beat } = props;
  const opener = props.onOpenThread;
  const thread = opener === null ? null : beat.thread;
  const child = beat.childRun;
  const summary = workflowAgentSummary(beat);
  // An agent's result is what it said; any other step's is the workflow's own value: one plain
  // line when it is words, and its fields only behind "Show details".
  const ownResult = beat.kind !== "agent" && beat.kind !== "ask";
  const resultLines = ownResult ? workflowShownResult(beat.result) : [];
  const said = ownResult ? null : summary.said;
  const answer = beat.kind === "ask" ? workflowAnswer(beat.result) : null;
  const withdrawal = beat.kind === "ask" ? workflowWithdrawal(beat.result) : null;
  const running = beat.status === "running";
  const latest = useLatestSaid(props.environmentId, running ? beat.thread : null);
  const subjectOpener = useWorkflowSubjectOpener(props.environmentId);
  const touched = workflowStepReferences(props.references, beat.name);
  const commits = running
    ? []
    : workflowStepCommits(beat.result).flatMap((commit) => {
        const url = workflowCommitUrl(commit, props.references);
        return url === null ? [] : [{ commit, url }];
      });
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  return (
    <Card>
      <View className="flex-row items-center gap-2">
        <Text className="min-w-0 flex-1 text-xs text-foreground-muted">
          {running ? (
            <T>
              started{" "}
              <Var>
                <RelativeTime timestamp={new Date(beat.startMs).toISOString()} />
              </Var>
            </T>
          ) : null}
        </Text>
        <Text
          className={cn(
            "text-xs",
            beat.status === "failed" ? "text-danger-foreground" : "text-foreground-muted",
          )}
        >
          {running
            ? gt({ context: "workflow step status" })`Working`
            : beat.status === "failed"
              ? gt({ context: "workflow step status" })`Failed`
              : gt({ context: "workflow step status" })`Done`}
        </Text>
      </View>
      <Points points={beat.points} />
      {beat.task === null ? null : (
        <View className="gap-1">
          <Text className="text-xs text-foreground-muted">
            <T context="what a workflow asked one of its steps to do">Asked to</T>
          </Text>
          <Text className="text-sm text-foreground">{beat.task}</Text>
          <Points points={beat.taskPoints} />
        </View>
      )}
      {latest === null ? null : (
        <View className="gap-1">
          <Text className="text-xs text-foreground-muted">
            {gt({ context: "what an agent at work said most recently" })`Latest from the agent`}
          </Text>
          <Text className="text-sm text-foreground" numberOfLines={6}>
            {latest}
          </Text>
        </View>
      )}
      {answer === null ? null : (
        <Text className="text-sm text-foreground">
          {answer.reason === null
            ? gt`Answered ${{ choice: answer.choice }}`
            : gt`Answered ${{ choice: answer.choice }}: ${{ reason: answer.reason }}`}
        </Text>
      )}
      {answer?.answeredAt == null ? null : (
        <Text className="text-xs text-foreground-muted">
          {isOwnWorkflowAnswer(answer, props.sessionId) ? (
            <T>
              by you,{" "}
              <Var>
                <RelativeTime timestamp={answer.answeredAt} />
              </Var>
            </T>
          ) : answer.answeredBy === null ? (
            <T>
              answered{" "}
              <Var>
                <RelativeTime timestamp={answer.answeredAt} />
              </Var>
            </T>
          ) : (
            <T>
              by <Var>{answer.answeredBy}</Var>,{" "}
              <Var>
                <RelativeTime timestamp={answer.answeredAt} />
              </Var>
            </T>
          )}
        </Text>
      )}
      {withdrawal === null ? null : (
        <Text className="text-sm text-foreground">
          {withdrawal.reason === null
            ? gt`Withdrawn by ${{ by: withdrawal.by }}.`
            : gt`Withdrawn by ${{ by: withdrawal.by }}: ${{ reason: withdrawal.reason }}`}
        </Text>
      )}
      {child === null ? null : (
        <Text className="text-sm text-foreground-secondary" numberOfLines={2}>
          {workflowRunTitle(child, undefined, locale)}
        </Text>
      )}
      {said === null ? null : <Text className="text-sm text-foreground">{plain(said)}</Text>}
      {beat.status === "failed" && beat.detail !== null ? (
        <FailureText detail={beat.detail} />
      ) : null}
      {resultLines.map((line) => (
        <Text key={line.value} className="text-sm text-foreground-secondary">
          {line.value}
        </Text>
      ))}
      <WorkflowStepPictures beat={beat} environmentId={props.environmentId} />
      <Details lines={workflowStepDetails(beat, m)} />
      {thread === null && child === null && touched.length === 0 && commits.length === 0 ? null : (
        <View className="flex-row flex-wrap gap-2 pt-1">
          {touched.map((reference) => {
            const open = subjectOpener(reference);
            return open === null ? null : (
              <Button
                key={`${reference.kind}:${reference.key}`}
                size="compact"
                label={workflowSubjectLine(reference)}
                onPress={open}
              />
            );
          })}
          {commits.map(({ commit, url }) => (
            <Button
              key={commit}
              size="compact"
              label={gt`Commit ${{ commit: workflowShortCommit(commit) }}`}
              onPress={() => void tryOpenExternalUrl(url)}
            />
          ))}
          {thread === null ? null : (
            <Button
              size="compact"
              label={
                running
                  ? gt`Watch live`
                  : gt({ context: "button, opens the agent's conversation" })`Transcript`
              }
              onPress={() => opener?.(thread)}
            />
          )}
          {child === null ? null : (
            <Button
              size="compact"
              label={gt`Open run`}
              onPress={() => props.onOpenRun(child.runId)}
            />
          )}
        </View>
      )}
    </Card>
  );
}

/**
 * A run's steps in the order they are read, and how many bookkeeping steps that leaves out, at
 * `nowMs`: a screen passes a clock that ticks, so bookkeeping that has hung shows by itself.
 */
export const workflowRunFeedOf = (
  node: WorkflowRunNode,
  detail: Pick<WorkflowRunDetail, "steps" | "children">,
  all: boolean,
  nowMs: number,
) => {
  const timeline = buildWorkflowTimeline({
    run: node.run,
    steps: detail.steps,
    children: workflowRunChildren(node, detail),
    nowMs,
    all,
  });
  return { rows: buildWorkflowFeed(timeline), hidden: timeline.hidden };
};
