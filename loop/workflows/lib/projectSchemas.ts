// What setting up a project takes and gives, and what is read for it. The app reads the same shapes
// from `packages/contracts/src/projectSetup.ts`, which these files can take only types from:
// `test/projectSetup.test.ts` reads what the runs return with the contract's own schemas.
import type * as contract from "@t3tools/contracts/projectSetup";

const Text = Schema.String;
const Texts = Schema.Array(Text);

export const Model = Schema.Struct({
  instanceId: Text,
  model: Text,
  options: Schema.optional(
    Schema.Array(Schema.Struct({ id: Text, value: Schema.Union([Text, Schema.Boolean]) })),
  ),
});
export type Model = typeof Model.Type;

const fields = {
  repo: Text,
  base: Text,
  dailyUsdMicros: Schema.Number,
  checks: Texts,
  buildersChangeChecks: Schema.Boolean,
  planner: Model,
  builder: Model,
  reviewers: Schema.Array(Model),
  workspace: Text,
  sites: Text,
  labels: Texts,
  started: Schema.NullOr(Text),
  done: Text,
  instructions: Text,
  firstTicket: Schema.NullOr(Schema.Struct({ title: Text, body: Text })),
};
/** One list of tickets: a tracker, and the prefix, repository or team on it. */
export const Tickets = Schema.Struct({ tracker: Text, scope: Text });
export type Tickets = typeof Tickets.Type;
/** An image file in the project's repository, at a commit. */
export const Image = Schema.Struct({ path: Text, commit: Text });
export type Image = typeof Image.Type;
export const Choices = Schema.Struct({
  ...fields,
  packages: Schema.optional(Texts),
  image: Schema.optionalKey(Schema.NullOr(Image)),
  tickets: Schema.optional(Tickets),
}) satisfies Codec<contract.ProjectSetupChoices>;
export type Choices = typeof Choices.Type;
export type Choice = keyof Choices;

/** What is set for the project already, by choice. */
export const Held = Schema.Struct({
  repo: Schema.optional(fields.repo),
  base: Schema.optional(fields.base),
  dailyUsdMicros: Schema.optional(fields.dailyUsdMicros),
  checks: Schema.optional(fields.checks),
  buildersChangeChecks: Schema.optional(fields.buildersChangeChecks),
  planner: Schema.optional(fields.planner),
  builder: Schema.optional(fields.builder),
  reviewers: Schema.optional(fields.reviewers),
  workspace: Schema.optional(fields.workspace),
  sites: Schema.optional(fields.sites),
  labels: Schema.optional(fields.labels),
  started: Schema.optional(fields.started),
  done: Schema.optional(fields.done),
  instructions: Schema.optional(fields.instructions),
  packages: Schema.optional(Texts),
  image: Schema.optional(Image),
  tickets: Schema.optional(Tickets),
});
export type Held = typeof Held.Type;

export const Settings = Schema.Struct({
  ...fields,
  packages: Schema.optional(Texts),
  image: Schema.optional(Schema.Struct({ ...Image.fields, text: Text })),
  tickets: Schema.optional(Tickets),
  /** The list the project was bound to and leaves; left out for one bound to none. */
  from: Schema.optional(Tickets),
  project: Text,
  name: Text,
  checkout: Text,
  worktrees: Text,
});

export const Note = Schema.Struct({
  text: Text,
  todo: Schema.optional(Text),
  url: Schema.optional(Text),
  choice: Schema.optional(Text),
});
export type Note = typeof Note.Type;

const proposed = <A, I>(value: Codec<A, I>) =>
  Schema.Struct({
    value: Schema.NullOr(value),
    why: Text,
    by: Schema.Literals(["rules", "model"]),
  });
/** A package of Ubuntu's, and why the project gets it. */
export const Tool = Schema.Struct({
  name: Text,
  why: Text,
  by: Schema.Literals(["rules", "model"]),
});
export type Tool = typeof Tool.Type;
const ModelList = Schema.Struct({
  known: Schema.Array(Model),
  allowed: Schema.NullOr(Texts),
});
const Workspaces = Schema.Array(Schema.Struct({ name: Text, roles: Texts }));
const Sites = Schema.Array(Schema.Struct({ name: Text, opens: Texts }));

