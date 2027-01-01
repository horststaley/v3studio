// What the owner's Yes to one use of a stored login covers, and the one text that shows it. The warden
// has the same rules in Rust (`loop/warden/src/login.rs`) and takes a Yes only when the card's text is
// this one for its use, to the letter: `loop/warden/tests/login-cards.json` holds both to it.
import { showsAsWritten } from "./projectCard.ts";

export interface LoginUse {
  /** The login's number in the store, its name and its user name, as `loginShown` gives them. */
  readonly login: number;
  readonly name: string;
  /** Empty for a key. */
  readonly user_name: string;
  /** The one saved site it is used on: a host with an optional port. */
  readonly site: string;
  readonly reason: string;
  readonly thread: string;
  readonly thread_title: string;
  readonly project: string;
  readonly target:
    | { readonly tab: string }
    | {
        readonly server: string;
        readonly header: string;
        /** Whose settings have the server: every project's, or this project's own. */
        readonly scope: "all" | "project";
      };
}

const MOST = { line: 100, site: 260, reason: 300 } as const;

/** The card's last line has more than one id, so a space in one could make two uses read the same. */
const isId = (text: string) => showsAsWritten(text, MOST.line) && !text.includes(" ");

/** Why a use can't be shown on a card, by its part; undefined when it can. */
export const loginProblem = (use: LoginUse): string | undefined => {
  const { login, target } = use;
  const checks: ReadonlyArray<readonly [boolean, string]> = [
    [Number.isSafeInteger(login) && login >= 1, "login"],
    [showsAsWritten(use.name, MOST.line), "name"],
    [use.user_name === "" || showsAsWritten(use.user_name, MOST.line), "user_name"],
    [showsAsWritten(use.site, MOST.site), "site"],
    [showsAsWritten(use.reason, MOST.reason), "reason"],
    [isId(use.thread), "thread"],
    [showsAsWritten(use.thread_title, MOST.line), "thread_title"],
    [showsAsWritten(use.project, MOST.line), "project"],
    [
      "tab" in target
        ? isId(target.tab)
        : showsAsWritten(target.server, MOST.line) &&
          /^[A-Za-z0-9-]{1,64}$/.test(target.header) &&
          (target.scope === "all" || target.scope === "project"),
      "target",
    ],
  ];
  return checks.find(([right]) => !right)?.[1];
};

/**
 * The card's text for a use `loginProblem` finds nothing in. No two uses have one text.
 * Never change a word here alone.
 */
export const loginBody = (use: LoginUse) =>
  [
    `Login: ${use.name}`,
    use.user_name === "" ? "It has no user name." : `User name: ${use.user_name}`,
    `Site: ${use.site}`,
    ...("tab" in use.target
      ? []
      : [
          `MCP server of ${use.target.scope === "all" ? "every" : "this"} project: ${use.target.server}`,
        ]),
    `Asked for by an agent in the thread: ${use.thread_title}`,
    `Of the project: ${use.project}`,
    `Why, in the agent's words: ${use.reason}`,
    ...("tab" in use.target
      ? [
          "V3 Studio types the login into this site's page in its own browser. The agent never sees the password or the code. Once signed in, the agent can do there whatever this account can.",
          "Yes, once is for one sign-in: V3 Studio can type the login into one browser tab for 5 minutes. Yes, for this thread is for every sign-in with this login on this site from this thread, until the thread ends, 24 hours at most.",
        ]
      : [
          "V3 Studio saves the key in that MCP server's settings, if its address is https on this site.",
          "From then on a chat agent on this server can read the key.",
          "Your Yes is for saving it once, within 5 minutes. It can't be taken back here: to end the key, delete it on the site.",
        ]),
    `For the record: login ${use.login}, ${
      "tab" in use.target ? `tab ${use.target.tab}` : `header ${use.target.header}`
    }, thread ${use.thread}`,
  ].join("\n\n");

const SIGNS = /[A-Za-z0-9.#,():+@='&-]/;
const WORD = /[A-Za-z0-9]/;

/**
 * A name as a card can show it: a sign that could show as something else is a #, and it is cut to 100
 * signs. The store works it out itself (`shown` in `loop/vault/src/uses.rs`) for the login it has, so
 * the card's name and user name are the login's.
 */
export const loginShown = (text: string) => {
  const from = Array.from(text);
  let shown = "";
  from.forEach((sign, at) => {
    const last = shown.at(-1) ?? "";
    if (/[\p{White_Space}\p{Cc}]/u.test(sign)) {
      if (last !== "" && last !== " ") shown += " ";
    } else if (
      SIGNS.test(sign) ||
      (sign === "_" && WORD.test(last) && /^[A-Za-z0-9]$/.test(from[at + 1] ?? "")) ||
      (sign === "/" && /[A-Za-z0-9._-]/.test(last))
    ) {
      shown += sign;
    } else shown += "#";
  });
  return shown.slice(0, MOST.line).replace(/[ _]+$/, "") || "#";
};
