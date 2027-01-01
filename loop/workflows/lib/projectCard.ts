// What the owner's Yes to a project's setup covers, and the one text that shows it. The warden has
// the same rules in Rust (`loop/warden/src/project.rs`) and takes a Yes only when the card's text is
// this one for its settings, to the letter: `loop/warden/tests/project-cards.json` holds both to it.
import type {
  ProjectSetupChoices,
  ProjectSetupImage,
  ProjectSetupModel,
  ProjectSetupTickets,
} from "@t3tools/contracts/projectSetup";

/** All of a setup: the choices, and what code works out beside them. */
export interface ProjectSettings extends Omit<ProjectSetupChoices, "image"> {
  /** The V3 Studio project's id. */
  readonly project: string;
  /** Its entry in the loop's settings. */
  readonly name: string;
  /** The project's folder on the server, and the folder its worktrees are made in. */
  readonly checkout: string;
  readonly worktrees: string;
  /** Its own image file, with the text it has at that commit; left out for none. */
  readonly image?: (ProjectSetupImage & { readonly text: string }) | undefined;
  /** The list of tickets the project was bound to and leaves; left out for one bound to none. */
  readonly from?: ProjectSetupTickets | undefined;
}

/** V3 Studio's own list of tickets, by its trackers' names. */
export const OWN_LIST = "v3studio";

export const MOST = {
  line: 100,
  title: 200,
  instructions: 6000,
  ticket: 4000,
  checks: 20,
  labels: 10,
  options: 10,
  reviewers: 6,
  packages: 100,
  image: 16_000,
} as const;
export const DAILY = { min: 1_000_000, max: 500_000_000 } as const;
const CENT = 10_000;
/** The gate's own status, which can't wait for itself. */
const GATE = "loop/gate";

/**
 * What an app could show as something else: a `_` not between letters or digits can open or close
 * emphasis, and a `/` that starts a path or a URL makes a link, which may show its end alone.
 */
const loose = /(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])|(?<![A-Za-z0-9._-])\/(?=[^ ])/;

/** One line both apps show as written, whatever stands in it: the characters no Markdown reads. */
export const showsAsWritten = (text: string, most: number = MOST.line) =>
  text.length <= most &&
  /^[A-Za-z0-9./#,():+@='&_-]+(?: [A-Za-z0-9./#,():+@='&_-]+)*$/.test(text) &&
  !loose.test(text);

/** Text a fenced block shows as written: nothing in it ends the block or hides a part. */
export const fencedAsWritten = (text: string, most: number) =>
  text.length <= most &&
  text.trim() !== "" &&
  /^[\t\n\x20-\x7e]*$/.test(text) &&
  !/`|\*\*|__/.test(text);

/** A branch as git and a GitHub rule take it, with nothing a pattern reads. */
export const isBranch = (text: string) =>
  showsAsWritten(text) &&
  /^[A-Za-z0-9._/-]+$/.test(text) &&
  !text.startsWith("-") &&
  !text.includes("..") &&
  text
    .split("/")
    .every((part) => part !== "" && !part.startsWith(".") && !/\.(?:lock)?$/.test(part));

export const isRepo = (text: string) =>
  showsAsWritten(text, 140) &&
  /^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/.test(text) &&
  !/\/\.{1,2}$/.test(text);

export const isFolder = (text: string) =>
  text.length <= 400 &&
  /^(?:\/[A-Za-z0-9._-]+)+$/.test(text) &&
  !/\/(?:\.{1,2}(?:\/|$)|-)/.test(text) &&
  !text.includes("__");

/** A file's path in a repository, with nothing a program takes for an option or a step up. */
export const isFile = (text: string) =>
  showsAsWritten(text) && isFolder(`/${text}`) && !text.startsWith("/");

const isId = (text: string) => /^[A-Za-z0-9-]{1,100}$/.test(text);
export const isEntryName = (text: string) => /^[a-z0-9][a-z0-9-]{0,39}$/.test(text);

export const isModelName = (text: string) =>
  text.length <= MOST.line && /^[A-Za-z0-9][A-Za-z0-9._/:@[\]-]*$/.test(text) && !loose.test(text);
/** The name of a package as Ubuntu's archive has them. None starts like an option. */
export const isPackage = (text: string) => /^[a-z0-9][a-z0-9+.-]{1,99}$/.test(text);
export const isWord = (text: string) =>
  text.length <= MOST.line && /^[A-Za-z0-9._-]+$/.test(text) && !loose.test(text);

/** Whether a card can say of these tickets where they live, and nothing else reads the same. */
export const isTicketList = ({ tracker, scope }: ProjectSetupTickets) =>
  tracker === OWN_LIST
    ? /^[A-Z][A-Z0-9]{0,19}$/.test(scope)
    : tracker === "github"
      ? isRepo(scope)
      : /^[a-z][a-z0-9-]{0,39}$/.test(tracker) && showsAsWritten(scope);
export const sameList = (
  a: ProjectSetupTickets | null | undefined,
  b: ProjectSetupTickets | null | undefined,
) => a?.tracker === b?.tracker && a?.scope.toLowerCase() === b?.scope.toLowerCase();

const modelProblem = (model: ProjectSetupModel) =>
  !isWord(model.instanceId) || !isModelName(model.model)
    ? "Its name has characters a card can't show."
    : (model.options ?? []).length > MOST.options ||
        new Set((model.options ?? []).map((option) => option.id)).size !==
          (model.options ?? []).length ||
        (model.options ?? []).some(
          (option) =>
            !isWord(option.id) || (typeof option.value === "string" && !isWord(option.value)),
        )
      ? "One of its options can't be shown on a card."
      : undefined;

/** Why a card can't show an image file's text, with the first line it is about. */
const unshown = (text: string) => {
  const at = text
    .split("\n")
    .findIndex((line) => !/^[\t\x20-\x7e]*$/.test(line) || /`|\*\*|__/.test(line));
  return `A card can't show this file whole. It can have plain English letters and signs, without \`, ** or __, and ${MOST.image} characters at most.${
    at < 0
      ? ""
      : ` Look at its line ${at + 1}. What needs such signs can go into a script beside it.`
  }`;
};