/** A list the tickets can live in, with what is proposed for them there. */
const TicketList = Schema.Struct({
  ...Tickets.fields,
  isNew: Schema.Boolean,
  labels: Texts,
  states: Texts,
  picks: Schema.Struct({
    tickets: proposed(Tickets),
    labels: proposed(fields.labels),
    started: proposed(fields.started),
    done: proposed(fields.done),
  }),
});
export type TicketList = typeof TicketList.Type;

export const Lists = Schema.Struct({
  repos: Texts,
  branches: Texts,
  checks: Texts,
  models: Schema.Struct({ planner: ModelList, builder: ModelList, reviewers: ModelList }),
  fewestReviewers: Schema.Number,
  dailyUsdMicros: Schema.Struct({ min: Schema.Number, max: Schema.Number }),
  workspaces: Workspaces,
  sites: Sites,
  labels: Texts,
  states: Texts,
  packages: Schema.optional(Schema.Array(Tool)),
  images: Schema.optional(Schema.Array(Schema.Struct({ ...Image.fields, inUse: Schema.Boolean }))),
  tickets: Schema.optional(Schema.Array(TicketList)),
});
export type Lists = typeof Lists.Type;

export const Proposal = Schema.Struct({
  project: Text,
  name: Text,
  already: Schema.Boolean,
  choices: Schema.Struct({
    repo: proposed(fields.repo),
    base: proposed(fields.base),
    dailyUsdMicros: proposed(fields.dailyUsdMicros),
    checks: proposed(fields.checks),
    buildersChangeChecks: proposed(fields.buildersChangeChecks),
    planner: proposed(fields.planner),
    builder: proposed(fields.builder),
    reviewers: proposed(fields.reviewers),
    workspace: proposed(fields.workspace),
    sites: proposed(fields.sites),
    labels: proposed(fields.labels),
    started: proposed(fields.started),
    done: proposed(fields.done),
    instructions: proposed(fields.instructions),
    firstTicket: proposed(fields.firstTicket),
    packages: Schema.optionalKey(proposed(Texts)),
    image: Schema.optionalKey(proposed(Image)),
    tickets: Schema.optionalKey(proposed(Tickets)),
  }),
  lists: Lists,
  blocked: Schema.Array(Note),
  notYet: Schema.Array(Note),
}) satisfies Codec<contract.ProjectProposal>;
export type Proposal = typeof Proposal.Type;

export const Problem = Schema.Struct({ choice: Schema.NullOr(Text), text: Text });
export type Problem = typeof Problem.Type;

export const Part = Schema.Struct({
  title: Text,
  state: Schema.Literals(["done", "missing"]),
  ...Note.fields,
});
export type Part = typeof Part.Type;
export const Result = Schema.Union([
  Schema.Struct({ state: Schema.Literal("refused"), problems: Schema.Array(Problem) }),
  Schema.Struct({ state: Schema.Literal("declined"), text: Text }),
  Schema.Struct({ state: Schema.Literals(["ready", "incomplete"]), parts: Schema.Array(Part) }),
]) satisfies Codec<contract.ProjectSetupResult>;
export type Result = typeof Result.Type;

/** What `v3studio-project list` prints. */
export const Server = Schema.Struct({
  workspaces: Workspaces,
  sites: Sites,
  homes: Schema.Boolean,
  /** The warden's App's installation on each account, by its name in small letters. */
  installations: Schema.Record(Text, Schema.Number),
  fewestReviewers: Schema.NullOr(Schema.Number),
  confirmed: Schema.Boolean,
  dailyUsdMicros: Schema.Record(Text, Schema.Number),
  buildersChangeChecks: Texts,
  /** The state of Ubuntu's archive that workspaces are built from; without it none can be. */
  packages: Schema.optional(
    Schema.Struct({ snapshot: Schema.String.check(Schema.isPattern(/^\d{8}T\d{6}Z$/)) }),
  ),
  /** It can build one from a project's own image file. An older command doesn't say. */
  imageFiles: Schema.optional(Schema.Boolean),
  projects: Schema.Array(
    Schema.Struct({
      repo: Text,
      workspace: Schema.NullOr(Text),
      sites: Schema.NullOr(Text),
      checks: Schema.NullOr(Texts),
      /** What was added to its workspace; an older command doesn't say. */
      packages: Schema.optional(Texts),
      image: Schema.optional(Image),
    }),
  ),
});
export type Server = typeof Server.Type;

