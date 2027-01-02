import { useAtomValue } from "@effect/atom-react";
import {
  dispatcherQuestionsFold,
  dispatcherQuestionsFoldWith,
  dispatcherQuestionsShown,
  dispatcherThreadQuestions,
  threadOwnQuestions,
  type NeedsYouQuestion,
  threadLoginQuestions,
} from "@t3tools/client-runtime/state/needs-you";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2WorkflowOrigin } from "@t3tools/contracts/orchestrationV2";
import { useNavigate } from "@tanstack/react-router";
import { dispatcherStopped } from "@t3tools/client-runtime/workflow-settings";
import { part as gtPart, plural, T, useGT, Var } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useState, useSyncExternalStore } from "react";

import { useDeadlinePassed } from "../../hooks/useDeadline";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { needsYou } from "../../state/needsYou";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useNeedsYouProjectTitle } from "../needs-you/useNeedsYouProjectTitle";
import { RelativeLabel, WorkflowQuestionCard } from "../workflows/WorkflowQuestionCard";
import { isComposerEditorElement, subscribeToDocumentFocus } from "./ComposerPendingUserInputPanel";

/**
 * One line in a dispatcher's thread while the loop's settings have it on and its run is not going:
 * since when, and what starts it again. Nothing while it runs, waits for news, or is turned off.
 */
function DispatcherStopped({
  origin,
  projectId,
}: {
  readonly origin: OrchestrationV2WorkflowOrigin;
  readonly projectId: ProjectId;
}) {
  const detail = useEnvironmentQuery(
    serverEnvironment.workflowRun({
      environmentId: origin.environmentId,
      input: { runId: origin.runId },
    }),
  );
  const settings = useEnvironmentQuery(
    serverEnvironment.workflowSettings({ environmentId: origin.environmentId, input: {} }),
  );
  const live = useEnvironmentQuery(
    serverEnvironment.workflowsLive({ environmentId: origin.environmentId, input: {} }),
  );
  const run = detail.data?.run.runId === origin.runId ? detail.data.run : undefined;
  const runs = live.data?.runs;
  const stopped =
    run === undefined || settings.data == null || runs === undefined
      ? null
      : dispatcherStopped(settings.data.groups, projectId, run, runs);
  const shown = useDeadlinePassed(stopped?.fromMs ?? null);
  if (stopped === null || !shown) return null;
  const since = stopped.since;
  return (
    <p className="mb-2 rounded-md border border-warning/40 bg-warning/5 px-2.5 py-1.5 text-xs text-foreground">
      {stopped.paused ? (
        <T>
          This project's dispatcher is on but not running: its run paused{" "}
          <Var>
            <RelativeLabel value={since} />
          </Var>
          . Resume the run from its page, or turn the dispatcher off and on in the loop's settings
          to start a new one.
        </T>
      ) : (
        <T>
          This project's dispatcher is on but not running: its run ended{" "}
          <Var>
            <RelativeLabel value={since} />
          </Var>
          . Turning it off and on in the loop's settings starts a new run.
        </T>
      )}
    </p>
  );
}

/** Whether the owner is typing on a phone: the composer has focus at phone or folded-phone width. */
function useTypingOnPhone(): boolean {
  const ownerDocument = useOwnerWindow().document;
  const phone = useMediaQuery("max-md");
  const focused = useSyncExternalStore(
    (onChange) => subscribeToDocumentFocus(ownerDocument, onChange),
    () => isComposerEditorElement(ownerDocument.activeElement),
  );
  return phone && focused;
}

/** One question's card, under the name of the project it's for, as on Needs you. */
function AskedQuestion({ item }: { readonly item: NeedsYouQuestion }) {
  const navigate = useNavigate();
  const projectTitle = useNeedsYouProjectTitle(item);
  return (
    <WorkflowQuestionCard
      environmentId={item.environmentId}
      question={item.question}
      stepTitle={item.run?.title ?? null}
      pictured={null}
      context={
        projectTitle === null ? null : (
          <p className="mb-1.5 text-xs font-medium break-words text-foreground">{projectTitle}</p>
        )
      }
      onOpenThread={(target) =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: {
            environmentId: target.environmentId ?? item.environmentId,
            threadId: target.threadId,
          },
        })
      }
    />
  );
}

/** The cards behind one line that folds them, so a phone keeps room for the conversation. */
function QuestionsFold({ asked }: { readonly asked: ReadonlyArray<NeedsYouQuestion> }) {
  const gt = useGT();
  const typing = useTypingOnPhone();
  const keys = asked.map((item) => item.key);
  const [fold, setFold] = useState(() => dispatcherQuestionsFold(keys));
  const next = dispatcherQuestionsFoldWith(fold, keys, typing);
  if (next !== fold) setFold(next);
  if (asked.length === 0) return null;
  const shown = dispatcherQuestionsShown(next, typing);
  return (
    <section aria-label={gt`Questions that wait for you`} className="mb-2">
      <button
        type="button"
        aria-expanded={shown}
        className="flex w-full items-center gap-1.5 rounded-md px-1 py-1 text-left text-xs font-medium text-foreground hover:bg-accent"
        onClick={() => setFold({ ...next, open: !shown })}
      >
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "size-3.5 text-muted-foreground transition-transform",
            shown && "rotate-90",
          )}
        />
        {gt`${plural(
          { count: asked.length },
          {
            one: gtPart`${{ count: asked.length }} question needs you`,
            other: gtPart`${{ count: asked.length }} questions need you`,
          },
        )}`}
      </button>
      {shown ? (
        <div className="mt-1 flex max-h-96 flex-col gap-2 overflow-y-auto">
          {asked.map((item) => (
            <section key={item.key} className="rounded-lg border border-border bg-background p-3">
              <AskedQuestion item={item} />
            </section>
          ))}
        </div>
      ) : null}
    </section>
  );
}

/**
 * In a project's dispatcher thread, the questions its project's runs ask the owner; in the Studio
 * chat, the cards it put up; in any other, whether its agent may use a login. The same cards as
 * Needs you, answered here only by the owner, with any line the dispatcher added.
 */
export function DispatcherQuestions({
  thread,
}: {
  readonly thread: {
    readonly id: ThreadId;
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly workflowRun?: OrchestrationV2WorkflowOrigin | null | undefined;
  } | null;
}) {
  const items = useAtomValue(needsYou.itemsAtom);
  const origin = thread?.workflowRun;
  if (thread === null) return null;
  const dispatches = origin?.role === "dispatcher";
  const asked = dispatches
    ? dispatcherThreadQuestions(items, thread)
    : origin?.role === "studio"
      ? threadOwnQuestions(items, thread)
      : threadLoginQuestions(items, thread);
  return (
    // The messages scroll behind it.
    <div className="rounded-md bg-background">
      {dispatches ? <DispatcherStopped origin={origin} projectId={thread.projectId} /> : null}
      {/* Keyed by thread: the fold lasts while the thread is open. */}
      <QuestionsFold key={`${thread.environmentId}:${thread.id}`} asked={asked} />
    </div>
  );
}
