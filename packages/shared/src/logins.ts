/**
 * What the server and its apps both need to know of stored logins. The card that asks for the use of one
 * is the loop's (`loop/workflows/lib/loginCard.ts` and `loginUse.ts`), whose files neither can import:
 * `loop/warden/tests/login-cards.json` holds its text here and there to one.
 */
import type { LoginSummary } from "@t3tools/contracts/login";

const HOST =
  /^(?=[^:]{1,253}(?::|$))[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::([1-9][0-9]{0,4}))?$/;

/** The host, with its port, of what a person typed or pasted: "https://Shop.example/login". */
export function loginSite(text: string): string | null {
  const host = text
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .replace(/[/?#].*$/, "")
    .replace(/^.*@/, "")
    .toLowerCase()
    .replace(/\.(?=:|$)/, "");
  const match = HOST.exec(host);
  if (match === null || Number(match[1] ?? 1) > 65_535) return null;
  // A page's address never has its scheme's usual port.
  return host.replace(/^http:/i.test(text) ? /:80$/ : /:443$/, "");
}

/** As many as the store takes for one login. */
export const MAX_LOGIN_SITES = 10;

/** The logins that share a site and the user name with one about to be saved, whatever its case. */
export const loginsAlike = (
  logins: ReadonlyArray<LoginSummary>,
  { sites, userName }: Pick<LoginSummary, "sites" | "userName">,
): ReadonlyArray<LoginSummary> => {
  const hosts = new Set(sites.map(loginSite));
  const name = userName.trim().toLowerCase();
  return logins.filter(
    (login) =>
      login.userName.trim().toLowerCase() === name && login.sites.some((site) => hosts.has(site)),
  );
};

const MOST = 100;
const SIGNS = /[A-Za-z0-9.#,():+@='&-]/;
const WORD = /[A-Za-z0-9]/;
const LOOSE = /(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])|(?<![A-Za-z0-9._-])\/(?=[^ ])/;

/** One line that shows as written on a card, whose text is Markdown. */
export const showsAsWritten = (text: string, most: number = MOST) =>
  text.length <= most &&
  /^[A-Za-z0-9./#,():+@='&_-]+(?: [A-Za-z0-9./#,():+@='&_-]+)*$/.test(text) &&
  !LOOSE.test(text);

/** A name with a # for each sign that could show as something else, cut to what a card holds. */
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
  return shown.slice(0, MOST).replace(/[ _]+$/, "") || "#";
};

/** What the card for one sign-in in a browser tab is about, in what it can show. */
export interface LoginTabUse {
  readonly login: number;
  readonly name: string;
  readonly user_name: string;
  readonly site: string;
  readonly reason: string;
  readonly thread: string;
  readonly thread_title: string;
  readonly project: string;
  readonly target: { readonly tab: string };
}

export const LOGIN_ONCE = "Yes, once";

/** That card whole, as the loop puts it up. An app signs it unseen only when it is this to the letter. */
export const loginTabCard = (use: LoginTabUse) => ({
  question: "login",
  title: `Let an agent sign in to ${use.site} with "${use.name}"?`,
  body: [
    `Login: ${use.name}`,
    use.user_name === "" ? "It has no user name." : `User name: ${use.user_name}`,
    `Site: ${use.site}`,
    `Asked for by an agent in the thread: ${use.thread_title}`,
    `Of the project: ${use.project}`,
    `Why, in the agent's words: ${use.reason}`,
    "V3 Studio types the login into this site's page in its own browser. The agent never sees the password or the code. Once signed in, the agent can do there whatever this account can.",
    "Yes, once is for one sign-in: V3 Studio can type the login into one browser tab for 5 minutes. Yes, for this thread is for every sign-in with this login on this site from this thread, until the thread ends, 24 hours at most.",
    `For the record: login ${use.login}, tab ${use.target.tab}, thread ${use.thread}`,
  ].join("\n\n"),
  choices: [
    { value: LOGIN_ONCE, description: "One sign-in, in one browser tab." },
    {
      value: "Yes, for this thread",
      description: "Until the thread ends, 24 hours at most.",
    },
    { value: "No", description: "Nothing is used." },
  ],
});