export const unlike = (texts: ReadonlyArray<string>) => new Set(texts).size === texts.length;

/** Why settings can't be shown on a card, each with the choice it is about. */
export const cardProblems = (
  settings: ProjectSettings,
): ReadonlyArray<{ readonly choice: keyof ProjectSettings; readonly text: string }> => {
  const found: Array<{ choice: keyof ProjectSettings; text: string }> = [];
  const need = (right: boolean, choice: keyof ProjectSettings, text: string) => {
    if (!right) found.push({ choice, text });
  };
  const plain =
    "It can have letters, digits, spaces and simple signs only, 100 characters at most.";
  need(isId(settings.project), "project", "The project's id isn't one.");
  need(isEntryName(settings.name), "name", "Its name in the settings isn't one.");
  need(isRepo(settings.repo), "repo", "Write the repository as owner/name, in small letters.");
  need(isBranch(settings.base), "base", "Its name has characters that can't be shown safely.");
  need(
    Number.isInteger(settings.dailyUsdMicros) &&
      settings.dailyUsdMicros % CENT === 0 &&
      settings.dailyUsdMicros >= DAILY.min &&
      settings.dailyUsdMicros <= DAILY.max,
    "dailyUsdMicros",
    "Pick from 1 to 500 dollars, in whole cents.",
  );
  need(
    settings.checks.length >= 1 && settings.checks.length <= MOST.checks && unlike(settings.checks),
    "checks",
    `Pick from 1 to ${MOST.checks} different checks.`,
  );
  need(
    settings.checks.every((check) => showsAsWritten(check)),
    "checks",
    plain,
  );
  need(!settings.checks.includes(GATE), "checks", `${GATE} can't be one of them.`);
  for (const role of ["planner", "builder"] as const) {
    const problem = modelProblem(settings[role]);
    if (problem !== undefined) need(false, role, problem);
  }
  need(
    settings.reviewers.length >= 1 && settings.reviewers.length <= MOST.reviewers,
    "reviewers",
    `Pick at most ${MOST.reviewers} reviewers.`,
  );
  need(
    unlike(settings.reviewers.map((one) => one.model)),
    "reviewers",
    "Each reviewer needs a model of its own.",
  );
  settings.reviewers.forEach((reviewer, at) => {
    const problem = modelProblem(reviewer);
    if (problem !== undefined) need(false, "reviewers", `Reviewer ${at + 1}: ${problem}`);
  });
  need(showsAsWritten(settings.workspace, 140), "workspace", plain);
  const { packages = [] } = settings;
  const odd = packages.find((name) => !isPackage(name));
  need(
    odd === undefined,
    "packages",
    odd !== undefined && showsAsWritten(odd)
      ? `Ubuntu has no package called ${odd}.`
      : "One of the tools has a name that no Ubuntu package has.",
  );
  need(
    packages.length <= MOST.packages && unlike(packages),
    "packages",
    `Pick at most ${MOST.packages} tools, each once.`,
  );
  const { image } = settings;
  need(
    image === undefined || packages.length === 0,
    "image",
    "A workspace gets tools or is built from an image file, not both.",
  );
  need(
    image === undefined || (isFile(image.path) && /^[0-9a-f]{40}$/.test(image.commit)),
    "image",
    "The file has a name that a card can't show.",
  );
  need(
    image === undefined || fencedAsWritten(image.text, MOST.image),
    "image",
    image === undefined ? "" : unshown(image.text),
  );
  need(showsAsWritten(settings.sites), "sites", plain);
  need(
    settings.labels.length >= 1 && settings.labels.length <= MOST.labels && unlike(settings.labels),
    "labels",
    `Pick from 1 to ${MOST.labels} different labels.`,
  );
  need(
    settings.labels.every((label) => showsAsWritten(label)),
    "labels",
    plain,
  );
  const { tickets, from } = settings;
  need(
    [tickets, from].every((list) => list === undefined || isTicketList(list)),
    "tickets",
    "It has a name that a card can't show.",
  );
  need(
    from === undefined || (tickets !== undefined && !sameList(tickets, from)),
    "tickets",
    "Its tickets live there already.",
  );
  need(settings.started === null || showsAsWritten(settings.started), "started", plain);
  need(showsAsWritten(settings.done), "done", plain);
  need(settings.started !== settings.done, "started", "Pick another state than the merged one.");
  need(
    fencedAsWritten(settings.instructions, MOST.instructions) &&
      !settings.instructions.includes("{{"),
    "instructions",
    `Write plain English letters and signs, without \`, **, __ or {{, ${MOST.instructions} characters at most.`,
  );
  const ticket = settings.firstTicket;
  need(
    ticket === null ||
      (showsAsWritten(ticket.title, MOST.title) && fencedAsWritten(ticket.body, MOST.ticket)),
    "firstTicket",
    `Write plain English letters and signs, without \`, ** or __: ${MOST.title} characters at most in the title, ${MOST.ticket} in the text.`,
  );
  need(
    isFolder(settings.checkout),
    "checkout",
    "The project's folder has a name a card can't show.",
  );
  need(
    isFolder(settings.worktrees),
    "worktrees",
    "The worktrees' folder has a name a card can't show.",
  );
  need(settings.checkout !== settings.worktrees, "worktrees", "The two folders are the same.");
  return found;
};

