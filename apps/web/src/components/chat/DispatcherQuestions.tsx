import { useAtomValue } from "@effect/atom-react";
import type { NeedsYouQuestion } from "@t3tools/client-runtime/state/needs-you";
import type { EnvironmentId, OrchestrationV2WorkflowOrigin, ProjectId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { needsYou } from "../../state/needsYou";
import { WorkflowQuestionCard } from "../workflows/WorkflowQuestionCard";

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
  if (thread?.workflowRun?.role !== "dispatcher") return null;
  const asked = items.filter(
    (item): item is NeedsYouQuestion =>
      item.kind === "question" &&
      item.projectId === thread.projectId &&
      item.projectEnvironmentId === thread.environmentId,
  );
  if (asked.length === 0) return null;
  return (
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
  );
}
