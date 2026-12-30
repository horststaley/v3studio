// `loop-login`: asks the owner whether an agent may use one stored login, on a card their
// phone signs. V3 Studio starts it for the agent that asks, does the sign-in on a Yes, and says how that
// went. The login store reads the Yes itself, through the warden, so nothing here decides what it gives.
import { loginBody, loginProblem } from "./loginCard.ts";

const { ask, stop, wait } = T3;

/** The workflow, its question's name and kind, and the choices the warden looks for. */
const WORKFLOW = "loop-login";
const QUESTION = "login";
const KIND = "login";
const ONCE = "Yes, once";
const THREAD = "Yes, for this thread";
/** How long the card stays, and how long the sign-in after a Yes may take to be told. */
const WAITS = "1 day";
const TOLD = "10 minutes";

const Use = Schema.Struct({
  login: Schema.Number,
  name: Schema.String,
  user_name: Schema.String,
  site: Schema.String,
  reason: Schema.String,
  thread: Schema.String,
  thread_title: Schema.String,
  project: Schema.String,
  target: Schema.Union([
    Schema.Struct({ tab: Schema.String }),
    Schema.Struct({
      server: Schema.String,
      header: Schema.String,
      scope: Schema.Literals(["all", "project"]),
    }),
  ]),
});

const Result = Schema.Struct({
  state: Schema.Literals(["declined", "used", "failed", "unknown"]),
  text: Schema.String,
});

export const loginWorkflow = () =>
  T3.workflow(
    WORKFLOW,
    {
      version: 1,
      title: "Use a stored login",
      description: "Asks you before an agent signs in with one of your stored logins.",
      outcome: ({ text }) => text,
      payload: Schema.Struct({ use: Use }),
      returns: Result,
      asks: { [KIND]: "Use a stored login" },
    },
    Effect.fn(function* ({ use }) {
      const problem = loginProblem(use);
      if (problem !== undefined) {
        return yield* stop(`No card was put up: its ${problem} can't be shown on one.`);
      }
      const signsIn = "tab" in use.target;
      yield* T3.title(signsIn ? `Sign in to ${use.site}` : `A key for ${use.site}`);
      const answer = yield* ask(QUESTION, {
        kind: KIND,
        title: signsIn
          ? `Let an agent sign in to ${use.site} with "${use.name}"?`
          : `Give the MCP server "${use.target.server}" the key "${use.name}"?`,
        choices: [
          {
            value: ONCE,
            description: signsIn
              ? "One sign-in, in one browser tab."
              : "Save it in this MCP server's settings.",
          },
          ...(signsIn
            ? [{ value: THREAD, description: "Until the thread ends, 24 hours at most." }]
            : []),
          { value: "No", description: "Nothing is used." },
        ],
        // The warden takes the Yes only for exactly this, and nothing beside it.
        data: { use: { ...use, target: { ...use.target } }, body: loginBody(use) },
        timeout: WAITS,
        label: { title: "Asking you whether the login may be used" },
      });
      const declined = (text: string) => ({ state: "declined", text }) as const;
      if (Option.isNone(answer)) return declined("Nothing was used: the question has ended.");
      if (answer.value.choice !== ONCE && answer.value.choice !== THREAD) {
        return declined("Nothing was used: you said no.");
      }
      // The run stays while the store reads the Yes: a Yes of a run that has ended counts for nothing.
      const told = yield* wait("done", {
        returns: Schema.Struct({ used: Schema.Boolean, text: Schema.String }),
        timeout: TOLD,
        label: { title: signsIn ? "Signing in" : "Saving the key" },
      });
      if (Option.isNone(told)) {
        return {
          state: "unknown",
          text: "It isn't known whether the login was used. The Logins page shows its last use.",
        } as const;
      }
      return { state: told.value.used ? "used" : "failed", text: told.value.text } as const;
    }),
  );
