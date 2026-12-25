import { useAtomValue } from "@effect/atom-react";
import type {
  NeedsYouItem,
  NeedsYouQuestion,
  NeedsYouThread,
} from "@t3tools/client-runtime/state/needs-you";
import { workflowPicturedSteps, workflowStepTitle } from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon, ExternalLinkIcon, PanelsTopLeftIcon } from "lucide-react";

import { isElectron } from "~/env";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { cn } from "../../lib/utils";
import { useEnvironments } from "../../state/environments";
import { needsYou } from "../../state/needsYou";
import { environmentProjects } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Evidence } from "../workflows/WorkflowInbox";
import { WorkflowQuestionCard } from "../workflows/WorkflowQuestionCard";
import { NeedsYouList } from "./NeedsYouList";
import { NeedsYouThreadCard } from "./NeedsYouThreadCard";

export interface NeedsYouSearch {
  /** The open card's item; the first one when it names none or one no longer waiting. */
  readonly item?: string | undefined;
}

function useProjectTitle(item: NeedsYouItem): string | null {
  const index = useAtomValue(
    environmentProjects.environmentProjectIndexAtom(item.projectEnvironmentId),
  );
  return item.projectId === null ? null : (index.get(item.projectId)?.title ?? null);
}

function ProjectTitle({ item }: { readonly item: NeedsYouItem }) {
  return useProjectTitle(item);
}

const projectOf = (item: NeedsYouItem) => <ProjectTitle item={item} />;

function QuestionPane({
  item,
  onOpenThread,
  onOpenRun,
}: {
  readonly item: NeedsYouQuestion;
  readonly onOpenThread: (environmentId: EnvironmentId, threadId: string) => void;
  readonly onOpenRun: () => void;
}) {
  const projectTitle = useProjectTitle(item);
  const detail = useEnvironmentQuery(
    serverEnvironment.workflowRun({
      environmentId: item.environmentId,
      input: { runId: item.question.runId },
    }),
  );
  const steps = detail.data?.run.runId === item.question.runId ? detail.data.steps : null;
  const askedAt = steps?.find((step) => step.name === item.question.name);
  return (
    <WorkflowQuestionCard
      environmentId={item.environmentId}
      question={item.question}
      stepTitle={askedAt === undefined ? null : workflowStepTitle(askedAt)}
      pictured={workflowPicturedSteps(steps)}
      context={
        <div className="mb-3 space-y-2">
          <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
            {projectTitle === null ? null : (
              <span className="font-medium text-foreground">{projectTitle}</span>
            )}
            {item.subject === null ? null : (
              <span className="min-w-0 truncate">
                {[item.subject.label, item.subject.title].filter(Boolean).join(" ")}
              </span>
            )}
            {item.run === null ? null : <span className="min-w-0 truncate">{item.run.title}</span>}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="xs" variant="outline" onClick={onOpenRun}>
              <PanelsTopLeftIcon aria-hidden />
              <T>Open run</T>
            </Button>
            {item.subject?.url == null ? null : (
              <Button
                size="xs"
                variant="outline"
                render={<a href={item.subject.url} target="_blank" rel="noreferrer" />}
              >
                {item.subject.label}
                <ExternalLinkIcon aria-hidden />
              </Button>
            )}
          </div>
        </div>
      }
      evidence={steps === null ? null : <Evidence steps={steps} run={detail.data?.run ?? null} />}
      onOpenThread={(thread) =>
        onOpenThread((thread.environmentId ?? item.environmentId) as EnvironmentId, thread.threadId)
      }
    />
  );
}

function ThreadPane({
  item,
  onOpenThread,
}: {
  readonly item: NeedsYouThread;
  readonly onOpenThread: () => void;
}) {
  const projectTitle = useProjectTitle(item);
  return (
    <>
      <p className="mb-3 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
        {projectTitle === null ? null : (
          <span className="font-medium text-foreground">{projectTitle}</span>
        )}
        <span className="min-w-0 truncate">{item.thread.title}</span>
      </p>
      <NeedsYouThreadCard item={item} onOpenThread={onOpenThread} />
    </>
  );
}

export function NeedsYouPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const search = useSearch({ from: "/_chat/needs-you" });
  const items = useAtomValue(needsYou.itemsAtom);
  const unlisted = useAtomValue(needsYou.unlistedAtom);
  const { presentationById } = useEnvironments();
  const servers = new Set(items.map((item) => item.environmentId));
  const picked = items.find((item) => item.key === search.item);
  // Wide, the first card is open; narrow, the list shows until a row is picked.
  const wide = useMediaQuery("md");
  const open = picked ?? items[0];
  const select = (key: string | undefined) =>
    void navigate({ to: "/needs-you", search: key === undefined ? {} : { item: key } });
  const listProps = {
    items,
    unlisted,
    // A row is marked open only while its card shows beside it.
    openKey: picked?.key ?? (wide ? open?.key : undefined),
    project: projectOf,
    serverLabel: (item: NeedsYouItem) =>
      servers.size > 1
        ? (presentationById.get(item.environmentId)?.entry.target.label ?? null)
        : null,
    onSelect: select,
  };
  const openThread = (environmentId: EnvironmentId, threadId: string) =>
    void navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="gap-2 border-b">
          <h1 className="truncate text-sm font-medium">
            <T context="the page listing everything waiting on the user">Needs you</T>
          </h1>
        </WorkspacePageHeader>
        {items.length === 0 ? (
          <NeedsYouList {...listProps} />
        ) : (
          <div className="flex min-h-0 flex-1">
            <div
              className={cn(
                "flex min-h-0 w-full shrink-0 flex-col md:w-96 md:border-e",
                picked !== undefined && "max-md:hidden",
              )}
            >
              <ScrollArea className="min-h-0 flex-1">
                <NeedsYouList {...listProps} />
              </ScrollArea>
            </div>
            {open === undefined ? null : (
              <ScrollArea
                className={cn("min-h-0 min-w-0 flex-1", picked === undefined && "max-md:hidden")}
              >
                <section aria-label={gt`The open card`} className="max-w-[72ch] px-5 py-4">
                  <Button
                    size="compact"
                    variant="ghost"
                    className="-ms-2.5 mb-2 md:hidden"
                    onClick={() => select(undefined)}
                  >
                    <ArrowLeftIcon aria-hidden />
                    <T context="back to the Needs you list">Needs you</T>
                  </Button>
                  {open.kind === "question" ? (
                    <QuestionPane
                      key={open.key}
                      item={open}
                      onOpenThread={openThread}
                      onOpenRun={() =>
                        void navigate({
                          to: "/workflows",
                          search: { env: open.environmentId, run: open.question.runId },
                        })
                      }
                    />
                  ) : (
                    <ThreadPane
                      key={open.key}
                      item={open}
                      onOpenThread={() => openThread(open.environmentId, open.thread.id)}
                    />
                  )}
                </section>
              </ScrollArea>
            )}
          </div>
        )}
      </div>
    </SidebarInset>
  );
}
