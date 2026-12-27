// The sites a project's owner lets its dispatcher reach, as the loop's settings hold them: names
// with spaces between. The server reads them for the box's proxy (`dispatcherSites.ts` there),
// beside the usual sites it knows itself.

const NAME = "(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?";
/** A site as the settings list it: its name, or `*.` and a name for it and every site under it. */
const SITE = new RegExp(`^(?:\\*\\.)?(?=.{1,253}$)${NAME}$`);

export const wordsOf = (list: string | undefined) =>
  (list ?? "")
    .toLowerCase()
    .split(/[\s,]+/)
    .filter((word) => word !== "");

/** The words of a list that are no site's name. */
export const notSites = (list: string | undefined) =>
  wordsOf(list).filter((word) => !SITE.test(word));

/** What an owner's answer does to the project's settings: `site` opened, closed, or all opened. */
export const answered = (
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
