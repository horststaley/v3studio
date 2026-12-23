import {
  buildWorkflowFeed,
  buildWorkflowTimeline,
  workflowRunChildren,
  workflowAgentSummary,
  isOwnWorkflowAnswer,
  workflowAnswer,
  workflowCommitUrl,
  workflowFailureCause,
  workflowShortCommit,
  workflowStepCommits,
  workflowStepReferences,
  workflowWithdrawal,
  type WorkflowBeat,
  type WorkflowRunNode,
} from "@t3tools/client-runtime/workflows";
import { plainLine } from "@t3tools/shared/String";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveLinkedThreadOpen } from "@t3tools/client-runtime/linked-thread";
import {
  EnvironmentId,
  ThreadId,
  type ScopedThreadRef,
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
import type { ReactNode } from "react";
import { View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { cn } from "../../lib/cn";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useEnvironments } from "../../state/environments";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { threadEnvironment } from "../../state/threads";
import { useOpenLinkedThreadRead } from "../threads/useOpenLinkedThread";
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

/**
 * How this device opens a step's thread from a run on `environmentId`: directly where it is paired,
 * else read-only through the run's environment when that links to it. Null where it can do neither.
 */
export function useWorkflowThreadOpener(
  environmentId: EnvironmentId,
  openDirect: (thread: ScopedThreadRef) => void,
  options?: { readonly replace?: boolean },
) {
  const { presentationById } = useEnvironments();
  const linkedEnvironments = useLinkedEnvironments(environmentId);
  const openLinkedRead = useOpenLinkedThreadRead();
  return (thread: NonNullable<WorkflowBeat["thread"]>): (() => void) | null => {
    const ref = scopeThreadRef(
      thread.environmentId === null ? environmentId : EnvironmentId.make(thread.environmentId),
      ThreadId.make(thread.threadId),
    );
    const own = presentationById.get(ref.environmentId);
    const label = linkedEnvironments.get(ref.environmentId);
    const open = resolveLinkedThreadOpen({
      environmentId: ref.environmentId,
      viaEnvironmentId: environmentId,
      own: own && { connected: own.connection.phase === "connected" },
      linked: label !== undefined,
    });
    if (open === "unavailable") return null;
    if (open === "linked" && label !== undefined) {
      return () => openLinkedRead(ref, { viaEnvironmentId: environmentId, label }, null, options);
    }
    return () => openDirect(ref);
  };
}

// What an agent said last, as its sheet shows it while it works: a few lines of plain text.
const LATEST_SHOWN = 400;

// Its text alone, so the sheet draws again only when the agent says something new.
const latestSaidAtom = Atom.family((key: string) => {
  const [environmentId, threadId] = JSON.parse(key) as [string, string];
  return Atom.make((get) => {
    const latest = get(
      threadEnvironment.snapshotAtom(EnvironmentId.make(environmentId)),
    )?.threads.find((thread) => thread.id === threadId)?.latestVisibleMessage;
    return latest?.role === "assistant" ? latest.text : null;
  });
});
const NO_THREAD = Atom.make<string | null>(null);

/** What the agent of a step under way said last, from its thread as this device has it. */
function useLatestSaid(
  environmentId: EnvironmentId,
  thread: WorkflowBeat["thread"],
): string | null {
  const said = useAtomValue(
    thread === null
      ? NO_THREAD
      : latestSaidAtom(JSON.stringify([thread.environmentId ?? environmentId, thread.threadId])),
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
 * own fields show only among all steps.
 */
export function BeatCard(props: {
  readonly beat: WorkflowBeat;
  readonly environmentId: EnvironmentId;
  /** What the run touched, for the step's links. */
  readonly references: ReadonlyArray<WorkflowRunReference>;
  /** Opened from all the steps: the result's fields show too. */
  readonly all: boolean;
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
      {beat.outcome === null ? null : (
        <Text className="font-t3-medium text-base text-foreground">{beat.outcome}</Text>
      )}
      {beat.points.length === 0 ? null : (
        <View className="gap-1">
          {beat.points.map((point, index) => (
            // Points can repeat; their place keeps each its own.
            // oxlint-disable-next-line react/no-array-index-key
            <View key={index} className="flex-row gap-2">
              <Text className="text-sm text-foreground-muted">•</Text>
              <Text className="min-w-0 flex-1 text-sm text-foreground">{point}</Text>
            </View>
          ))}
        </View>
      )}
      {beat.task === null ? null : (
        <View className="gap-1">
          <Text className="text-xs text-foreground-muted">
            <T context="what a workflow asked one of its steps to do">Asked to</T>
          </Text>
          <Text className="text-sm text-foreground">{beat.task}</Text>
          {beat.taskPoints.map((point, index) => (
            // Points can repeat; their place keeps each its own.
            // oxlint-disable-next-line react/no-array-index-key
            <View key={index} className="flex-row gap-2">
              <Text className="text-sm text-foreground-muted">•</Text>
              <Text className="min-w-0 flex-1 text-sm text-foreground">{point}</Text>
            </View>
          ))}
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
          {child.title}
        </Text>
      )}
      {summary.said === null ? null : (
        <Text className="text-sm text-foreground">{plain(summary.said)}</Text>
      )}
      {beat.status === "failed" && beat.detail !== null ? (
        <FailureText detail={beat.detail} />
      ) : null}
      {answer === null && props.all ? <Facts facts={summary.facts} /> : null}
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
 * A run's steps in the order they are read, and how many bookkeeping steps that leaves out. The
 * clock is this render's, so bookkeeping that has hung shows once the page draws again.
 */
export const workflowRunFeedOf = (
  node: WorkflowRunNode,
  detail: Pick<WorkflowRunDetail, "steps" | "children">,
  all = false,
) => {
  const timeline = buildWorkflowTimeline({
    run: node.run,
    steps: detail.steps,
    children: workflowRunChildren(node, detail),
    nowMs: Date.now(),
    all,
  });
  return { rows: buildWorkflowFeed(timeline), hidden: timeline.hidden };
};
