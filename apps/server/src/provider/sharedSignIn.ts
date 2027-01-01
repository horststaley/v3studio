import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";

/** `instance` and every other that signs in with the same stored credentials. */
export const sharingSignIn = (
  instance: ProviderInstance,
  instances: ReadonlyArray<ProviderInstance>,
): ReadonlyArray<ProviderInstance> => {
  const binding = instance.auth?.credentialBinding;
  return binding === undefined
    ? [instance]
    : instances.filter(
        ({ auth }) =>
          auth?.credentialBinding?.key === binding.key &&
          auth.credentialBinding.owner === binding.owner,
      );
};

/** Whether any of `instances` is in the middle of a sign-in or sign-out, which opens no session. */
export const isSignInChanging = Effect.fnUntraced(function* (
  instances: ReadonlyArray<ProviderInstance>,
) {
  for (const { auth } of instances) {
    if (auth?.isChangingCredentials && (yield* auth.isChangingCredentials)) return true;
  }
  return false;
});
