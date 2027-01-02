import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  readWorkflowQuestion,
  workflowAnswerInput,
  workflowPictureMark,
  workflowPictureRows,
  workflowShortCommit,
  type WorkflowPictureMark,
  type WorkflowPicturedStep,
  type WorkflowQuestionChoice,
} from "@t3tools/client-runtime/workflows";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkflowMergeChange,
  WorkflowQuestion,
  WorkflowStepPicture,
} from "@t3tools/contracts/workflow";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { ChevronRightIcon, ExternalLinkIcon } from "lucide-react";
import { createContext, useContext, useState, type ReactNode } from "react";

import { useAssetUrls } from "../../assets/assetUrls";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "../../textDirection";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useWorkflowThreadOpen } from "./useWorkflowThreadOpen";
import { WORKFLOW_TONE_TEXT } from "./workflowTone";
import type { WorkflowThreadTarget } from "./WorkflowRunFeed";

// Reads the minute tick because the compiler caches a render-time Date.now() on the timestamp.
export function useNowMs(): number {
  return Date.parse(`${useNowMinute()}:00.000Z`);
}

export function RelativeLabel({ value }: { readonly value: string }) {
  return formatRelativeTimeLabel(value, useMessages(), useNowMs());
}

/**
 * The pictures a step's agent took in its box, each with what the server recorded: who took it,
 * the commit its checkout started at and when. Then one line on any refused.
 */
export function WorkflowStepPictures(props: {
  readonly environmentId: EnvironmentId;
  readonly beat: Pick<WorkflowPicturedStep, "name" | "pictures" | "picturesRefused">;
  /** The commit a question asks about: a picture taken at another is marked. */
  readonly at?: string | null | undefined;
}) {
  const { pictures, picturesRefused } = props.beat;
  const urls = useAssetUrls(
    props.environmentId,
    pictures.map((picture) => ({
      _tag: "attachment" as const,
      attachmentId: picture.attachmentId,
      mimeType: "image/png",
    })),
  );
  if (pictures.length === 0 && picturesRefused === null) return null;
  return (
    <div className="mt-3 space-y-2">
      {pictures.length === 0 ? null : (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {workflowPictureRows(pictures).map((row) => {
            const figures = row.map((picture) => (
              <StepPicture
                key={picture.attachmentId}
                picture={picture}
                url={urls[pictures.indexOf(picture)] ?? null}
                mark={
                  props.at === undefined
                    ? null
                    : workflowPictureMark(picture, props.beat.name, props.at)
                }
              />
            ));
            return row.length === 1 ? (
              figures
            ) : (
              <div key={row[0].attachmentId} className="col-span-2 grid grid-cols-2 gap-2">
                {figures}
              </div>
            );
          })}
        </div>
      )}
      {picturesRefused === null ? null : (
        <p className="text-xs break-words text-muted-foreground">{picturesRefused}</p>
      )}
    </div>
  );
}

function StepPicture(props: {
  readonly picture: WorkflowStepPicture;
  readonly url: string | null;
  readonly mark: WorkflowPictureMark | null;
}) {
  const gt = useGT();
  const { picture, url } = props;
  const when = formatRelativeTimeLabel(picture.takenAt, useMessages(), useNowMs());
  return (
    <figure className="min-w-0">
      {url === null ? (
        <div className="aspect-video rounded-md border bg-muted" />
      ) : (
        <a href={url} target="_blank" rel="noreferrer" className="block">
          <img
            src={url}
            alt={picture.caption}
            width={picture.width}
            height={picture.height}
            decoding="async"
            loading="lazy"
            className="aspect-video w-full rounded-md border object-cover object-top"
          />
        </a>
      )}
      <figcaption className="mt-1 text-xs break-words">{picture.caption}</figcaption>
      <p className="text-xs break-words text-muted-foreground">
        {picture.commit === null
          ? gt`${{ view: picture.view }} · taken by the ${{ role: picture.role }}, ${{ when }}`
          : gt`${{ view: picture.view }} · taken by the ${{ role: picture.role }} at ${{ commit: workflowShortCommit(picture.commit) }}, ${{ when }}`}
      </p>
      <WorkflowPictureMarkLine mark={props.mark} />
    </figure>
  );
}

