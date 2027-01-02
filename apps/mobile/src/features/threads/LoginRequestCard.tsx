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
  loginRequestSignIn,
  loginRequestUse,
  makePassword,
} from "@t3tools/client-runtime/login-request";
import { secretRequestPrivacyNote } from "@t3tools/client-runtime/secret-request";
import {
  type LoginDraft,
  type LoginProblem,
  loginLine,
  loginProblem,
  typedLoginSites,
} from "@t3tools/client-runtime/state/logins";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as ExpoCrypto from "expo-crypto";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { type ComponentProps, useRef, useState } from "react";
import { Keyboard, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { KeyboardScrollTarget } from "../../components/ui/KeyboardScrollView";
import { signYes } from "../../native/yesKey";
import { appAtomRegistry } from "../../state/atom-registry";
import { useProject, useThreadShell } from "../../state/entities";
import { loginEnvironment } from "../../state/logins";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { phoneKeyAtom, readPhoneKeyAgain } from "../signed-yes/phoneKey";
import { signLoginOnce } from "../signed-yes/signLoginOnce";
import { type FieldFocusChange, SecretRequestField, useFillFromPaste } from "./SecretRequestCard";

const SILENT = {
  // The failure's cause holds the request; keep it out of the console.
  reportFailure: false,
  reportDefect: false,
} as const;
const NO_FOCUS_CHANGE: FieldFocusChange = () => {};

/** An agent's card that asks for a login: the owner types it here and it goes to the server's store. */
export function LoginRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: LoginRequestItem;
  readonly onFieldFocusChange?: FieldFocusChange;
  /** What the agent filled in was changed or added to. */
  readonly onBegun?: () => void;
  readonly onAnswered?: () => void;
}) {
  const { environmentId, item } = props;
  const gt = useGT();
  const m = useMessages();
  const answer = useAtomCommand(loginEnvironment.answerRequest, SILENT);
  const answerSecret = useAtomCommand(serverEnvironment.answerSecretRequest, SILENT);
  const answerQuestion = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "workflow answer",
    reportFailure: false,
  });
  const canSave = useAtomValue(loginEnvironment.answerRequest.permissionAtom(environmentId));
  const canAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(environmentId),
  );
  const logins = useEnvironmentQuery(loginEnvironment.list({ environmentId, input: {} })).data;
  const key = useAtomValue(phoneKeyAtom);
  const thread = useThreadShell(scopeThreadRef(environmentId, item.threadId));
  const project = useProject(thread && scopeProjectRef(environmentId, thread.projectId));
  const asker = { thread: thread?.title ?? "", project: project?.title ?? "" };
  const [draft, setDraft] = useState(() => loginRequestDraft(item.login));
  const [isMade, setIsMade] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<LoginProblem | null>(null);
  // A second tap can land before the busy state renders.
  const inFlight = useRef(false);
  const asks = loginRequestAsks(item.login);
  const match = loginRequestMatch(draft, logins?.logins ?? []);
  // Offered only where this phone can sign that Yes itself, for which it must know who asks.
  const signIn =
    thread &&
    project &&
    AsyncResult.isSuccess(key) &&
    key.value !== null &&
    canAnswer &&
    !asks.isKey
      ? loginRequestSignIn(item.login, match?.sites ?? typedLoginSites(draft.sites))
      : undefined;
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
  useFillFromPaste(environmentId, item.threadId, (value) => {
    if (inFlight.current || draft.password !== "") return false;
    setPassword(value);
    return true;
  });

  const send = async (run: () => ReturnType<typeof answer | typeof answerSecret>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    Keyboard.dismiss();
    setBusy(true);
    // iOS offers to save a masked field that leaves the screen with text in it, so the card is
    // emptied before it closes; a failed answer puts the values back.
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
  const save = (how: LoginRequestSave, once?: typeof signIn) => {
    const checked = loginRequestAnswer(item, draft, how, once !== undefined);
    if (checked.input === undefined) return setProblem(loginProblem(checked.problem, m));
    void send(async () => {
      const result = await answer({ environmentId, input: checked.input });
      // Goes on without the card, which closes as soon as the login is saved.
      if (result._tag === "Success" && once !== undefined) {
        void signLoginOnce(loginRequestUse(item, once, result.value, asker), {
          registry: appAtomRegistry,
          live: serverEnvironment.workflowsLive({ environmentId, input: {} }),
          sign: signYes,
          send: (input) => answerQuestion({ environmentId, input }),
        }).then((signed) => {
          if (signed === "gone") readPhoneKeyAgain();
        });
      }
      return result;
    });
  };

  const field = (
    name: "name" | "sites" | "userName" | "password" | "setupKey",
    label: string,
    more: Partial<ComponentProps<typeof SecretRequestField>> = {},
  ) => (
    <KeyboardScrollTarget className="gap-1">
      <SecretRequestField
        label={label}
        labelDirection={undefined}
        accessibilityLabel={label}
        placeholder=""
        secret={false}
        value={draft[name]}
        editable={!busy}
        onChangeText={(value) => {
          if (name === "password") setPassword(value);
          else edit({ [name]: value });
        }}
        onSubmitEditing={() => {}}
        onFieldFocusChange={props.onFieldFocusChange ?? NO_FOCUS_CHANGE}
        {...more}
      />
      {problem?.field === name ? <Problem text={problem.text} /> : null}
    </KeyboardScrollTarget>
  );
  const disabled = busy || !canSave;

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="gap-1">
        <Text className="font-t3-bold text-base text-foreground">
          {gt`An agent asks for a login for ${{ site: item.login.sites.join(", ") }}`}
        </Text>
        {thread && project ? (
          <Text className="text-sm leading-5 text-foreground-muted">
            {gt`Asked for in the thread “${{ thread: asker.thread }}”, of the project “${{ project: asker.project }}”.`}
          </Text>
        ) : null}
        <Text className="text-sm leading-5 text-foreground-muted" selectable>
          <T>
            Why, in the agent's words: <Var>{item.reason}</Var>
          </T>
        </Text>
        <Text className="text-sm leading-5 text-foreground-muted">
          <T>The agent filled this in. Change what isn't right.</T>
        </Text>
      </View>
      {field("name", gt`Name`)}
      {field("sites", gt`Sites`, { placeholder: "shop.example.com" })}
      {field("userName", gt`User name`, { autofill: "username" })}
      {field("password", gt`Password or key`, {
        secret: true,
        saving: busy,
        autofill: asks.isKey ? null : "password",
      })}
      {asks.isKey ? null : (
        <View className="gap-1.5">
          <Button
            size="compact"
            label={gt`Make a strong password`}
            disabled={busy}
            onPress={() =>
              setPassword(
                makePassword((count) => ExpoCrypto.getRandomBytes(count)),
                true,
              )
            }
          />
          {isMade ? (
            <Text accessibilityLiveRegion="polite" className="text-xs text-foreground-muted">
              <T>Made on this device. Once saved, it can't be shown again.</T>
            </Text>
          ) : null}
        </View>
      )}
      {/* Shown as it is typed: with two masked fields iOS takes the card for a new account's form,
          and fills both with a password it makes up. */}
      {asks.setupKey ? field("setupKey", gt`2-factor setup key, if it has one`) : null}
      {match === undefined ? null : (
        <Text accessibilityLiveRegion="polite" className="text-sm leading-5 text-foreground">
          {gt`There is already a login for this site and user name: ${{ login: match.name }} (${{ about: loginLine(match) }}). Replacing its password or key leaves the rest of it as it is.`}
        </Text>
      )}
      {problem !== null && problem.field === undefined ? <Problem text={problem.text} /> : null}
      {canSave ? null : <Problem text={loginProblem("unconfirmed", m).text} />}
      <View className="gap-2">
        {signIn === undefined ? null : (
          <>
            <Text className="text-sm leading-5 text-foreground-muted">
              {gt`Signing in once is for ${{ site: signIn.site }}, in the tab the agent has open there.`}
            </Text>
            <Button
              fullWidth
              tone="primary"
              label={
                match === undefined
                  ? gt`Save, and let it sign in once`
                  : gt`Replace, and let it sign in once`
              }
              disabled={disabled}
              onPress={() => save(match === undefined ? "new" : { replace: match }, signIn)}
            />
          </>
        )}
        <Button
          fullWidth
          tone={signIn === undefined ? "primary" : "secondary"}
          label={match === undefined ? gt`Save login` : gt`Replace its password or key`}
          disabled={disabled}
          onPress={() => save(match === undefined ? "new" : { replace: match })}
        />
        {match === undefined ? null : (
          <Button
            fullWidth
            label={gt`Save a second login`}
            disabled={disabled}
            onPress={() => save("second")}
          />
        )}
        <Button
          fullWidth
          tone="text"
          label={gt({ context: "verb, refuses the secret request" })`Decline`}
          disabled={busy}
          onPress={() =>
            void send(() =>
              answerSecret({
                environmentId,
                input: {
                  threadId: item.threadId,
                  turnItemId: item.id,
                  answer: { type: "decline" },
                },
              }),
            )
          }
        />
      </View>
      <Text className="text-xs text-foreground-muted">{secretRequestPrivacyNote(item, m)}</Text>
    </View>
  );
}

function Problem({ text }: { readonly text: string }) {
  return (
    <Text
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      className="text-sm text-danger-foreground"
    >
      {text}
    </Text>
  );
}
