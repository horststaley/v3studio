import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

// Only this row changes the setting, so the value read at mount stays current.
export function AutomaticUpdateChecksRow({
  unavailable,
  managed,
}: {
  /** The updater is off (an environment variable, a development build or a policy); Version says why. */
  readonly unavailable: boolean;
  readonly managed?: string | undefined;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const bridge = window.desktopBridge;
  const [enabled, setEnabled] = useState(() => bridge?.getAutomaticUpdateChecks() === true);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!bridge) return null;

  const change = async (next: boolean) => {
    setIsSaving(true);
    setError(null);
    // No try/finally: React Compiler skips a component that uses one.
    const failure = await bridge.setAutomaticUpdateChecks(next).then(
      () => null,
      (cause: unknown) =>
        cause instanceof Error
          ? (thrownErrorMessage(cause, m) ?? cause.message)
          : gt`Couldn't change this setting.`,
    );
    if (failure === null) setEnabled(next);
    else setError(failure);
    setIsSaving(false);
  };

  return (
    <SettingsRow
      {...setting("automatic-update-checks")}
      description={gt`Looks for a new release on GitHub shortly after the app starts, then every hour. With this off, you get no notice of new versions or security fixes until you press Check for Updates.`}
      status={error ?? undefined}
      managed={managed}
      control={
        <Switch
          checked={enabled}
          disabled={unavailable || isSaving}
          onCheckedChange={(checked) => void change(Boolean(checked))}
          aria-label={gt`Check for updates automatically`}
        />
      }
    />
  );
}
