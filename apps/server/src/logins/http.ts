import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentNotFound,
  requireEnvironmentScope,
} from "../auth/http.ts";
import * as LoginStore from "./LoginStore.ts";

/** Tells the loop's warden which client session asked for a change to the logins, and for which run one is used. */
export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "logins",
  Effect.fnUntraced(function* (handlers) {
    const logins = yield* LoginStore.LoginStore;
    return handlers
      .handle(
        "change",
        Effect.fn("environment.logins.change")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const { change } = args.params;
          const session = logins.takeSession(change);
          if (session === null) return yield* failEnvironmentNotFound("login_change_not_found");
          return { change, session };
        }),
      )
      .handle(
        "use",
        Effect.fn("environment.logins.use")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const { use } = args.params;
          const run = logins.takeRun(use);
          if (run === null) return yield* failEnvironmentNotFound("login_use_not_found");
          return { use, run };
        }),
      );
  }),
);
