import { useAtom, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { NeedsYouThread } from "@t3tools/client-runtime/state/needs-you";
import {
  draftAfterAnswer,
  type NeedsYouDraft,
} from "@t3tools/client-runtime/state/needs-you-drafts";
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  seedUserInputDraftAnswers,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { needsYouDraftAtom } from "../../state/needsYou";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "../../textDirection";
import { ThreadApprovalCard } from "../chat/ChildThreadApprovals";
import { LoginRequestCard } from "../chat/LoginRequestCard";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

/** A thread's waiting request, drawn from the request itself, answered here when it can be. */
export function NeedsYouThreadCard({
  item,
  onOpenThread,
  onAnswered,
}: {
  readonly item: NeedsYouThread;
  readonly onOpenThread: () => void;
  readonly onAnswered: () => void;
}) {
  const ref = scopeThreadRef(item.environmentId, item.thread.id);
  const requests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(ref));
  const approval = requests?.approvals[0];
  const input = requests?.userInputs[0];
  const login = useAtomValue(environmentThreadDetails.pendingLoginRequestAtom(ref));
  const [, setDraft] = useAtom(needsYouDraftAtom(item.key));
  const openThread = (
    <Button size="sm" variant="outline" onClick={onOpenThread}>
      <T>Open thread</T>
    </Button>
  );
  if (requests === null) {
    return (
      <p className="text-sm text-muted-foreground" role="status">
        <T>Loading…</T>
      </p>
    );
  }
  if (approval !== undefined) {
    return (
      <div className="space-y-3">
        <ThreadApprovalCard
          key={approval.requestId}
          entry={{ thread: ref, title: item.thread.title, approval }}
          onAnswered={onAnswered}
        />
        {openThread}
      </div>
    );
  }
  // A question answered by a message, or one the provider can no longer take, is the thread's.
  if (
    input !== undefined &&
    input.responseCapability === "live" &&
    input.responseMode === undefined
  ) {
    // Keyed by request: the next question may reuse this one's question ids, never its drafts.
    return (
      <UserInputForm
        key={input.requestId}
        item={item}
        input={input}
        openThread={openThread}
        onAnswered={onAnswered}
      />
    );
  }
  if (login !== null) {
    return (
      <div className="space-y-3">
        <LoginRequestCard
          key={login.id}
          environmentId={item.environmentId}
          item={login}
          onBegun={() => setDraft({ kind: "login" })}
          onAnswered={() => {
            setDraft(null);
            onAnswered();
          }}
        />
        {openThread}
      </div>
    );
  }
  return (
    <div className="space-y-3">
      <p className="text-sm">
        <T>This thread waits for you. Its request is answered in the thread.</T>
      </p>
      {openThread}
    </div>
  );
}

function UserInputForm({
  item,
  input,
  openThread,
  onAnswered,
}: {
  readonly item: NeedsYouThread;
  readonly input: ThreadPendingUserInput;
  readonly openThread: React.ReactNode;
  readonly onAnswered: () => void;
}) {
  const gt = useGT();
  const canRespond = useEnvironmentScope(item.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, { reportFailure: false });
  // A question that comes with an answer filled in, such as an editor's text, starts from it.
  const [draft, setDraft] = useAtom(needsYouDraftAtom(item.key));
  const draftsOf = (current: NeedsYouDraft | null) =>
    seedUserInputDraftAnswers<PendingUserInputDraftAnswer>(
      input.questions,
      current?.kind === "answers" && current.requestId === input.requestId ? current.answers : {},
    );
  const drafts = draftsOf(draft);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answers = buildPendingUserInputAnswers(input.questions, drafts);
  const update = (id: string, next: PendingUserInputDraftAnswer) =>
    setDraft((current) => ({
      kind: "answers",
      requestId: input.requestId,
      answers: { ...draftsOf(current), [id]: next },
    }));
  const send = async () => {
    if (answers === null || sending || !canRespond) return;
    setSending(true);
    setError(null);
    const result = await respond({
      environmentId: item.environmentId,
      input: { threadId: item.thread.id, requestId: input.requestId, answers },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(failure instanceof Error ? failure.message : gt`Could not send the answer.`);
    }
    setSending(false);
    if (result._tag === "Success") {
      setDraft((current) => draftAfterAnswer(current, input.requestId));
      onAnswered();
    }
  };
  return (
    <div className="space-y-4">
      {input.questions.map((question) => {
        const draft = drafts[question.id];
        return (
          <fieldset key={question.id} className="space-y-2">
            <legend className="text-xs font-medium text-muted-foreground">{question.header}</legend>
            <p className="text-sm break-words">{question.question}</p>
            {question.options.length === 0 ? null : (
              <div className="flex flex-wrap gap-2">
                {question.options.map((option) => {
                  const value = option.value ?? option.label;
                  const selected = isPendingUserInputOptionSelected(question, draft, value);
                  return (
                    <Button
                      key={value}
                      size="sm"
                      variant={selected ? "default" : "outline"}
                      aria-pressed={selected}
                      title={option.description}
                      disabled={sending || !canRespond}
                      onClick={() =>
                        update(
                          question.id,
                          togglePendingUserInputOptionSelection(question, draft, value),
                        )
                      }
                    >
                      {option.label}
                    </Button>
                  );
                })}
              </div>
            )}
            {question.allowCustomAnswer === false ? null : (
              <Input
                size="sm"
                value={draft?.customAnswer ?? ""}
                dir={textDirection(draft?.customAnswer ?? "") ?? "auto"}
                disabled={sending || !canRespond}
                aria-label={gt`Answer to ${{ header: question.header }}`}
                placeholder={gt`Or write your own answer`}
                onChange={(event) =>
                  update(
                    question.id,
                    setPendingUserInputCustomAnswer(question, draft, event.currentTarget.value),
                  )
                }
              />
            )}
          </fieldset>
        );
      })}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          disabled={answers === null || sending || !canRespond}
          onClick={() => void send()}
        >
          <T>Send answer</T>
        </Button>
        {openThread}
      </div>
      {canRespond ? null : (
        <p className="text-xs text-muted-foreground">
          <T>You can read this question but not answer it here.</T>
        </p>
      )}
      {error === null ? null : (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