/** A model as a person knows it: the last part of its name, and its options in words. */
const modelWords = ({ model, options }: ProjectSetupModel) =>
  [
    model.split("/").at(-1) || model,
    ...(options ?? []).map(({ id, value }) =>
      typeof value === "string" ? `${id} ${value}` : `${id} ${value ? "on" : "off"}`,
    ),
  ].join(", ");
const modelExactly = ({ instanceId, model, options }: ProjectSetupModel) =>
  [
    `${model} on ${instanceId}`,
    ...(options ?? []).map(({ id, value }) =>
      typeof value === "string" ? `${id}=${value}` : `${id} ${value ? "on" : "off"}`,
    ),
  ].join(", ");

/** Where tickets live, in plain words. */
export const listWords = ({ tracker, scope }: ProjectSetupTickets) =>
  tracker === OWN_LIST
    ? `V3 Studio's own list, with numbers that start with ${scope}`
    : tracker === "github"
      ? `GitHub's issues of ${scope}`
      : `${scope} in ${tracker.charAt(0).toUpperCase()}${tracker.slice(1)}`;

export const block = (text: string) => ["```text", text, "```"];

/**
 * The card's text for settings `cardProblems` finds nothing in: what the owner decides on in short
 * words, then every exact name, so no two settings have one text. Never change a word here alone.
 */