/** What a question says of a picture not taken at the commit it asks about. */
function WorkflowPictureMarkLine({ mark }: { readonly mark: WorkflowPictureMark | null }) {
  const gt = useGT();
  if (mark === null) return null;
  // A builder's picture is told by its step, which is no warning; another commit's is.
  if (mark.kind === "built" || mark.kind === "fixing") {
    return (
      <p className="text-xs break-words text-muted-foreground">
        {mark.kind === "built"
          ? gt`Taken while it was being built`
          : gt`Taken while round ${{ round: mark.round }}'s points were being fixed`}
      </p>
    );
  }
  return (
    <p className="text-xs font-medium break-words text-warning-foreground">
      {mark.kind === "unknown"
        ? gt`Taken at an unknown commit`
        : gt`Taken at an older commit, ${{ commit: workflowShortCommit(mark.commit) }}`}
    </p>
  );
}

/**
 * The run's pictures on a question, newest step first, each marked against the commit `at` it
 * asks about. Nothing until the run's steps are read.
 */
export function WorkflowQuestionPictures(props: {
  readonly environmentId: EnvironmentId;
  readonly pictured: ReadonlyArray<WorkflowPicturedStep> | null;
  readonly at: string | null;
}) {
  if (props.pictured === null) return null;
  return (
    <div className="mt-3 border-t pt-2">
      <p className="text-xs text-muted-foreground">
        {props.pictured.length === 0 ? (
          <T>No step of this run took a picture.</T>
        ) : (
          <T>The run's pictures</T>
        )}
      </p>
      {props.pictured.map((step) => (
        <div key={step.name} className="mt-2">
          <p className="text-xs font-medium break-words">{step.label}</p>
          <WorkflowStepPictures environmentId={props.environmentId} beat={step} at={props.at} />
        </div>
      ))}
    </div>
  );
}

/**
 * What a merge question's builder and reviewers say of the change. Each is an agent's text, so it
 * shows as it is, never as Markdown, and set off from the card's own words.
 */
export function WorkflowQuestionChange({ change }: { readonly change: WorkflowMergeChange }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { summary, points } = change;
  return (
    <div className="mt-2 space-y-2.5 text-sm">
      {summary === null ? (
        <p className="text-muted-foreground">
          <T>
            The pull request has no summary that can be shown here. Open it to see what changes.
          </T>
        </p>
      ) : (
        <div className="space-y-2 border-s-2 border-border ps-3">
          <div>
            <h4 className="text-xs font-medium text-muted-foreground">
              <T>What changes</T>
            </h4>
            <p dir={textDirection(summary.changes)} className="break-words">
              {summary.changes}
            </p>
          </div>
          {summary.unsure === null ? null : (
            <div>
              <h4 className="text-xs font-medium text-muted-foreground">
                <T>What isn't certain</T>
              </h4>
              <p dir={textDirection(summary.unsure)} className="break-words">
                {summary.unsure}
              </p>
            </div>
          )}
          <p className="text-xs text-muted-foreground">
            <T>Written by the builder, checked by the reviewers</T>
          </p>
        </div>
      )}
      {points.length === 0 ? null : (
        <Collapsible open={open} onOpenChange={setOpen}>
          <CollapsibleTrigger className="flex items-center gap-1.5 rounded-sm text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                open && "rotate-90",
              )}
            />
            {gt`${plural({ count: points.length }, { one: part`${{ count: points.length }} small point from the reviewers`, other: part`${{ count: points.length }} small points from the reviewers` })}`}
          </CollapsibleTrigger>
          <CollapsiblePanel animate={false}>
            <ul className="mt-1.5 list-disc space-y-1 ps-8 text-xs">
              {points.map((point, index) => (
                // oxlint-disable-next-line react/no-array-index-key -- two reviewers can say the same, and the list never changes
                <li key={index} dir={textDirection(point)} className="break-words">
                  {point}
                </li>
              ))}
            </ul>
          </CollapsiblePanel>
        </Collapsible>
      )}
    </div>
  );
}

/** What a merge question's answer is for, commit and all, small below what the change does. */
export function WorkflowQuestionTarget({ body }: { readonly body: string | null }) {
  return body === null ? null : (
    <p className="mt-3 text-xs break-words text-muted-foreground">{body}</p>
  );
}

/**
 * Where a reason typed into a question's card is kept, when something around the card can replace
 * it before the answer is sent; without one, the card keeps its own.
 */
