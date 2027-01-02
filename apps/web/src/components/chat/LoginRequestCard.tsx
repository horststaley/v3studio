import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  loginRequestAnswer,
  loginRequestAsks,
  loginRequestDraft,
  type LoginRequestItem,
  loginRequestMatch,
  loginRequestProblem,
  type LoginRequestSave,
  makePassword,
} from "@t3tools/client-runtime/login-request";
import {
  secretRequestPrivacyNote,
  type SecretRequestInput,
} from "@t3tools/client-runtime/secret-request";
import {
  type LoginDraft,
  type LoginProblem,
  loginLine,
  loginProblem,
} from "@t3tools/client-runtime/state/logins";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages, Var } from "gt-react";
import { KeyRoundIcon } from "lucide-react";
import { type ComponentProps, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { loginEnvironment } from "../../state/logins";
import { useProject } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SecretRequestField, useFillFromPaste } from "./SecretRequestCard";

const SILENT = {
  // The failure's cause holds the request; keep it out of the console.
  reportFailure: false,
  reportDefect: false,
} as const;
const randomBytes = (count: number) => crypto.getRandomValues(new Uint8Array(count));

/** An agent's card that asks for a login: the owner types it here and it goes to the server's store. */
export function LoginRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: LoginRequestItem;
  /** What the agent filled in was changed or added to. */
  readonly onBegun?: () => void;
  readonly onAnswered?: () => void;
}) {
  const { environmentId, item } = props;
  const gt = useGT();
  const m = useMessages();
  const id = useId();
  const answer = useAtomCommand(loginEnvironment.answerRequest, SILENT);
  const answerSecret = useAtomCommand(serverEnvironment.answerSecretRequest, SILENT);
  const canSave = useAtomValue(loginEnvironment.answerRequest.permissionAtom(environmentId));
  const logins = useEnvironmentQuery(loginEnvironment.list({ environmentId, input: {} })).data;
  const thread = useAtomValue(
    environmentThreadShells.threadShellAtom(scopeThreadRef(environmentId, item.threadId)),
  );
  const project = useProject(thread && scopeProjectRef(environmentId, thread.projectId));
  const [draft, setDraft] = useState(() => loginRequestDraft(item.login));
  const [isMade, setIsMade] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<LoginProblem | null>(null);
  // Two presses can both land before a render.
  const inFlight = useRef(false);
  const asks = loginRequestAsks(item.login);
  const match = loginRequestMatch(draft, logins?.logins ?? []);
  const update = (patch: Partial<LoginDraft>) => {
    setProblem(null);
    setDraft((current) => ({ ...current, ...patch }));
  };
  const edit = (patch: Partial<LoginDraft>) => {
    props.onBegun?.();
    update(patch);
  };
  const setPassword = (password: string, made = false) => {
    setIsMade(made);
    edit({ password });
  };
  const formRef = useRef<HTMLFormElement>(null);
  useFillFromPaste(environmentId, item.threadId, (value) => {
    if (inFlight.current || draft.password !== "") return false;
    flushSync(() => setPassword(value));
    formRef.current?.ownerDocument.getElementById(`${id}-password`)?.focus();
    return true;
  });

  const send = async (run: () => ReturnType<typeof answer | typeof answerSecret>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setProblem(null);
    // A password field that leaves the page with text in it can prompt to save a login, so the card
    // is emptied before it closes; a failed answer puts the values back.
    const { password, setupKey } = draft;
    update({ password: "", setupKey: "" });
    const result = await run().finally(() => {
      inFlight.current = false;
      setBusy(false);
    });
    if (result._tag === "Success") {
      props.onAnswered?.();
      return;
    }
    update({ password, setupKey });
    if (isAtomCommandInterrupted(result)) return;
    setProblem(loginRequestProblem(squashAtomCommandFailure(result), m));
  };
  const save = (how: LoginRequestSave) => {
    if (!canSave) return;
    const checked = loginRequestAnswer(item, draft, how);
    if (checked.input === undefined) return setProblem(loginProblem(checked.problem, m));
    void send(() => answer({ environmentId, input: checked.input }));
  };
  const decline = () =>
    void send(() =>
      answerSecret({
        environmentId,
        input: { threadId: item.threadId, turnItemId: item.id, answer: { type: "decline" } },
      }),
    );
  const field = (
    key: "name" | "sites" | "userName" | "password" | "setupKey",
    label: string,
    more: Partial<SecretRequestInput> = {},
  ) => (
    <div className="flex min-w-0 flex-col gap-1">
      <SecretRequestField
        id={`${id}-${key}`}
        input={{
          key,
          label,
          labelDirection: undefined,
          placeholder: "",
          secret: false,
          optional: false,
          autofill: null,
          ...more,
        }}
        label={label}
        prefix={null}
        value={draft[key]}
        disabled={busy}
        invalid={problem?.field === key}
        describedBy={`${id}-note ${id}-problem`}
        onChange={(value) => {
          if (key === "password") setPassword(value);
          else edit({ [key]: value });
        }}
      />
      {problem?.field === key ? <Problem id={`${id}-problem`} text={problem.text} /> : null}
    </div>
  );

  return (
    <form
      ref={formRef}
      data-v2-item-type={item.type}
      data-login-request
      className="flex min-w-0 flex-col rounded-xl border border-border/60 bg-card p-1"
      autoComplete="off"
      noValidate
      onSubmit={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || event.nativeEvent.isComposing || !event.isTrusted) return;
        // Replacing takes a press on its own button.
        if (event.target instanceof HTMLInputElement && match === undefined) save("new");
      }}
    >
      <div className="flex min-h-9 min-w-0 items-center gap-2 px-2.5 py-1.5">
        <KeyRoundIcon aria-hidden className="size-4 shrink-0 text-warning" />
        <p className="min-w-0 flex-1 text-sm font-medium wrap-anywhere text-foreground">
          {gt`An agent asks for a login for ${{ site: item.login.sites.join(", ") }}`}
        </p>
      </div>
      <div className="flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-background px-3 pt-2.5 pb-3">
        <div className="space-y-1 text-sm text-muted-foreground">
          {thread && project ? (
            <p className="wrap-anywhere">
              {gt`Asked for in the thread “${{ thread: thread.title }}”, of the project “${{ project: project.title }}”.`}
            </p>
          ) : null}
          <p className="wrap-anywhere">
            <T>
              Why, in the agent's words: <Var>{item.reason}</Var>
            </T>
          </p>
          <p>
            <T>The agent filled this in. Change what isn't right.</T>
          </p>
        </div>
        {field("name", gt`Name`)}
        {field("sites", gt`Sites`, { placeholder: "shop.example.com" })}
        {field("userName", gt`User name`, { autofill: "username" })}
        {field("password", gt`Password or key`, {
          secret: true,
          autofill: asks.isKey ? null : "password",
        })}
        {asks.isKey ? null : (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => setPassword(makePassword(randomBytes), true)}
            >
              <T>Make a strong password</T>
            </Button>
            {isMade ? (
              <p role="status" className="min-w-0 flex-1 text-xs text-muted-foreground">
                <T>Made on this device. Once saved, it can't be shown again.</T>
              </p>
            ) : null}
          </div>
        )}
        {asks.setupKey
          ? field("setupKey", gt`2-factor setup key, if it has one`, { secret: true })
          : null}
        {match === undefined ? null : (
          <p role="status" className="text-sm wrap-anywhere text-foreground">
            {gt`There is already a login for this site and user name: ${{ login: match.name }} (${{ about: loginLine(match) }}). Replacing its password or key leaves the rest of it as it is.`}
          </p>
        )}
        {problem !== null && problem.field === undefined ? (
          <Problem id={`${id}-problem`} text={problem.text} />
        ) : null}
        {canSave ? null : (
          <Problem id={`${id}-problem`} text={loginProblem("unconfirmed", m).text} />
        )}
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <p id={`${id}-note`} className="min-w-40 flex-1 text-xs text-muted-foreground">
            {secretRequestPrivacyNote(item, m)}
          </p>
          <PressButton variant="ghost-muted" disabled={busy} onPress={decline}>
            <T>Decline</T>
          </PressButton>
          {match === undefined ? (
            <PressButton disabled={busy || !canSave} aria-busy={busy} onPress={() => save("new")}>
              <T>Save login</T>
            </PressButton>
          ) : (
            <>
              <PressButton
                variant="outline"
                disabled={busy || !canSave}
                onPress={() => save("second")}
              >
                <T>Save a second login</T>
              </PressButton>
              <PressButton
                disabled={busy || !canSave}
                aria-busy={busy}
                onPress={() => save({ replace: match })}
              >
                <T>Replace its password or key</T>
              </PressButton>
            </>
          )}
        </div>
      </div>
    </form>
  );
}

function Problem({ id, text }: { readonly id: string; readonly text: string }) {
  return (
    <p id={id} role="alert" className="text-xs text-destructive">
      {text}
    </p>
  );
}

/** A password manager's extension may press a button in the form it filled; only a person's press counts. */
function PressButton({
  onPress,
  ...props
}: Omit<ComponentProps<typeof Button>, "type" | "onClick"> & { readonly onPress: () => void }) {
  return (
    <Button
      type="button"
      {...props}
      onClick={(event) => {
        if (event.isTrusted) onPress();
      }}
    />
  );
}
