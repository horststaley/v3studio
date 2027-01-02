import { useAtom, useAtomSubscribe, useAtomValue } from "@effect/atom-react";
import {
  needsYouAbout,
  type NeedsYouItem,
  type NeedsYouQuestion,
  type NeedsYouThread,
} from "@t3tools/client-runtime/state/needs-you";
import {
  needsYouCanSkip,
  needsYouFirst,
  needsYouOpenKey,
  needsYouPlace,
  needsYouUnderWay,
  needsYouWalkFrom,
  needsYouWalkOver,
} from "@t3tools/client-runtime/state/needs-you-walk";
import { workflowPicturedSteps, workflowStepTitle } from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useLocation, useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon, ExternalLinkIcon, PanelsTopLeftIcon } from "lucide-react";
import { useEffect, useEffectEvent } from "react";

import { isElectron } from "~/env";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { isEditableFocused } from "../../lib/editableFocus";
import { surfaceShortcutKey } from "../../lib/surfaceShortcutKey";
import { cn } from "../../lib/utils";
import { useEnvironments } from "../../state/environments";
import { needsYou, needsYouDraftAtom, needsYouWalkAtom } from "../../state/needsYou";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { ScrollArea } from "../ui/scroll-area";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Evidence } from "../workflows/WorkflowInbox";
import { WorkflowAnswerDrafts, WorkflowQuestionCard } from "../workflows/WorkflowQuestionCard";
import { NeedsYouList } from "./NeedsYouList";
import { NeedsYouOpenCard } from "./NeedsYouOpenCard";
import { NeedsYouThreadCard } from "./NeedsYouThreadCard";
import { useNeedsYouProjectTitle } from "./useNeedsYouProjectTitle";

export interface NeedsYouSearch {
  /** The open card's item; the first one when it names none or one no longer waiting. */
  readonly item?: string | undefined;
}

function ProjectTitle({ item }: { readonly item: NeedsYouItem }) {
  return useNeedsYouProjectTitle(item);
}

const projectOf = (item: NeedsYouItem) => <ProjectTitle item={item} />;

function QuestionPane({
  item,
  onOpenThread,
  onOpenRun,
  onAnswered,
}: {
  readonly item: NeedsYouQuestion;
  readonly onOpenThread: (environmentId: EnvironmentId, threadId: string) => void;
  readonly onOpenRun: () => void;
  readonly onAnswered: () => void;
}) {
  const [draft, setDraft] = useAtom(needsYouDraftAtom(item.key));
  const locale = useFormattingLocale();
  const projectTitle = useNeedsYouProjectTitle(item);
  const detail = useEnvironmentQuery(
    serverEnvironment.workflowRun({
      environmentId: item.environmentId,
      input: { runId: item.question.runId },
    }),
  );
  const steps = detail.data?.run.runId === item.question.runId ? detail.data.steps : null;
  const askedAt = steps?.find((step) => step.name === item.question.name);
  const question = (
    <WorkflowQuestionCard
      environmentId={item.environmentId}
      question={item.question}
      stepTitle={askedAt === undefined ? null : workflowStepTitle(askedAt)}
      pictured={workflowPicturedSteps(steps)}
      context={
        <div className="mb-3">
          <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
            {projectTitle === null ? null : (
              <span className="font-medium text-foreground">{projectTitle}</span>
            )}
            {needsYouAbout(item, locale).map((line) => (
              <span key={line} className="min-w-0 truncate">
                {line}
              </span>
            ))}
          </p>
        </div>
      }
      evidence={
        <>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button size="xs" variant="outline" onClick={onOpenRun}>
              <PanelsTopLeftIcon aria-hidden />
              <T>See the work</T>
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
          {steps === null ? null : <Evidence steps={steps} run={detail.data?.run ?? null} />}
        </>
      }
      onOpenThread={(thread) =>
        onOpenThread((thread.environmentId ?? item.environmentId) as EnvironmentId, thread.threadId)
      }
      onAnswered={() => {
        setDraft(null);
        onAnswered();
      }}
    />
  );
  return (
    <WorkflowAnswerDrafts.Provider
      value={{
        get: () => (draft?.kind === "reason" ? draft.text : null),
        set: (_, text) => setDraft(text === null ? null : { kind: "reason", for: "", text }),
      }}
    >
      {question}
    </WorkflowAnswerDrafts.Provider>
  );
}