export const WorkflowAnswerDrafts = createContext<{
  readonly get: (key: string) => string | null;
  readonly set: (key: string, reason: string | null) => void;
} | null>(null);

/**
 * The dispatcher's advice under a question, with a button to answer `choice` with it as the
 * reason. It stays as first shown until the person asks for a newer one, so what they send is
 * always what they read.
 */
export function WorkflowAdvice(props: {
  readonly advice: NonNullable<WorkflowQuestion["advice"]>;
  /** Null when the question takes no advice as a reason. */
  readonly choice: string | null;
  readonly disabled: boolean;
  readonly onSend: (advice: string) => void;
}) {
  const gt = useGT();
  const { choice } = props;
  const [shown, setShown] = useState(props.advice.text);
  return (
    <div className="mt-2 rounded-md border border-dashed border-border px-2 py-1.5 text-xs break-words text-muted-foreground">
      <p>
        <span className="font-medium text-foreground">
          <T>The project's dispatcher advises:</T>
        </span>{" "}
        {shown}
      </p>
      {props.advice.text === shown ? null : (
        <button
          type="button"
          className="mt-1 cursor-pointer font-medium text-foreground hover:underline"
          onClick={() => setShown(props.advice.text)}
        >
          <T>Show its newer advice</T>
        </button>
      )}
      {choice === null ? null : (
        <div className="mt-1.5">
          <Button
            size="xs"
            variant="outline"
            disabled={props.disabled}
            onClick={() => props.onSend(shown)}
          >
            {gt`${{ choice }} with this advice`}
          </Button>
        </div>
      )}
    </div>
  );
}

/** Where a Yes that the owner's phone has to sign can be given: not here, which takes only a No. */
export function WorkflowSignedNote({ question }: { readonly question: WorkflowQuestion }) {
  if (question.signed === undefined) return null;
  return (
    <p className="my-2.5 text-sm font-medium">
      <T>Answer this on your phone</T>
    </p>
  );
}

/**
 * A question a run asked, drawn from its own request, with its choices to answer it right there.
 * The run's page, the Needs you list and a thread show this one card.
 */
