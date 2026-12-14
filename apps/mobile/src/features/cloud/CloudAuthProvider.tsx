import { ClerkProvider, getClerkInstance } from "@clerk/expo";
import { resourceCache } from "@clerk/expo/resource-cache";
import { tokenCache } from "@clerk/expo/token-cache";
import { useEffect, useSyncExternalStore, type ReactNode } from "react";

import { rootNavigationRef, whenRootNavigationReady } from "../../lib/rootNavigation";
import { cloudAccountService, deactivateCloudRelayAccount } from "./cloudAccountService";
import {
  isT3ConnectStarted,
  subscribeT3ConnectStarted,
  takePendingT3ConnectSignIn,
} from "./connectStart";
import { resolveCloudPublicConfig } from "./publicConfig";

const cloudConfig = resolveCloudPublicConfig();
// Build-time constant: null when this build has no cloud config.
const publishableKey = cloudConfig.relay.url ? cloudConfig.clerk.publishableKey : null;

if (publishableKey) {
  // The same native singleton ClerkProvider renders with, so the service
  // observes it for the app's lifetime without a React subscription. Clerk
  // reads the resource cache only when this creates the singleton; without
  // it, a launch load that fails offline is never retried.
  const attach = () =>
    cloudAccountService.attach(
      getClerkInstance({ publishableKey, __experimental_resourceCache: resourceCache }),
    );
  if (isT3ConnectStarted()) {
    attach();
  } else {
    const unsubscribe = subscribeT3ConnectStarted(() => {
      unsubscribe();
      attach();
    });
  }
} else {
  // Without cloud config no account can ever activate, so drop anything a
  // previous build with cloud enabled left registered.
  deactivateCloudRelayAccount();
}

// Mounting Clerk remounts the navigator below it, so the sign-in opens in the new one.
function OpenPendingSignIn() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the sign-in the user asked for once the remounted navigator exists
  useEffect(() => {
    if (takePendingT3ConnectSignIn()) {
      whenRootNavigationReady(() => rootNavigationRef.navigate("SettingsAuth"));
    }
  }, []);
  return null;
}

export function CloudAuthProvider(props: { readonly children: ReactNode }) {
  const started = useSyncExternalStore(subscribeT3ConnectStarted, isT3ConnectStarted);
  if (!publishableKey || !started) {
    return props.children;
  }

  return (
    <ClerkProvider
      publishableKey={publishableKey}
      tokenCache={tokenCache}
      __experimental_resourceCache={resourceCache}
      telemetry={false}
    >
      <OpenPendingSignIn />
      {props.children}
    </ClerkProvider>
  );
}
