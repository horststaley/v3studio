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
import type { UnreadAnswer } from "@t3tools/client-runtime/state/unread-answers";
import { workflowPicturedSteps, workflowStepTitle } from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useLocation, useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon, ExternalLinkIcon, PanelsTopLeftIcon } from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";

import { isElectron } from "~/env";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import { useEnvironments } from "../../state/environments";
import {
  needsYou,
  needsYouBegunAtom,
  needsYouDraftAtom,
  needsYouWalkAtom,
  unreadAnswersAtom,
} from "../../state/needsYou";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Evidence } from "../workflows/WorkflowInbox";
import { WorkflowAnswerDrafts, WorkflowQuestionCard } from "../workflows/WorkflowQuestionCard";
import { NeedsYouList } from "./NeedsYouList";
import {
  NeedsYouGone,
  NeedsYouOpenCard,
  NeedsYouSkip,
  needsYouRests,
  useNeedsYouStood,
} from "./NeedsYouOpenCard";
import { NeedsYouThreadCard } from "./NeedsYouThreadCard";
import { ToReadList } from "./ToReadList";
import { ReadAnswerPane, UnreadAnswerPane, useMarkAnswersRead } from "./UnreadAnswerPane";
import { useNeedsYouProjectTitle } from "./useNeedsYouProjectTitle";

export interface NeedsYouSearch {
  /** The open card's item; the first one when it names none or one no longer waiting. */
  readonly item?: string | undefined;
  /** The open message of To read, which is no part of the walk from card to card. */
  readonly read?: string | undefined;
}

type Listed = NeedsYouItem | UnreadAnswer;

function ProjectTitle({ item }: { readonly item: Listed }) {
  return useNeedsYouProjectTitle(item);
}

const projectOf = (item: Listed) => <ProjectTitle item={item} />;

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