export function WorkflowQuestionCard({
  environmentId,
  question,
  stepTitle,
  pictured,
  context,
  evidence,
  onOpenThread,
  onAnswered,
}: {
  readonly environmentId: EnvironmentId;
  readonly question: WorkflowQuestion;
  /** Its step's title, which can say where the run stands. */
  readonly stepTitle: string | null;
  /** The run's pictured steps, shown when it asks for them; null until the steps are read. */
  readonly pictured: ReadonlyArray<WorkflowPicturedStep> | null;
  /** Above the title: which project and ticket, where the card stands apart from its run. */
  readonly context?: ReactNode;
  /** Under the question: what the run did before it asked. */
  readonly evidence?: ReactNode;
  readonly onOpenThread: (thread: WorkflowThreadTarget) => void;
  /** Called once an answer given on this card was taken. */
  readonly onAnswered?: () => void;
}) {
  const gt = useGT();
  const view = readWorkflowQuestion(question);
  const drafts = useContext(WorkflowAnswerDrafts);
  const [ownReason, setOwnReason] = useState<string | null>(null);
  const draftKey = `${question.runId}:${question.name}:${question.askedAt}`;
  const reason = drafts === null ? ownReason : drafts.get(draftKey);
  const setReason = (next: string | null) =>
    drafts === null ? setOwnReason(next) : drafts.set(draftKey, next);
  const [busy, setBusy] = useState(false);
  const canAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(environmentId),
  );
  const answer = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "workflow answer",
  });
  const threadEnvironmentId =
    question.thread?.environmentId == null
      ? environmentId
      : EnvironmentId.make(question.thread.environmentId);
  const reachable =
    useWorkflowThreadOpen(environmentId, threadEnvironmentId).open !== "unavailable";
  const [reasonFor, setReasonFor] = useState<string | null>(null);
  const choose = async (choice: WorkflowQuestionChoice) => {
    if (busy) return;
    const given = reason?.trim() ?? "";
    // The server refuses it without a reason, so the field opens and says so instead.
    if (choice.requireReason && given === "") {
      setReasonFor(choice.value);
      if (reason === null) setReason("");
      return;
    }
    await send(choice.value, given);
  };
  const send = async (choice: string, given: string) => {
    if (busy) return;
    setBusy(true);
    const result = await answer({
      environmentId,
      input: workflowAnswerInput(question, choice, given),
    });
    setBusy(false);
    if (result._tag === "Success") onAnswered?.();
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not answer the question`,
        description: String(squashAtomCommandFailure(result)),
      }),
    );
  };
  return (
    <>
      {context}
      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className={cn("font-medium", WORKFLOW_TONE_TEXT.input)}>
          <T context="the workflow run waits on a person">Needs you</T>
        </span>
        <span>
          <T>
            asked{" "}
            <Var>
              <RelativeLabel value={question.askedAt} />
            </Var>{" "}
            · the run waits for you
          </T>
        </span>
      </p>
      <h3 className="mt-1 text-sm font-semibold break-words">{view.title}</h3>
      {stepTitle === null || stepTitle === view.title ? null : (
        <p className="mt-0.5 text-xs break-words text-muted-foreground">{stepTitle}</p>
      )}
      {view.change !== null ? (
        <WorkflowQuestionChange change={view.change} />
      ) : view.body ? (
        <ChatMarkdown text={view.body} cwd={undefined} className="mt-1 text-sm" />
      ) : null}
      {evidence}
      {view.pictures === null ? null : (
        <WorkflowQuestionPictures
          environmentId={environmentId}
          pictured={pictured}
          at={view.pictures.at}
        />
      )}
      {view.links.length === 0 ? null : (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {view.links.map((link) => (
            <Button
              key={`${link.label}:${link.url}`}
              size="sm"
              variant="outline"
              render={<a href={link.url} target="_blank" rel="noreferrer" />}
            >
              {link.label}
              <ExternalLinkIcon aria-hidden />
            </Button>
          ))}
        </div>
      )}
      {question.advice === undefined ? null : (
        <WorkflowAdvice
          key={draftKey}
          advice={question.advice}
          choice={view.adviceChoice}
          disabled={busy || !canAnswer}
          onSend={(advice) =>
            view.adviceChoice === null ? undefined : void send(view.adviceChoice, advice)
          }
        />
      )}
      {view.change === null ? null : <WorkflowQuestionTarget body={view.body} />}
      <WorkflowSignedNote question={question} />
      <div className="mt-2.5 flex flex-wrap items-start gap-2">
        {view.choices.map((choice, index) => (
          <div key={choice.value} className="flex flex-col items-start gap-1">
            <Button
              size="sm"
              variant={index === 0 && question.signed === undefined ? "default" : "outline"}
              disabled={busy || !canAnswer}
              onClick={() => void choose(choice)}
            >
              {choice.value}
            </Button>
            {choice.description === null ? null : (
              <span className="max-w-60 text-xs text-muted-foreground">{choice.description}</span>
            )}
          </div>
        ))}
      </div>
      {canAnswer ? null : (
        <p className="mt-2 text-xs text-muted-foreground">
          <T>You can read this question but not answer it here.</T>
        </p>
      )}
      {reason === null || (question.thread !== null && reachable) ? (
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {reason === null ? (
            <button
              type="button"
              disabled={busy}
              className="cursor-pointer hover:text-foreground disabled:cursor-default"
              onClick={() => setReason("")}
            >
              <T>Add a reason</T>
            </button>
          ) : null}
          {question.thread === null || !reachable ? null : (
            <button
              type="button"
              className="cursor-pointer hover:text-foreground"
              onClick={() => question.thread !== null && onOpenThread(question.thread)}
            >
              <T>Ask the agent first</T>
            </button>
          )}
        </div>
      ) : null}
      {reason === null ? null : (
        <div className="mt-2">
          <Input
            size="sm"
            autoFocus
            value={reason}
            dir={textDirection(reason) ?? "auto"}
            disabled={busy || !canAnswer}
            aria-label={gt`Reason for ${{ title: view.title }}`}
            placeholder={gt`Why, in a sentence. It goes with whichever answer you pick.`}
            onChange={(event) => setReason(event.currentTarget.value)}
          />
          {reasonFor === null || (reason?.trim() ?? "") !== "" ? null : (
            <p className="mt-1 text-xs text-muted-foreground">
              <T>
                <Var>{reasonFor}</Var> needs a reason.
              </T>
            </p>
          )}
        </div>
      )}
    </>
  );
}
