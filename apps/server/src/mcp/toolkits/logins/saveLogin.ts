/** An agent asks the owner to save a login. It hears what was saved or that it was refused, never a value. */
import type { LoginRequest } from "@t3tools/contracts/login";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { loginSite, MAX_LOGIN_SITES } from "@t3tools/shared/logins";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as LoginStore from "../../../logins/LoginStore.ts";
import type { McpInvocationScope } from "../../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";

/** As long as the card for a use stays. */
const OWNER_HAS_MS = 30 * 60 * 1000;

export const SaveRequest = Schema.Struct({
  name: Schema.String,
  sites: Schema.Array(Schema.String),
  userName: Schema.optional(Schema.String),
  /** What the login needs; a password when left out. */
  values: Schema.optional(Schema.Array(Schema.Literals(["password", "key", "setupKey"]))),
});
export type SaveRequest = typeof SaveRequest.Type;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** One line the card can show in a field as it is: no sign that hides or reorders others. */
const isPlainLine = (text: string, most: number) =>
  text.length <= most && !/[\p{C}\p{Zl}\p{Zp}]/u.test(text);

const UNSAVED = {
  declined:
    "The owner said no, so no login was saved. Don't ask for the password in the chat or another way, and don't ask again unless they tell you to.",
  timed_out:
    "The owner didn't answer in 30 minutes, so the card is gone. Don't ask in the chat. Go on with other work, and ask again when the owner is there.",
  cancelled: "The card closed with the run. Ask again only if the login is still needed.",
} as const;

export const saveLogin = Effect.fn("logins.save")(function* (
  scope: McpInvocationScope,
  asked: SaveRequest,
  reason: string,
  signIn: LoginRequest["signIn"],
) {
  const name = asked.name.trim();
  const userName = asked.userName?.trim() ?? "";
  if (name === "" || !isPlainLine(name, 100) || !isPlainLine(userName, 256)) {
    return yield* invalid(
      "`name` is one line of at most 100 characters, and `userName` one of at most 256.",
    );
  }
  const sites = [...new Set(asked.sites.map(loginSite))].filter((site) => site !== null);
  if (
    sites.length === 0 ||
    sites.length > MAX_LOGIN_SITES ||
    asked.sites.some((site) => loginSite(site) === null)
  ) {
    return yield* invalid("`sites` is 1 to 10 sites, such as example.com.");
  }
  if (signIn !== undefined && !sites.includes(signIn.site)) {
    return yield* invalid(`That tab is on ${signIn.site}, which is not among \`sites\`.`);
  }
  const needs = [...new Set(asked.values ?? ["password" as const])];
  if (needs.includes("password") === needs.includes("key")) {
    return yield* invalid("`values` has either `password` or `key`, and may add `setupKey`.");
  }
  const { store } = yield* (yield* LoginStore.LoginStore).list.pipe(
    Effect.mapError((error) => invalid(error.message)),
  );
  if (store !== "ready") {
    return yield* invalid("This server has no store of logins, so none can be saved.");
  }
  const service = yield* OrchestratorMcpService.OrchestratorMcpService;
  const { status, saved } = yield* service.requestLogin(
    scope,
    {
      label: name,
      reason,
      login: { name, sites, userName, needs, ...(signIn === undefined ? {} : { signIn }) },
    },
    OWNER_HAS_MS,
  );
  if (status !== "saved") return { text: UNSAVED[status] };
  if (saved === undefined) return yield* invalid("The login was saved. List the logins to see it.");
  const { login } = saved;
  const user = login.userName === "" ? "" : `, user name ${login.userName}`;
  return {
    saved,
    text: `The owner saved login ${login.id}, "${login.name}"${user}, for ${login.sites.join(", ")}.${saved.signIn ? "" : " Call again with it to use it, which the owner is asked about."}`,
  };
});
