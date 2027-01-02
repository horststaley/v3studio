import { useAtom, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  needsYouAbout,
  type NeedsYouItem,
  type NeedsYouQuestion,
  type NeedsYouThread,
} from "@t3tools/client-runtime/state/needs-you";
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
import {
  workflowPicturedSteps,
  workflowStepTitle,
  workflowSubjectOpens,
} from "@t3tools/client-runtime/workflows";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { StackActions, useNavigation } from "@react-navigation/native";
import { T, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { KeyboardScrollTarget } from "../../components/ui/KeyboardScrollView";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { needsYouDraftAtom } from "../../state/needs-you";
import {
  draftAfterAnswer,
  type NeedsYouDraft,
} from "@t3tools/client-runtime/state/needs-you-drafts";
import { environmentProjects } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { ThreadApprovalCard } from "../threads/ChildThreadApprovals";
import { LoginRequestCard } from "../threads/LoginRequestCard";
import { useWorkflowThreadOpener } from "../workflows/useWorkflowThreadOpener";
import { workflowSubjectProject } from "../workflows/WorkflowMarkdown";
import { WorkflowQuestionCard } from "../workflows/WorkflowQuestionCard";
import { useWorkflowSubjectOpener } from "../workflows/WorkflowSubject";

export function useNeedsYouProjectTitle(item: NeedsYouItem): string | null {
  const index = useAtomValue(
    environmentProjects.environmentProjectIndexAtom(item.projectEnvironmentId),
  );
  return item.projectId === null ? null : (index.get(item.projectId)?.title ?? null);
}

/** What the item asks, as the list and the screen reader say it. */
export function useNeedsYouTitle(item: NeedsYouItem | undefined): string {
  const gt = useGT();
  if (item === undefined) return "";
  if (item.kind === "question") return item.title;
  return item.request === "approval" ? gt`Waiting for your approval` : gt`Waiting for your answer`;
}

function Context(props: { readonly item: NeedsYouItem; readonly lines: ReadonlyArray<string> }) {
  const project = useNeedsYouProjectTitle(props.item);
  return (
    <View className="gap-0.5 px-5 pt-3">
      {project === null ? null : (
        <Text className="font-t3-medium text-xs text-foreground">{project}</Text>
      )}
      {[...new Set(props.lines)].map((line) => (
        <Text key={line} className="text-xs text-foreground-muted" numberOfLines={2}>
          {line}
        </Text>
      ))}
    </View>
  );
}

function QuestionCard({
  item,
  onAnswered,
}: {
  readonly item: NeedsYouQuestion;
  readonly onAnswered?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const navigation = useNavigation();
  const { environmentId, question } = item;
  const detail = useEnvironmentQuery(
    serverEnvironment.workflowRun({ environmentId, input: { runId: question.runId } }),
  );
  const canAnswer = useAtomValue(serverEnvironment.cancelWorkflowRun.permissionAtom(environmentId));
  const [draft, setDraft] = useAtom(needsYouDraftAtom(item.key));
  const threadOpener = useWorkflowThreadOpener(environmentId, (thread) =>
    navigation.dispatch(StackActions.push("Thread", thread)),
  );
  const subjectOpener = useWorkflowSubjectOpener(environmentId);
  const steps = detail.data?.run.runId === question.runId ? detail.data.steps : null;
  const askedAt = steps?.find((step) => step.name === question.name);
  // Only a ticket or pull request: a proposal's dispatcher thread is no subject of its own.
  const subject = item.subject === null ? undefined : item.run?.subject;
  const openSubject = subject === undefined ? null : subjectOpener(subject);
  const subjectOpens = subject === undefined ? null : workflowSubjectOpens(subject, m);
  const openThread = question.thread === null ? null : threadOpener(question.thread);
  return (
    <>
      <Context item={item} lines={needsYouAbout(item, locale)} />
      <View className="px-3.5 py-3">
        <WorkflowQuestionCard
          environmentId={environmentId}
          question={question}
          project={
            item.projectId === null
              ? workflowSubjectProject(environmentId, detail.data?.run.subject)
              : { environmentId: item.projectEnvironmentId, projectId: item.projectId }
          }
          canAnswer={canAnswer}
          onOpenThread={openThread === null ? null : () => openThread()}
          stepTitle={askedAt === undefined ? null : workflowStepTitle(askedAt)}
          pictured={workflowPicturedSteps(steps ?? undefined)}
          reason={draft?.kind === "reason" ? draft : null}
          onReason={(reason) => setDraft({ kind: "reason", ...reason })}
          onAnswered={() => {
            setDraft(null);
            onAnswered?.();
          }}
        />
      </View>
      <View className="flex-row flex-wrap gap-2 px-5 pb-3">
        <Button
          size="compact"
          label={gt`See the work`}
          onPress={() =>
            navigation.dispatch(
              StackActions.push("WorkflowRun", { environmentId, runId: question.runId }),
            )
          }
        />
        {openSubject === null || subjectOpens === null ? null : (
          <Button size="compact" label={subjectOpens} onPress={openSubject} />
        )}
      </View>
    </>
  );
}

function UserInputForm(props: {
  readonly item: NeedsYouThread;
  readonly input: ThreadPendingUserInput;
  readonly onAnswered?: () => void;
}) {
  const { item, input } = props;
  const gt = useGT();
  const canRespond = useEnvironmentScope(item.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, { reportFailure: false });
  const [draft, setDraft] = useAtom(needsYouDraftAtom(item.key));
  // A question that comes with an answer filled in, such as an editor's text, starts from it.
  const draftsOf = (current: NeedsYouDraft | null) =>
    seedUserInputDraftAnswers<PendingUserInputDraftAnswer>(
      input.questions,
      current?.kind === "answers" && current.requestId === input.requestId ? current.answers : {},
    );
  const drafts = draftsOf(draft);
  const [sending, setSending] = useState(false);
  // Taken in the handler itself: a second tap can land before the sending state renders.
  const sendingNow = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const answers = buildPendingUserInputAnswers(input.questions, drafts);
  const update = (id: string, next: PendingUserInputDraftAnswer) =>
    setDraft((current) => ({
      kind: "answers",
      requestId: input.requestId,
      answers: { ...draftsOf(current), [id]: next },
    }));
  const send = async () => {
    if (answers === null || sendingNow.current || !canRespond) return;
    sendingNow.current = true;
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
    sendingNow.current = false;
    setSending(false);
    if (result._tag === "Success") {
      setDraft((current) => draftAfterAnswer(current, input.requestId));
      props.onAnswered?.();
    }
  };
  return (
    <View className="gap-4">
      {input.questions.map((question) => {
        const draft = drafts[question.id];
        return (
          <View key={question.id} className="gap-2">
            <Text className="font-t3-medium text-xs text-foreground-muted">{question.header}</Text>
            <Text className="text-sm text-foreground">{question.question}</Text>
            {question.options.map((option) => {
              const value = option.value ?? option.label.trim();
              const selected = isPendingUserInputOptionSelected(question, draft, value);
              const disabled = sending || !canRespond;
              return (
                <Pressable
                  key={value}
                  accessibilityRole={question.multiSelect ? "checkbox" : "radio"}
                  accessibilityLabel={option.label}
                  accessibilityHint={option.description}
                  accessibilityState={{ checked: selected, disabled }}
                  disabled={disabled}
                  onPress={() =>
                    update(
                      question.id,
                      togglePendingUserInputOptionSelection(question, draft, value),
                    )
                  }
                  className={cn(
                    "min-h-[44px] w-full flex-row items-center justify-center rounded-full px-6 active:opacity-70",
                    selected ? "bg-primary" : "bg-secondary",
                    disabled && "opacity-50",
                  )}
                >
                  <Text
                    className={cn(
                      "font-t3-medium text-sm",
                      selected ? "text-primary-foreground" : "text-secondary-foreground",
                    )}
                  >
                    {option.label}
                  </Text>
                </Pressable>
              );
            })}
            {question.allowCustomAnswer === false ? null : (
              <KeyboardScrollTarget>
                <TextInput
                  value={draft?.customAnswer ?? ""}
                  editable={!sending && canRespond}
                  accessibilityLabel={gt`Answer to ${{ header: question.header }}`}
                  placeholder={gt`Or write your own answer`}
                  onChangeText={(text) =>
                    update(question.id, setPendingUserInputCustomAnswer(question, draft, text))
                  }
                />
              </KeyboardScrollTarget>
            )}
          </View>
        );
      })}
      <Button
        tone="primary"
        fullWidth
        label={gt`Send answer`}
        loading={sending}
        disabled={answers === null || !canRespond}
        onPress={() => void send()}
      />
      {canRespond ? null : (
        <Text className="text-xs text-foreground-muted">
          <T>You can read this question but not answer it here.</T>
        </Text>
      )}
      {error === null ? null : (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      )}
    </View>
  );
}

function ThreadCard({
  item,
  onAnswered,
}: {
  readonly item: NeedsYouThread;
  readonly onAnswered?: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const ref = scopeThreadRef(item.environmentId, item.thread.id);
  const requests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(ref));
  const approval = requests?.approvals[0];
  const input = requests?.userInputs[0];
  const login = useAtomValue(environmentThreadDetails.pendingLoginRequestAtom(ref));
  const [, setDraft] = useAtom(needsYouDraftAtom(item.key));
  // A question answered by a message, or one the provider can no longer take, is the thread's.
  const answerable =
    input !== undefined && input.responseCapability === "live" && input.responseMode === undefined;
  return (
    <>
      <Context item={item} lines={[item.thread.title]} />
      {requests === null ? (
        <Text className="px-5 py-3 text-sm text-foreground-muted">
          <T>Loading…</T>
        </Text>
      ) : approval !== undefined ? (
        <ThreadApprovalCard
          key={approval.requestId}
          entry={{ thread: ref, title: item.thread.title, approval }}
          onAnswered={onAnswered}
        />
      ) : answerable ? (
        <View className="px-5 py-3">
          <UserInputForm key={input.requestId} item={item} input={input} onAnswered={onAnswered} />
        </View>
      ) : login !== null ? (
        <View className="px-3.5 pt-3">
          <LoginRequestCard
            key={login.id}
            environmentId={item.environmentId}
            item={login}
            onBegun={() => setDraft({ kind: "login" })}
            onAnswered={() => {
              setDraft(null);
              onAnswered?.();
            }}
          />
        </View>
      ) : (
        <Text className="px-5 py-3 text-sm text-foreground">
          <T>This thread waits for you. Its request is answered in the thread.</T>
        </Text>
      )}
      <View className="px-5 pb-3">
        <Button
          tone="text"
          label={gt`Open thread`}
          onPress={() => navigation.dispatch(StackActions.push("Thread", ref))}
        />
      </View>
    </>
  );
}

/** One waiting item, answered in place from the real request. */
export function NeedsYouCard({
  item,
  onAnswered,
}: {
  readonly item: NeedsYouItem;
  /** Called once an answer given on this card was taken. */
  readonly onAnswered?: () => void;
}) {
  return item.kind === "question" ? (
    <QuestionCard key={item.key} item={item} onAnswered={onAnswered} />
  ) : (
    <ThreadCard key={item.key} item={item} onAnswered={onAnswered} />
  );
}