/** The project's repository as GitHub has it, for the branch it is read for. */
export const Repository = Schema.Struct({
  id: Schema.Number,
  /** Its name on GitHub, in small letters, which may have changed. */
  name: Text,
  admin: Schema.Boolean,
  archived: Schema.Boolean,
  defaultBranch: Text,
  /** It has no commit yet; `branches` then holds the branch its first one goes to. */
  empty: Schema.Boolean,
  branches: Texts,
  /** The branch read, and its newest commit; null for one that isn't there. */
  base: Text,
  head: Schema.NullOr(Text),
  mergeMethod: Schema.Literals(["squash", "merge", "rebase"]),
  /** The checks that ran, each with whether it ran on all of the commits looked at. */
  checks: Schema.Array(
    Schema.Struct({ name: Text, everywhere: Schema.Boolean, actions: Schema.Boolean }),
  ),
  /** How many recent pull requests they ran on; 0 when only the branch itself had any. */
  pulls: Schema.Number,
  /** Checks a card can't show by their name, which are left out. */
  unshown: Schema.Number,
});
export type Repository = typeof Repository.Type;

/** The loop's own App: which it is, where it is installed, and whether it reaches the repository. */
export const LoopApp = Schema.Struct({
  id: Schema.Number,
  slug: Text,
  account: Text,
  reaches: Schema.Boolean,
  lacks: Texts,
});
export type LoopApp = typeof LoopApp.Type;

const Listed = Schema.Struct({
  values: Texts,
  problem: Schema.NullOr(Text),
  /** Nothing is listed, so any may be written. */
  typed: Schema.Boolean,
});
const Read = <A, I>(value: Codec<A, I>) =>
  Schema.Union([Schema.Struct({ found: value }), Schema.Struct({ problem: Note })]);

/** All that a proposal and a setup go by, read by code. */
export const Facts = Schema.Struct({
  project: Text,
  title: Text,
  root: Text,
  worktrees: Schema.NullOr(Text),
  repos: Listed,
  labels: Listed,
  states: Listed,
  /** Where its tickets live, as V3 Studio has it; left out when that couldn't be read. */
  tickets: Schema.optional(
    Schema.Struct({
      now: Schema.NullOr(Tickets),
      /** Somebody picked that list for it. */
      bound: Schema.Boolean,
      lists: Schema.Array(
        Schema.Struct({ ...Tickets.fields, isNew: Schema.Boolean, labels: Listed, states: Listed }),
      ),
      /** The warden can read that choice on a card. Without, it is offered to nobody. */
      shown: Schema.Boolean,
    }),
  ),
  /** The image files its workspace can be built from; left out where a setup can't name one. */
  images: Schema.optional(
    Schema.Struct({
      /** The newest commit of its branch, and the files there. */
      commit: Schema.NullOr(Text),
      paths: Texts,
      /** The one it is built from now is another there. */
      changed: Schema.Boolean,
    }),
  ),
  /** The repository it is for; null when the project has none on GitHub. */
  repo: Schema.NullOr(Text),
  /** What its clone on this server says: whether it is one, and whether it has commits. */
  clone: Schema.Struct({ there: Schema.Boolean, commits: Schema.Boolean }),
  server: Read(Server),
  /** The loop's own list of projects on this server, and why nothing can be added to it. */
  list: Schema.NullOr(Note),
  github: Read(Repository),
  app: Read(LoopApp),
  /** Its name in the loop's settings, and whether it is there already. */
  name: Text,
  already: Schema.Boolean,
  /** It has briefs that no setup wrote, so what every agent is told can't be set here. */
  ownBriefs: Schema.Boolean,
  /** Another project of this server has the repository. */
  taken: Schema.NullOr(Text),
  held: Held,
  models: Schema.Struct({ planner: ModelList, builder: ModelList, reviewers: ModelList }),
  /** The first ticket was filed already. */
  filed: Schema.Boolean,
});
export type Facts = typeof Facts.Type;
