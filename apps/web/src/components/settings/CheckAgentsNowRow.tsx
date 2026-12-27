import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";

/** One version lookup per press, whatever the provider update checks setting says. */
export function CheckAgentsNowRow({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const checkingRef = useRef(false);
  const [isChecking, setIsChecking] = useState(false);

  return (
    <SettingsRow
      title={gt`Agent updates`}
      description={gt`Looks up newer versions of enabled, installed provider CLIs, once, on npm, their vendors' sites or the package manager that installed them, so you can update any that are behind.`}
      control={
        <Button
          size="xs"
          variant="outline"
          disabled={isChecking || !canManageProviders}
          aria-busy={isChecking}
          onClick={() => {
            if (checkingRef.current) return;
            checkingRef.current = true;
            setIsChecking(true);
            void refreshProviders({ environmentId, input: { checkForUpdates: true } }).then(
              (result) => {
                checkingRef.current = false;
                setIsChecking(false);
                if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
                toastManager.add(
                  stackedThreadToast({
                    type: "error",
                    title: gt`Could not check provider updates`,
                    description:
                      thrownErrorMessage(squashAtomCommandFailure(result), m) ??
                      gt`Refresh failed.`,
                  }),
                );
              },
            );
          }}
        >
          {isChecking ? gt`Checking agents…` : gt`Check agents now`}
        </Button>
      }
    />
  );
}
