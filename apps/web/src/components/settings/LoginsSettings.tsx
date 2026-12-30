import { useAtomValue } from "@effect/atom-react";
import { formatRelativeTimeSentence, loginUsedAgo } from "@t3tools/client-runtime/relative-time";
import {
  LOGIN_FILE_NAME,
  LOGIN_STORE_INSTALL_COMMAND,
  type LoginDraft,
  loginDraft,
  loginFailureText,
  loginLine,
  type LoginProblem,
  loginProblem,
  loginSaveInput,
  loginYesRow,
} from "@t3tools/client-runtime/state/logins";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LoginSummary } from "@t3tools/contracts/login";
import { T, useGT, useMessages, Var } from "gt-react";
import { KeyRoundIcon, PlusIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useNowMinute } from "../../hooks/useNowMinute";
import { ensureLocalApi } from "../../localApi";
import type { EnvironmentPresentation } from "../../state/environments";
import { loginEnvironment } from "../../state/logins";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { PageEmptyState } from "../PageEmptyState";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Skeleton } from "../ui/skeleton";
import { toastManager } from "../ui/toast";
import { SecretInput } from "./SecretInput";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

/** Settings → Logins: what the server's own store keeps for its agents to sign in with. */
export function LoginsSettingsPanel() {
  const setting = useSearchableSetting();
  const { environment } = useSettingsScope();
  const connected = environment?.connection.phase === "connected";
  const note = !connected ? (
    <T>Connect an environment to see its logins.</T>
  ) : environment.serverConfig !== null &&
    environment.serverConfig.environment.capabilities.logins !== true ? (
    <T>
      Update V3 Studio on <Var>{environment.label}</Var> to keep logins there.
    </T>
  ) : null;
  return (
    <SettingsPageContainer>
      {connected && note === null ? (
        <EnvironmentLogins key={environment.environmentId} environment={environment} />
      ) : (
        <SettingsSection {...setting("logins")}>
          <p className="px-4 py-3 text-sm text-muted-foreground">{note}</p>
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}

function EnvironmentLogins({ environment }: { readonly environment: EnvironmentPresentation }) {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const { environmentId } = environment;
  const query = useEnvironmentQuery(loginEnvironment.list({ environmentId, input: {} }));
  const canChange = useAtomValue(loginEnvironment.save.permissionAtom(environmentId));
  const remove = useAtomCommand(loginEnvironment.remove, { reportFailure: false });
  const readFile = useAtomCommand(loginEnvironment.file, { reportFailure: false });
  const endYeses = useAtomCommand(loginEnvironment.endYeses, { reportFailure: false });
  const now = Date.parse(`${useNowMinute()}:00.000Z`);
  // `null` is the form for a new login.
  const [editing, setEditing] = useState<LoginSummary | null | undefined>(undefined);

  const failed = (title: string, error: unknown) =>
    toastManager.add({ type: "error", title, description: loginFailureText(error, m) });
  const deleteLogin = async (login: LoginSummary) => {
    const sure = await ensureLocalApi().dialogs.confirm(
      `${gt`Delete ${{ login: login.name }}?`}\n\n${gt`Only a copy of the store you downloaded still has it.`}`,
      { variant: "destructive", confirmLabel: gt`Delete` },
    );
    if (!sure) return;
    const result = await remove({ environmentId, input: { id: login.id } });
    if (result._tag === "Failure")
      failed(gt`Could not delete ${{ login: login.name }}`, squashAtomCommandFailure(result));
  };
  const endAll = async () => {
    const result = await endYeses({ environmentId, input: {} });
    if (result._tag === "Failure")
      failed(gt`Could not end your Yeses`, squashAtomCommandFailure(result));
  };
  const downloadFile = async () => {
    const result = await readFile({ environmentId, input: {} });
    if (result._tag === "Failure")
      return failed(gt`Could not download the logins`, squashAtomCommandFailure(result));
    const url = URL.createObjectURL(new Blob([result.value.file]));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = LOGIN_FILE_NAME;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  const list = query.data;
  const add = (
    <Button size="xs" variant="outline" onClick={() => setEditing(null)}>
      <PlusIcon className="size-3" aria-hidden />
      <T>Add login</T>
    </Button>
  );
  if (query.error !== null && list === null) {
    return (
      <SettingsSection {...setting("logins")}>
        <SettingsRow
          title={gt`The logins could not be read`}
          description={loginFailureText(query.failure, m) ?? query.error}
          control={
            <Button size="xs" variant="outline" onClick={query.refresh}>
              <T>Try again</T>
            </Button>
          }
        />
      </SettingsSection>
    );
  }
  if (list === null) {
    return (
      <SettingsSection {...setting("logins")}>
        <div className="px-4 py-3">
          <Skeleton className="h-9 w-full" />
        </div>
      </SettingsSection>
    );
  }
  if (list.store !== "ready") {
    return (
      <SettingsSection {...setting("logins")}>
        <div className="px-4 py-10">
          <NoStore label={environment.label} unsupported={list.store === "unsupported"} />
        </div>
      </SettingsSection>
    );
  }
  const yeses = (list.yeses ?? []).filter(({ until }) => Date.parse(until) > now);
  return (
    <>
      <SettingsSection
        {...setting("logins")}
        headerAction={canChange && list.logins.length > 0 ? add : null}
      >
        {list.logins.length === 0 ? (
          <div className="px-4 py-10">
            <PageEmptyState
              icon={<KeyRoundIcon />}
              title={<T>No logins yet</T>}
              description={
                <T>
                  Keep the logins and API keys your agents may use here. They are encrypted on the
                  server, and a saved password is never shown again.
                </T>
              }
            >
              {canChange ? add : null}
            </PageEmptyState>
          </div>
        ) : (
          list.logins.map((login) => (
            <SettingsRow
              key={login.id}
              title={
                <span className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 wrap-anywhere">{login.name}</span>
                  {login.hasCode ? (
                    <Badge variant="outline" size="sm">
                      <T>2-factor</T>
                    </Badge>
                  ) : null}
                </span>
              }
              description={
                <span className="wrap-anywhere">
                  {loginLine(login)}
                  {login.lastUse === undefined ? null : (
                    <span className="block">
                      {formatRelativeTimeSentence(
                        login.lastUse.at,
                        loginUsedAgo(login.lastUse.thread, login.lastUse.project),
                        m,
                        now,
                      )}
                    </span>
                  )}
                </span>
              }
              control={
                canChange ? (
                  <div className="flex items-center gap-1">
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label={gt`Edit ${{ login: login.name }}`}
                      onClick={() => setEditing(login)}
                    >
                      <T>Edit</T>
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label={gt`Delete ${{ login: login.name }}`}
                      onClick={() => void deleteLogin(login)}
                    >
                      <T>Delete</T>
                    </Button>
                  </div>
                ) : null
              }
            />
          ))
        )}
      </SettingsSection>
      {yeses.length === 0 ? null : (
        <SettingsSection
          title={gt`Your Yeses that still hold`}
          headerAction={
            canChange ? (
              <Button size="xs" variant="outline" onClick={() => void endAll()}>
                <T>End them all</T>
              </Button>
            ) : null
          }
        >
          {yeses.map((yes) => {
            const { label, description } = loginYesRow(yes, list.logins, m, now);
            return (
              <SettingsRow
                key={[yes.loginId, yes.site, yes.thread, yes.until].join(" ")}
                title={<span className="wrap-anywhere">{label}</span>}
                description={<span className="wrap-anywhere">{description}</span>}
              />
            );
          })}
        </SettingsSection>
      )}
      <SettingsSection {...setting("logins-copy")}>
        <SettingsRow
          title={gt`Download the encrypted file`}
          description={gt`Keep a copy elsewhere. Only the recovery key shown when the store was made can open it.`}
          control={
            <Button size="xs" variant="outline" onClick={() => void downloadFile()}>
              <T>Download</T>
            </Button>
          }
        />
      </SettingsSection>
      <Dialog
        open={editing !== undefined}
        onOpenChange={(open) => {
          if (!open) setEditing(undefined);
        }}
      >
        <DialogPopup className="max-w-lg">
          {editing === undefined ? null : (
            <LoginForm
              environmentId={environmentId}
              login={editing}
              onClose={() => setEditing(undefined)}
            />
          )}
        </DialogPopup>
      </Dialog>
    </>
  );
}

function NoStore({
  label,
  unsupported,
}: {
  readonly label: string;
  readonly unsupported: boolean;
}) {
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  return (
    <PageEmptyState
      icon={<KeyRoundIcon />}
      title={
        unsupported ? (
          <T>Logins need a Linux server</T>
        ) : (
          <T>
            No login store on <Var>{label}</Var>
          </T>
        )
      }
      description={
        unsupported ? (
          <T>
            <Var>{label}</Var> runs another system, where the login store can't be installed.
          </T>
        ) : (
          <T>
            The store keeps logins for your agents, encrypted and out of their reach. To install it,
            run this on the server in a checkout of V3 Studio, then restart V3 Studio there.
          </T>
        )
      }
    >
      {unsupported ? null : (
        <div className="flex max-w-full items-center gap-2 rounded-lg border bg-muted/40 py-1.5 ps-3 pe-1.5">
          <code dir="ltr" className="min-w-0 text-start text-xs wrap-anywhere">
            {LOGIN_STORE_INSTALL_COMMAND}
          </code>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => copyToClipboard(LOGIN_STORE_INSTALL_COMMAND, undefined)}
          >
            {isCopied ? <T>Copied</T> : <T>Copy</T>}
          </Button>
        </div>
      )}
    </PageEmptyState>
  );
}

function LoginForm({
  environmentId,
  login,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly login: LoginSummary | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const save = useAtomCommand(loginEnvironment.save, { reportFailure: false });
  const [draft, setDraft] = useState(() => loginDraft(login));
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<LoginProblem | null>(null);
  const update = (patch: Partial<LoginDraft>) => {
    setProblem(null);
    setDraft((current) => ({ ...current, ...patch }));
  };
  const problemAt = (field: keyof LoginDraft) =>
    problem?.field === field ? problem.text : undefined;

  const submit = async () => {
    if (saving) return;
    const checked = loginSaveInput(draft, login);
    if (checked.input === undefined) {
      return setProblem(loginProblem(checked.problem, m));
    }
    setSaving(true);
    const result = await save({ environmentId, input: checked.input });
    setSaving(false);
    if (result._tag === "Success") return onClose();
    setProblem(loginProblem(squashAtomCommandFailure(result), m));
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {login === null ? gt`Add a login` : gt`Edit ${{ login: login.name }}`}
        </DialogTitle>
        <DialogDescription>
          <T>For an API key, leave the user name empty and put the key in the password field.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        {/* A password manager's extension may submit the form it filled; only a real press saves. */}
        <form
          className="grid gap-4"
          noValidate
          onSubmit={(event) => event.preventDefault()}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing || !event.isTrusted) return;
            if (event.target instanceof HTMLInputElement) void submit();
          }}
        >
          <Field label={<T>Name</T>} problem={problemAt("name")}>
            <Input
              value={draft.name}
              autoComplete="off"
              placeholder={gt`Shop`}
              aria-invalid={problem?.field === "name"}
              onChange={(event) => update({ name: event.target.value })}
            />
          </Field>
          <Field
            label={<T>Sites</T>}
            hint={<T>Separate several with commas.</T>}
            problem={problemAt("sites")}
          >
            <Input
              dir="ltr"
              value={draft.sites}
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              placeholder="shop.example.com"
              aria-invalid={problem?.field === "sites"}
              onChange={(event) => update({ sites: event.target.value })}
            />
          </Field>
          <Field label={<T>User name</T>} problem={problemAt("userName")}>
            <Input
              dir="ltr"
              value={draft.userName}
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              aria-invalid={problem?.field === "userName"}
              onChange={(event) => update({ userName: event.target.value })}
            />
          </Field>
          <Field label={<T>Password or key</T>} problem={problemAt("password")}>
            <Input
              dir="ltr"
              type="password"
              value={draft.password}
              autoComplete="current-password"
              placeholder={login === null ? undefined : gt`Saved. Type to replace it.`}
              aria-invalid={problem?.field === "password"}
              onChange={(event) => update({ password: event.target.value })}
            />
          </Field>
          <Field
            label={<T>2-factor setup key, if it has one</T>}
            hint={
              <T>
                The key a site shows beside its QR code, or its otpauth:// link. The server makes
                the codes from it.
              </T>
            }
            problem={problemAt("setupKey")}
          >
            <SecretInput
              dir="ltr"
              value={draft.setupKey}
              disabled={draft.removeCode}
              placeholder={login?.hasCode === true ? gt`Saved. Type to replace it.` : ""}
              aria-invalid={problem?.field === "setupKey"}
              onChange={(event) => update({ setupKey: event.target.value })}
            />
          </Field>
          {login?.hasCode === true ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="justify-self-start"
              aria-pressed={draft.removeCode}
              onClick={() => update({ removeCode: !draft.removeCode, setupKey: "" })}
            >
              {draft.removeCode ? <T>Keep the 2-factor key</T> : <T>Remove the 2-factor key</T>}
            </Button>
          ) : null}
          {problem !== null && problem.field === undefined ? (
            <p role="alert" className="text-sm text-destructive-foreground">
              {problem.text}
            </p>
          ) : null}
        </form>
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button
          type="button"
          disabled={saving}
          aria-busy={saving}
          onClick={(event) => {
            if (event.isTrusted) void submit();
          }}
        >
          <T>Save</T>
        </Button>
      </DialogFooter>
    </>
  );
}

function Field({
  label,
  hint,
  problem,
  children,
}: {
  readonly label: ReactNode;
  readonly hint?: ReactNode;
  readonly problem: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <label className="grid gap-1.5 text-sm">
      <span className="font-medium">{label}</span>
      {children}
      {hint === undefined ? null : <span className="text-xs text-muted-foreground">{hint}</span>}
      {problem === undefined ? null : (
        <span role="alert" className="text-xs text-destructive-foreground">
          {problem}
        </span>
      )}
    </label>
  );
}