export function NeedsYouPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const router = useRouter();
  const { item: searched, read: searchedRead } = useSearch({ from: "/_chat/needs-you" });
  // The route's own search comes a moment after the walk has moved, which would show the card before once more.
  const address = useLocation({
    select: ({ pathname, search }) =>
      pathname !== "/needs-you" ? null : typeof search.item === "string" ? search.item : undefined,
  });
  const named = address === null ? searched : address;
  const readAddress = useLocation({
    select: ({ pathname, search }) =>
      pathname !== "/needs-you" ? null : typeof search.read === "string" ? search.read : undefined,
  });
  const readKey = readAddress === null ? searchedRead : readAddress;
  const reading = readKey !== undefined;
  const answers = useAtomValue(unreadAnswersAtom);
  const unread = answers.find((answer) => answer.key === readKey);
  // The open message stays when another device reads it or its chat has a newer one.
  const [opened, setOpened] = useState(unread);
  if (unread !== undefined && unread !== opened) setOpened(unread);
  const message = unread ?? (opened?.key === readKey ? opened : undefined);
  const markRead = useMarkAnswersRead();
  const items = useAtomValue(needsYou.itemsAtom);
  const unlisted = useAtomValue(needsYou.unlistedAtom);
  const [walk, step] = useAtom(needsYouWalkAtom);
  const { presentationById } = useEnvironments();
  const servers = new Set([...items, ...answers].map((item) => item.environmentId));
  // Wide, a card is always open beside the list; narrow, the list shows until a row is picked.
  const wide = useMediaQuery("md");
  const walkKey = needsYouOpenKey(walk);
  // A notification names its card in the address, without a walk through the others.
  const notified = useLocation({ select: (location) => location.state.notifiedCard });
  const isNotified = named !== undefined && notified === named;
  const linked =
    named === walkKey && !isNotified ? undefined : items.find((item) => item.key === named);
  // A card opened from elsewhere, whose answer was begun here when it went away.
  const begun = useAtomValue(needsYouBegunAtom(named ?? ""));
  const held = linked === undefined && named !== walkKey && begun !== null ? named : undefined;
  // A message that is read leaves the walk where it stands.
  const first =
    !reading && wide && linked === undefined && held === undefined && needsYouWalkOver(walk)
      ? needsYouFirst(items, walk)?.key
      : undefined;
  const begin = useEffectEvent((key: string) => step({ type: "open", key, byItself: true }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- beside the list the first card opens with no press, and the walk from it outlasts this page
  useEffect(() => {
    if (first !== undefined) begin(first);
  }, [first]);
  // The address still names a card that the walk passed over while this page was away.
  const behind =
    named !== undefined &&
    named !== walkKey &&
    linked === undefined &&
    held === undefined &&
    !isNotified &&
    walk !== null &&
    walk.cards.slice(0, walk.at).some((card) => card.key === named);
  const followed = behind || (linked === undefined && named !== undefined && named === walkKey);
  const walking =
    linked !== undefined || held !== undefined || (!wide && (walkKey === undefined || !followed))
      ? null
      : first === undefined
        ? walk
        : needsYouWalkFrom(items, first, true, walk);
  const openKey = reading ? undefined : (linked?.key ?? held ?? needsYouOpenKey(walking));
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
    behind ||
    (!reading &&
      wide &&
      linked === undefined &&
      held === undefined &&
      named !== walkKey &&
      needsYouUnderWay(walk));
  const catchUpAddress = useEffectEvent(() => show(walkKey, true));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the address follows a walk that went on with no press here: typing on its first card, or a card in the address that is gone
  useEffect(() => {
    if (catchUp) catchUpAddress();
  }, [catchUp]);
  const canSkip = walking !== null && needsYouCanSkip(walking, items);
  const skip = () => step({ type: "next" });
  const stood = useNeedsYouStood(walking);
  const place = walking === null || openKey === undefined ? null : needsYouPlace(walking);
  const serverLabel = ({ environmentId }: Listed) =>
    servers.size > 1 ? (presentationById.get(environmentId)?.entry.target.label ?? null) : null;
  const listProps = {
    items,
    unlisted,
    toRead: answers.length > 0,
    openKey,
    project: projectOf,
    serverLabel,
    onSelect: (key: string) => {
      step({ type: "open", key });
      if (!followed) show(key);
    },
  };
  /** Back to where the notification was pressed, unless the person has left the card meanwhile. */
  const goBack = (key: string) => {
    const goes = router.state.location.state.notifiedCard === key && router.history.canGoBack();
    if (goes) router.history.back();
    return goes;
  };
  const answered = (item: NeedsYouItem) => {
    step({ type: "answered", item });
    goBack(item.key);
  };
  const leaveHeld = (key: string) => {
    if (!goBack(key)) show(undefined, true);
  };
  const openThread = (environmentId: EnvironmentId, threadId: string, replace = false) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId },
      replace,
    });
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
  const leaveRead = () => show(undefined, true);
  /** Once a message is sent, the person can have opened something else meanwhile. */
  const sent = (answer: UnreadAnswer) => {
    void markRead([answer]);
    const { pathname, search } = router.state.location;
    if (pathname === "/needs-you" && search.read === answer.key) leaveRead();
  };
  const back = (
    <div className="-ms-2.5 md:hidden">
      <Button size="compact" variant="ghost" onClick={() => show(undefined, true)}>
        <ArrowLeftIcon aria-hidden />
        <T context="back to the Needs you list">Needs you</T>
      </Button>
    </div>
  );
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="gap-2 border-b">
          <h1 className="truncate text-sm font-medium">
            <T context="the page listing everything waiting on the user">Needs you</T>
          </h1>
        </WorkspacePageHeader>
        {items.length === 0 && openKey === undefined && answers.length === 0 && !reading ? (
          <NeedsYouList {...listProps} />
        ) : (
          <div className="flex min-h-0 flex-1">
            <div
              className={cn(
                "flex min-h-0 w-full shrink-0 flex-col md:w-96 md:border-e",
                (openKey !== undefined || reading) && "max-md:hidden",
              )}
            >
              <ScrollArea className="min-h-0 flex-1">
                <NeedsYouList {...listProps} />
                <ToReadList
                  answers={answers}
                  openKey={readKey}
                  project={projectOf}
                  serverLabel={serverLabel}
                  onSelect={(key) => void navigate({ to: "/needs-you", search: { read: key } })}
                  onMarkAll={() => void markRead(answers)}
                />
              </ScrollArea>
            </div>
            {reading ? (
              <section
                aria-label={gt`The open message`}
                className="flex min-h-0 min-w-0 flex-1 flex-col"
              >
                <div className="px-5 pt-3 md:hidden">{back}</div>
                <ScrollArea key={readKey} className="min-h-0 flex-1">
                  <div className="max-w-[72ch] px-5 py-4">
                    {message !== undefined ? (
                      <UnreadAnswerPane
                        item={message}
                        onDone={() => {
                          void markRead([message]);
                          leaveRead();
                        }}
                        // Its chat reads it, so Back goes to the list, but not past what is written here.
                        onOpenThread={(written) =>
                          openThread(message.environmentId, message.thread.id, !written)
                        }
                        onSent={() => sent(message)}
                      />
                    ) : (
                      <ReadAnswerPane
                        itemKey={readKey}
                        onOpenThread={(chat) => openThread(chat.environmentId, chat.threadId)}
                      />
                    )}
                  </div>
                </ScrollArea>
              </section>
            ) : openKey === undefined ? (
              <p className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground max-md:hidden">
                <T>Pick a message to read it here.</T>
              </p>
            ) : (
              <section
                aria-label={gt`The open card`}
                className="flex min-h-0 min-w-0 flex-1 flex-col"
              >
                <div
                  className={cn("flex items-center gap-2 px-5 pt-3", place === null && "md:hidden")}
                >
                  {back}
                  {place === null ? null : (
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {gt({
                        context: "the open card's place among those that wait, as in 3 of 7",
                      })`${{ place: place.place }} of ${{ total: place.total }}`}
                    </p>
                  )}
                  {canSkip ? (
                    <div className="ms-auto">
                      <NeedsYouSkip resting={needsYouRests(walking, stood)} onSkip={skip} />
                    </div>
                  ) : null}
                </div>
                <ScrollArea key={openKey} className="min-h-0 flex-1">
                  <div className="max-w-[72ch] px-5 py-4">
                    {held !== undefined ? (
                      <NeedsYouGone itemKey={held} canSkip={false} onNext={() => leaveHeld(held)} />
                    ) : walking === null ? (
                      card
                    ) : (
                      <NeedsYouOpenCard
                        walk={walking}
                        item={open}
                        stood={stood}
                        canSkip={canSkip}
                        onNext={skip}
                      >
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