export const cardBody = (settings: ProjectSettings) =>
  [
    `Set up ${settings.repo} for the workflows with exactly this:`,
    "",
    `- Finished changes merge into: ${settings.base}`,
    `- Its agents may spend each day: ${Math.floor(settings.dailyUsdMicros / 1_000_000)}.${String(
      (settings.dailyUsdMicros % 1_000_000) / CENT,
    ).padStart(2, "0")} US dollars`,
    ...settings.checks.map((check) => `- Must pass before a merge: ${check}`),
    settings.buildersChangeChecks
      ? "- Its builders may change the files that define the checks, so look at such a change before you say Yes to it"
      : "- Its builders may not change the files that define the checks",
    `- Planner: ${modelWords(settings.planner)}`,
    `- Builder: ${modelWords(settings.builder)}`,
    ...settings.reviewers.map((model, at) => `- Reviewer ${at + 1}: ${modelWords(model)}`),
    `- Workspace: ${settings.workspace}`,
    ...(settings.packages === undefined
      ? []
      : [`- Ubuntu packages added to it: ${settings.packages.join(", ") || "none"}`]),
    ...(settings.image === undefined
      ? []
      : [
          `- Image file it is built from: ${settings.image.path}`,
          `- With the files of this commit: ${settings.image.commit}`,
        ]),
    `- Sites its agents may reach: ${settings.sites}`,
    ...(settings.tickets === undefined
      ? []
      : [`- Its tickets live in: ${listWords(settings.tickets)}`]),
    ...(settings.from === undefined
      ? []
      : [`- It leaves this list, whose tickets stay there: ${listWords(settings.from)}`]),
    ...settings.labels.map((label) => `- Its tickets have the label: ${label}`),
    settings.started === null
      ? "- A ticket stays in its state when work starts"
      : `- A ticket moves when work starts to: ${settings.started}`,
    `- A ticket moves when it is merged to: ${settings.done}`,
    "",
    "What every agent is told about it:",
    "",
    ...block(settings.instructions),
    "",
    ...(settings.firstTicket === null
      ? ["This files no first ticket."]
      : [
          "The first ticket, filed at the end:",
          "",
          ...block(`${settings.firstTicket.title}\n\n${settings.firstTicket.body}`),
        ]),
    ...(settings.packages === undefined || settings.packages.length === 0
      ? []
      : [
          "",
          "The server builds that workspace for this project alone, with exactly these packages and what they need, from Ubuntu's own archive.",
        ]),
    ...(settings.image === undefined
      ? []
      : [
          "",
          "What that image file says:",
          "",
          ...block(settings.image.text),
          "",
          "The server builds that workspace for this project alone, by running this file with the files of that commit. The build may use the internet. The file adds to the workspace: if it changes how a box starts, what V3 Studio tells its agents, or the settings of git and npm, it isn't used. When the workspace itself is a new one, the server builds this same file on it again. A later change to the file needs a new Yes.",
        ]),
    ...(settings.tickets?.tracker === OWN_LIST
      ? [
          "",
          `If V3 Studio's own list has no numbers that start with ${settings.tickets.scope} yet, or lacks one of those labels, the setup adds them.`,
        ]
      : []),
    "",
    "GitHub then lets nobody change that branch but the workflows, after the checks and your Yes, and you as the repository's administrator. If the workspace has a box for a project dispatcher and the server keeps homes for them, it gets 20 GiB of the server's disk. The setup doesn't turn the project on. You do that in the workflows' settings.",
    "",
    "The exact names, for the record:",
    "",
    `- Planner: ${modelExactly(settings.planner)}`,
    `- Builder: ${modelExactly(settings.builder)}`,
    ...settings.reviewers.map((model, at) => `- Reviewer ${at + 1}: ${modelExactly(model)}`),
    `- V3 Studio project: ${settings.project}`,
    `- Its name in the settings: ${settings.name}`,
    "- Its folder on the server, and the folder of its worktrees:",
    "",
    ...block(`${settings.checkout}\n${settings.worktrees}`),
  ].join("\n");
