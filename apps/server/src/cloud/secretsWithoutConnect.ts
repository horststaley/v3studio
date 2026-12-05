import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_MINT_PUBLIC_KEY,
  HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "./config.ts";

const CONNECT_SECRETS: ReadonlySet<string> = new Set([
  RELAY_URL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_MINT_PUBLIC_KEY,
]);

/**
 * The secret store as the relay's users and the Connect reachability check see it. Without Connect they read none of its stored
 * settings, even ones a failed startup unlink left behind or a copied-in data folder brought (GEN-33).
 */
export const layer = Layer.effect(
  ServerSecretStore.ServerSecretStore,
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    if (ManagedLimits.allowsConnect(yield* ManagedPolicy.ManagedPolicy)) return secrets;
    return ServerSecretStore.ServerSecretStore.of({
      ...secrets,
      get: Effect.fn("ServerSecretStore.getWithoutConnect")(function* (name: string) {
        if (CONNECT_SECRETS.has(name)) return Option.none<Uint8Array>();
        return yield* secrets.get(name);
      }),
    });
  }),
);
