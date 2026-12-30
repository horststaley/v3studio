import {
  type LoginDraft,
  type LoginProblem,
  loginDraft,
  loginProblem,
  loginSaveInput,
} from "@t3tools/client-runtime/state/logins";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LoginSummary } from "@t3tools/contracts/login";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Keyboard } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Sheet } from "../../components/ui/Sheet";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { loginEnvironment } from "../../state/logins";
import { useAtomCommand } from "../../state/use-atom-command";

/** Adds a login, or changes or deletes one. What is saved is replaced, never shown. */
export function LoginSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly login: LoginSummary | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, login } = props;
  const save = useAtomCommand(loginEnvironment.save, { reportFailure: false });
  const remove = useAtomCommand(loginEnvironment.remove, { reportFailure: false });
  const [draft, setDraft] = useState(() => loginDraft(login));
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(true);
  const [problem, setProblem] = useState<LoginProblem | null>(null);
  const update = (patch: Partial<LoginDraft>) => {
    setProblem(null);
    setDraft((current) => ({ ...current, ...patch }));
  };

  const settle = (result: Awaited<ReturnType<typeof save>>) => {
    setBusy(false);
    if (result._tag === "Success") setOpen(false);
    else setProblem(loginProblem(squashAtomCommandFailure(result), m));
  };
  const submit = async () => {
    Keyboard.dismiss();
    if (busy) return;
    const checked = loginSaveInput(draft, login);
    if (checked.input === undefined) return setProblem(loginProblem(checked.problem, m));
    setBusy(true);
    settle(await save({ environmentId, input: checked.input }));
  };
  const deleteLogin = async (id: LoginSummary["id"]) => {
    setBusy(true);
    settle(await remove({ environmentId, input: { id } }));
  };
  const inCode = problem?.field === "setupKey";

  return (
    <Sheet
      title={login === null ? gt`Add a login` : gt`Edit ${{ login: login.name }}`}
      fullHeight
      open={open}
      dismissDisabled={busy}
      confirm={{ label: gt`Save`, loading: busy, onPress: () => void submit() }}
      onClose={props.onClose}
    >
      <SheetFormScrollView>
        <ListSection
          separated
          problem={inCode ? undefined : problem?.text}
          footer={gt`Separate several sites with commas. For an API key, leave the user name empty and put the key in the password field.`}
        >
          <ListInputRow
            label={gt`Name`}
            value={draft.name}
            placeholder={gt`Shop`}
            disabled={busy}
            onChangeText={(name) => update({ name })}
          />
          <ListInputRow
            label={gt`Sites`}
            value={draft.sites}
            keyboard="url"
            placeholder="shop.example.com"
            disabled={busy}
            onChangeText={(sites) => update({ sites })}
          />
          <ListInputRow
            label={gt`User name`}
            value={draft.userName}
            keyboard="verbatim"
            secret={false}
            autofill="username"
            disabled={busy}
            onChangeText={(userName) => update({ userName })}
          />
          <ListInputRow
            label={gt`Password or key`}
            value={draft.password}
            secret
            autofill="password"
            stored={login !== null}
            saving={busy || !open}
            disabled={busy}
            onChangeText={(password) => update({ password })}
          />
        </ListSection>
        <ListSection
          separated
          title={gt`2-factor codes, if the site asks for them`}
          problem={inCode ? problem?.text : undefined}
          footer={gt`The key a site shows beside its QR code, or its otpauth:// link. The server makes the codes from it.`}
        >
          <ListInputRow
            label={gt`Setup key`}
            value={draft.setupKey}
            // Shown as it is typed: with two masked fields iOS takes the form for a new account's, and
            // fills both with a password it makes up.
            secret={false}
            stored={login?.hasCode === true}
            saving={busy || !open}
            disabled={busy || draft.removeCode}
            onChangeText={(setupKey) => update({ setupKey })}
          />
          {login?.hasCode === true ? (
            <ListToggleRow
              label={gt`Remove the 2-factor key`}
              value={draft.removeCode}
              disabled={busy}
              onValueChange={(removeCode) => update({ removeCode, setupKey: "" })}
            />
          ) : null}
        </ListSection>
        {login === null ? null : (
          <ListSection>
            <ListActionRow
              icon="trash"
              tone="danger"
              label={gt`Delete login`}
              disabled={busy}
              onPress={() =>
                void Dialog.confirm({
                  title: gt`Delete ${{ login: login.name }}?`,
                  message: gt`Only a copy of the store you downloaded still has it.`,
                  confirmText: gt`Delete`,
                  destructive: true,
                  onConfirm: () => void deleteLogin(login.id),
                })
              }
            />
          </ListSection>
        )}
      </SheetFormScrollView>
    </Sheet>
  );
}
