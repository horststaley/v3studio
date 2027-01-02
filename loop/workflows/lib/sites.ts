// The sites a project's owner lets its dispatcher reach, as the loop's settings hold them: names
// with spaces between. The server reads them for the box's proxy (`dispatcherSites.ts` there),
// beside the usual sites it knows itself.

/** No name of the box's own or the proxy's, which the proxy opens to no one. */
const NAME =
  "(?!(?:.*\\.)?(?:localhost|loop\\.internal)$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?";
/** A site as the settings list it: its name, or `*.` and a name for it and every site under it. */
export const SITE_PATTERN = `^(?:\\*\\.)?(?=.{1,253}$)${NAME}$`;
const SITE = new RegExp(SITE_PATTERN);

export const wordsOf = (list: string | undefined) =>
  (list ?? "")
    .toLowerCase()
    .split(/[\s,]+/)
    .filter((word) => word !== "");

/** The words of a list that are no site's name. */
export const notSites = (list: string | undefined) =>
  wordsOf(list).filter((word) => !SITE.test(word));

/** What an owner's answer does to the project's settings: `site` opened, closed, or all opened. */
const answered = (
  fields: { readonly dispatcher_sites?: string; readonly dispatcher_sites_refused?: string },
  site: string,
  answer: "site" | "all" | "no",
) => {
  const without = (list: string | undefined) => wordsOf(list).filter((word) => word !== site);
  switch (answer) {
    case "all":
      return { dispatcher_all_sites: true };
    case "site":
      return {
        dispatcher_sites: [...without(fields.dispatcher_sites), site].join(" "),
        dispatcher_sites_refused: without(fields.dispatcher_sites_refused).join(" "),
      };
    case "no":
      return {
        dispatcher_sites: without(fields.dispatcher_sites).join(" "),
        dispatcher_sites_refused: [...without(fields.dispatcher_sites_refused), site].join(" "),
      };
  }
};

/**
 * The values of project entry `entry` after the owner's answer about `site`, and the refused entry
 * that keeps the site closed after a Yes, or null: a wider No, such as `*.example.com`, is the
 * owner's too, and closes other sites. Undefined when the entry isn't `projectId`'s any more.
 */
export const afterAnswer = <Values extends Readonly<Record<string, unknown>>>(
  entry: { readonly values: Values } | undefined,
  projectId: string,
  site: string,
  answer: "site" | "all" | "no",
) => {
  if (entry?.values["project"] !== projectId) return undefined;
  const values = { ...entry.values, ...answered(entry.values, site, answer) };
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