function ThreadPane({
  item,
  onOpenThread,
  onAnswered,
}: {
  readonly item: NeedsYouThread;
  readonly onOpenThread: () => void;
  readonly onAnswered: () => void;
}) {
  const projectTitle = useNeedsYouProjectTitle(item);
  return (
    <>
      <p className="mb-3 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
        {projectTitle === null ? null : (
          <span className="font-medium text-foreground">{projectTitle}</span>
        )}
        <span className="min-w-0 truncate">{item.thread.title}</span>
      </p>
      <NeedsYouThreadCard item={item} onOpenThread={onOpenThread} onAnswered={onAnswered} />
    </>
  );
}

/** S skips to the next card, where no field, menu or dialog takes the key. */
function useSkipKey(skip: (() => void) | null) {
  const skipFromKey = useEffectEvent((event: KeyboardEvent) => {
    if (skip === null || event.defaultPrevented || event.isComposing || event.repeat) return;
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (surfaceShortcutKey(event) !== "s" || isEditableFocused(event.target)) return;
    // An open dialog or menu keeps its keys, wherever the focus is.
    if (document.querySelector(FLOATING) !== null) return;
    event.preventDefault();
    skip();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- document keydown listener for the Skip key while the page is open
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => skipFromKey(event);
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
}
const FLOATING =
  '[data-open][data-slot$="popup"]:not([data-slot="toast-popup"], [data-slot="tooltip-popup"]), [data-context-menu="true"]';

export function NeedsYouPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const router = useRouter();
  const search = useSearch({ from: "/_chat/needs-you" });
  const items = useAtomValue(needsYou.itemsAtom);
  const unlisted = useAtomValue(needsYou.unlistedAtom);
  const [walk, step] = useAtom(needsYouWalkAtom);
  const { presentationById } = useEnvironments();
  const servers = new Set(items.map((item) => item.environmentId));
  // Wide, a card is always open beside the list; narrow, the list shows until a row is picked.
  const wide = useMediaQuery("md");
  const walkKey = needsYouOpenKey(walk);
  // A notification names its card in the address, without a walk through the others.
  const notified = useLocation({ select: (location) => location.state.notifiedCard });
  const isNotified = search.item !== undefined && notified === search.item;
  const linked =
    search.item === walkKey && !isNotified
      ? undefined
      : items.find((item) => item.key === search.item);
  const first =
    wide && linked === undefined && needsYouWalkOver(walk)
      ? needsYouFirst(items, walk)?.key
      : undefined;
  const begin = useEffectEvent((key: string) => step({ type: "open", key, byItself: true }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- beside the list the first card opens with no press, and the walk from it outlasts this page
  useEffect(() => {
    if (first !== undefined) begin(first);
  }, [first]);
  // The address still names a card that the walk passed over while this page was away.
  const behind =
    search.item !== undefined &&
    search.item !== walkKey &&
    linked === undefined &&
    !isNotified &&
    walk !== null &&
    walk.cards.slice(0, walk.at).includes(search.item);
  const followed =
    behind || (linked === undefined && search.item !== undefined && search.item === walkKey);
  const walking =
    linked !== undefined || (!wide && (walkKey === undefined || !followed))
      ? null
      : first === undefined
        ? walk
        : needsYouWalkFrom(items, first, true, walk);
  const openKey = linked?.key ?? needsYouOpenKey(walking);
  const open = items.find((item) => item.key === openKey);
  const show = (key: string | undefined, replace = false) =>
    void navigate({ to: "/needs-you", search: key === undefined ? {} : { item: key }, replace });
  // The address goes along, so a window made narrow keeps the card and Back goes to the list.
  useAtomSubscribe(needsYouWalkAtom, (next) => {
    const key = needsYouOpenKey(next);
    if (followed && key !== walkKey) show(key, true);
  });
  // Beside the list, a card that nobody picked gets into the address once it is past the first or begun.
  const catchUp =
    behind || (wide && linked === undefined && search.item !== walkKey && needsYouUnderWay(walk));
  const catchUpAddress = useEffectEvent(() => show(walkKey, true));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the address follows a walk that went on with no press here: typing on its first card, or a card in the address that is gone
  useEffect(() => {
    if (catchUp) catchUpAddress();
  }, [catchUp]);
  const canSkip = walking !== null && needsYouCanSkip(walking, items);
  const skip = () => step({ type: "next" });
  useSkipKey(canSkip ? skip : null);
  const place = walking === null || openKey === undefined ? null : needsYouPlace(walking, items);
  const listProps = {
    items,
    unlisted,
    openKey,
    project: projectOf,
    serverLabel: (item: NeedsYouItem) =>
      servers.size > 1
        ? (presentationById.get(item.environmentId)?.entry.target.label ?? null)
        : null,
    onSelect: (key: string) => {
      step({ type: "open", key });
      if (!followed) show(key);
    },
  };
  const answered = (item: NeedsYouItem) => {
    step({ type: "answered", item });
    // Back to where the notification was pressed, unless the person has left the card meanwhile.
    if (router.state.location.state.notifiedCard === item.key && router.history.canGoBack()) {
      router.history.back();
    }
  };
  const openThread = (environmentId: EnvironmentId, threadId: string) =>
    void navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
  const card =
    open === undefined ? null : open.kind === "question" ? (
      <QuestionPane
        key={open.key}
        item={open}
        onOpenThread={openThread}
        onOpenRun={() =>
          void navigate({
            to: "/workflows",
            search: { env: open.environmentId, run: open.question.runId, detail: "run" },
          })
        }
        onAnswered={() => answered(open)}
      />
    ) : (
      <ThreadPane
        key={open.key}
        item={open}
        onOpenThread={() => openThread(open.environmentId, open.thread.id)}
        onAnswered={() => answered(open)}
      />
    );
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="gap-2 border-b">
          <h1 className="truncate text-sm font-medium">
            <T context="the page listing everything waiting on the user">Needs you</T>
          </h1>
        </WorkspacePageHeader>
        {items.length === 0 && openKey === undefined ? (
          <NeedsYouList {...listProps} />
        ) : (
          <div className="flex min-h-0 flex-1">
            <div
              className={cn(
                "flex min-h-0 w-full shrink-0 flex-col md:w-96 md:border-e",
                openKey !== undefined && "max-md:hidden",
              )}
            >
              <ScrollArea className="min-h-0 flex-1">
                <NeedsYouList {...listProps} />
              </ScrollArea>
            </div>
            {openKey === undefined ? null : (
              <section
                aria-label={gt`The open card`}
                className="flex min-h-0 min-w-0 flex-1 flex-col"
              >
                <div
                  className={cn("flex items-center gap-2 px-5 pt-3", place === null && "md:hidden")}
                >
                  <div className="-ms-2.5 md:hidden">
                    <Button size="compact" variant="ghost" onClick={() => show(undefined, true)}>
                      <ArrowLeftIcon aria-hidden />
                      <T context="back to the Needs you list">Needs you</T>
                    </Button>
                  </div>
                  {place === null ? null : (
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {gt({
                        context: "the open card's place among those that wait, as in 3 of 7",
                      })`${{ place: place.place }} of ${{ total: place.total }}`}
                    </p>
                  )}
                  {canSkip ? (
                    <div className="ms-auto">
                      <Button
                        size="compact"
                        variant="ghost"
                        aria-keyshortcuts="S"
                        // The second click of a double one would skip a card nobody has seen.
                        onClick={(event) => (event.detail > 1 ? undefined : skip())}
                      >
                        <T context="button, goes to the next card">Skip</T>
                        <Kbd aria-hidden>S</Kbd>
                      </Button>
                    </div>
                  ) : null}
                </div>
                <ScrollArea key={openKey} className="min-h-0 flex-1">
                  <div className="max-w-[72ch] px-5 py-4">
                    {walking === null ? (
                      card
                    ) : (
                      <NeedsYouOpenCard walk={walking} item={open} canSkip={canSkip} onNext={skip}>
                        {card}
                      </NeedsYouOpenCard>
                    )}
                  </div>
                </ScrollArea>
              </section>
            )}
          </div>
        )}
      </div>
    </SidebarInset>
  );
}
