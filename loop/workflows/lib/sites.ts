// The sites a project's owner lets its dispatcher reach, as the loop's settings hold them: names
// with spaces between. The server reads them for the box's proxy (`dispatcherSites.ts` there),
// beside the usual sites it knows itself.
import { inline, spelled } from "./briefs.ts";

/** No name of the box's own or the proxy's, which the proxy opens to no one. */
const NAME =
  "(?!(?:.*\\.)?(?:localhost|loop\\.internal)$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?";
/** A site as the settings list it: its name, or `*.` and a name for it and every site under it. */
export const SITE_PATTERN = `^(?:\\*\\.)?(?=.{1,253}$)${NAME}$`;
const SITE = new RegExp(SITE_PATTERN);
/** A site open over SSH: one whole name, and never GitHub's, whose pushes go through the gate. */
export const SSH_SITE_PATTERN = `^(?!(?:.*\\.)?github\\.com$)(?=.{1,253}$)${NAME}$`;
const SSH_SITE = new RegExp(SSH_SITE_PATTERN);

export const wordsOf = (list: string | undefined) =>
  (list ?? "")
    .toLowerCase()
    .split(/[\s,]+/)
    .filter((word) => word !== "");

/** The words of a list that are no site's name. */
export const notSites = (list: string | undefined) =>
  wordsOf(list).filter((word) => !SITE.test(word));

/** The words of a list of sites over SSH that can't be one. */
export const notSshSites = (list: string | undefined) =>
  wordsOf(list).filter((word) => !SSH_SITE.test(word));

type Lists = {
  readonly dispatcher_sites?: string;
  readonly dispatcher_sites_refused?: string;
  readonly dispatcher_ssh_sites?: string;
  readonly dispatcher_ssh_sites_refused?: string;
};

export const overSsh = (site: string) => `SSH to ${site}`;

/** What the owner reads on the card for a site, or for SSH to it, which is for that site alone. */
export const siteCard = (asked: {
  readonly name: string;
  readonly site: string;
  readonly why: string;
  readonly ssh: boolean;
}) => {
  const { name, site, ssh } = asked;
  const what = ssh ? overSsh(site) : site;
  const all = {
    value: "Allow all sites from now on",
    description: "It may use every public site without asking, except those you said no to.",
  } as const;
  const why = `It says why: ${inline(spelled(asked.why))}`;
  const after =
    "A site you allow could receive this project's code. You can change your answer in the project's workflow settings.";
  return {
    title: ssh
      ? `Let ${name}'s dispatcher connect to ${site} over SSH?`
      : `Let ${name}'s dispatcher reach ${site}?`,
    choices: [
      { value: "Allow this site", description: `It may use ${what} from now on.` },
      ...(ssh ? [] : [all]),
      { value: "No", description: `${what} stays closed, and it can't ask again.` },
    ] as const,
    data: {
      body: [
        ...(ssh ? ["It can send and publish there with a key the site accepts."] : []),
        why,
        after,
      ].join("\n\n"),
    },
  };
};

/** What an owner's answer does to the project's settings: `site` opened, closed, or all opened. */
const answered = (fields: Lists, site: string, answer: "site" | "all" | "no", ssh: boolean) => {
  const [open, shut] = ssh
    ? (["dispatcher_ssh_sites", "dispatcher_ssh_sites_refused"] as const)
    : (["dispatcher_sites", "dispatcher_sites_refused"] as const);
  const without = (list: string | undefined) => wordsOf(list).filter((word) => word !== site);
  switch (answer) {
    case "all":
      return { dispatcher_all_sites: true };
    case "site":
      return {
        [open]: [...without(fields[open]), site].join(" "),
        [shut]: without(fields[shut]).join(" "),
      };
    case "no":
      return {
        [open]: without(fields[open]).join(" "),
        [shut]: [...without(fields[shut]), site].join(" "),
      };
  }
};

/**
 * The values of project entry `entry` after the owner's answer about `site`, or about SSH to it,
 * and the refused entry that keeps it closed after a Yes, or null: a wider No, such as
 * `*.example.com`, is the owner's too, and closes other sites, over SSH as well. Undefined when the
 * entry isn't `projectId`'s any more.
 */
export const afterAnswer = <Values extends Readonly<Record<string, unknown>>>(
  entry: { readonly values: Values } | undefined,
  projectId: string,
  site: string,
  answer: "site" | "all" | "no",
  ssh = false,
) => {
  if (entry?.values["project"] !== projectId) return undefined;
  const values = { ...entry.values, ...answered(entry.values, site, answer, ssh) };
  const { dispatcher_sites_refused: refused } = values as { dispatcher_sites_refused?: string };
  const shut =
    answer === "no"
      ? undefined
      : wordsOf(refused).find(
          (word) =>
            word === site ||
            (word.startsWith("*.") && (word.slice(2) === site || site.endsWith(word.slice(1)))),
        );
  return { values, shut: shut ?? null };
};
