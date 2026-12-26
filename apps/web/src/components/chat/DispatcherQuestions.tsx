import { useAtomValue } from "@effect/atom-react";
import type { NeedsYouQuestion } from "@t3tools/client-runtime/state/needs-you";
import type { EnvironmentId, OrchestrationV2WorkflowOrigin, ProjectId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { dispatcherStopped } from "@t3tools/client-runtime/workflow-settings";
import { T, useGT, Var } from "gt-react";

import { useDeadlinePassed } from "../../hooks/useDeadline";
import { needsYou } from "../../state/needsYou";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { RelativeLabel, WorkflowQuestionCard } from "../workflows/WorkflowQuestionCard";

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
  const run = detail.data?.run.runId === origin.runId ? detail.data.run : undefined;
  const stopped =
    run === undefined || settings.data == null
      ? null
      : dispatcherStopped(settings.data.groups, projectId, run);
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

/**
 * In a project's dispatcher thread, the questions its project's runs ask the owner: the same
 * cards as Needs you, answered here only by the owner, with any line the dispatcher added.
 */
export function DispatcherQuestions({
  thread,
}: {
  readonly thread: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly workflowRun?: OrchestrationV2WorkflowOrigin | null | undefined;
  } | null;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const items = useAtomValue(needsYou.itemsAtom);
  const origin = thread?.workflowRun;
  if (thread === null || origin?.role !== "dispatcher") return null;
  const asked = items.filter(
    (item): item is NeedsYouQuestion =>
      item.kind === "question" &&
      item.projectId === thread.projectId &&
      item.projectEnvironmentId === thread.environmentId,
  );
  return (
    <>
      <DispatcherStopped origin={origin} projectId={thread.projectId} />
      {asked.length === 0 ? null : (
        <div
          aria-label={gt`Questions this project's runs ask you`}
          className="mb-2 flex max-h-96 flex-col gap-2 overflow-y-auto"
        >
          {asked.map((item) => (
            <section key={item.key} className="rounded-lg border border-border bg-background p-3">
              <WorkflowQuestionCard
                environmentId={item.environmentId}
                question={item.question}
                stepTitle={item.run?.title ?? null}
                pictured={null}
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
            </section>
          ))}
        </div>
      )}
    </>
  );
}
