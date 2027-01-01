import * as Schema from "effect/Schema";

/**
 * Setting up a project for the loop's workflows. A run of `PROJECT_PROPOSAL_WORKFLOW` reads the
 * project and proposes every choice; a run of `PROJECT_SETUP_WORKFLOW` checks the choices the owner
 * kept or changed, asks on one card and does it. Both are started with `workflows.start` and read
 * with `workflows.get`, whose `run.result` holds the whole of what they return.
 */
export const PROJECT_PROPOSAL_WORKFLOW = "loop-project-proposal";
export const PROJECT_SETUP_WORKFLOW = "loop-project-setup";
/**
 * Finds packages of Ubuntu's by a part of a name or of what one is. A run of it ends `skipped`, so the
 * server keeps few of them: what it found is the `result` of its one step, `PACKAGE_SEARCH_STEP`.
 */
export const PACKAGE_SEARCH_WORKFLOW = "loop-package-search";
export const PACKAGE_SEARCH_STEP = "search";
/** The question of a setup run that shows all of the setup: its Yes is `Set up`. */
export const PROJECT_SETUP_QUESTION = "setup";

/** The V3 Studio project to propose a setup for. A new repository is a project there first. */
export const ProjectProposalInput = Schema.Struct({ project: Schema.String });
export type ProjectProposalInput = typeof ProjectProposalInput.Type;

export const ProjectSetupModel = Schema.Struct({
  instanceId: Schema.String,
  model: Schema.String,
  options: Schema.optional(
    Schema.Array(
      Schema.Struct({ id: Schema.String, value: Schema.Union([Schema.String, Schema.Boolean]) }),
    ),
  ),
});
export type ProjectSetupModel = typeof ProjectSetupModel.Type;

export const ProjectSetupTicket = Schema.Struct({ title: Schema.String, body: Schema.String });

const fields = {
  /** `owner/name` on GitHub, in lower case. */
  repo: Schema.String,
  /** The branch finished changes merge into. */
  base: Schema.String,
  /** The most its agents may spend in a UTC day, in millionths of a US dollar: whole cents. */
  dailyUsdMicros: Schema.Number,
  /** The checks on GitHub that must pass before a merge: at least one. */
  checks: Schema.Array(Schema.String),
  /** Its builders may change the repository's CI files, as they must to add a first check. */
  buildersChangeChecks: Schema.Boolean,
  planner: ProjectSetupModel,
  builder: ProjectSetupModel,
  /** At least `lists.fewestReviewers`, each on a different model. */
  reviewers: Schema.Array(ProjectSetupModel),
  /** What its agents' boxes hold, by a name in `lists.workspaces`. */
  workspace: Schema.String,
  /** What its boxes may reach, by a name in `lists.sites`. */
  sites: Schema.String,
  /** A ticket it works on has all of these labels. */
  labels: Schema.Array(Schema.String),
  /** The tracker's state when work starts; null for none. */
  started: Schema.NullOr(Schema.String),
  /** The tracker's state once merged. */
  done: Schema.String,
  /** What every agent is told of the project: what it is, how to build and test it. */
  instructions: Schema.String,
  /** A ticket filed at the end of the setup, such as one that adds the `Test` check. */
  firstTicket: Schema.NullOr(ProjectSetupTicket),
};
/**
 * Ubuntu packages added to the workspace for this project alone, by their names in Ubuntu's archive:
 * at most 100. Left out, a new project has none, and one that is set up keeps those it has.
 */
const packages = Schema.Array(Schema.String);
/** An image file in the project's repository, as a commit of its branch has it. */
export const ProjectSetupImage = Schema.Struct({
  path: Schema.String,
  /** All 40 hex digits. */
  commit: Schema.String,
});
export type ProjectSetupImage = typeof ProjectSetupImage.Type;
/**
 * One list of tickets: a prefix of V3 Studio's own (`v3studio`), the issues of a repository on
 * `github`, or what a project uses of another tracker, such as a team on `linear`.
 */
export const ProjectSetupTickets = Schema.Struct({
  tracker: Schema.String,
  scope: Schema.String,
});
export type ProjectSetupTickets = typeof ProjectSetupTickets.Type;
/** All that the owner may choose. */
export const ProjectSetupChoices = Schema.Struct({
  ...fields,
  /** Where its tickets live, out of `lists.tickets`. Left out, they stay where they are. */
  tickets: Schema.optional(ProjectSetupTickets),
  packages: Schema.optional(packages),
  /**
   * The project's own image file, out of `lists.images`, which its workspace is built from in place of
   * adding `packages`; null for none. Left out, a project that is set up keeps what it has:
   * so no `undefined`, which would be saved as null.
   */
  image: Schema.optionalKey(Schema.NullOr(ProjectSetupImage)),
});
export type ProjectSetupChoices = typeof ProjectSetupChoices.Type;

/** A choice filled in: `value` is null when only the owner can make it, and `why` says so. */
const proposed = <S extends Schema.Top>(value: S) =>
  Schema.Struct({
    value: Schema.NullOr(value),
    why: Schema.String,
    /** Who picked it: V3 Studio by its rules, or a model that read the repository. */
    by: Schema.Literals(["rules", "model"]),
  });

/** Something that is missing, in plain words, with what to do about it and where. */
export const ProjectSetupNote = Schema.Struct({
  text: Schema.String,
  todo: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  /** The choice it is about, by its name above. */
  choice: Schema.optional(Schema.String),
});
export type ProjectSetupNote = typeof ProjectSetupNote.Type;

const ModelList = Schema.Struct({
  /** Models that work for the role on this server, from the projects set up already. */
  known: Schema.Array(ProjectSetupModel),
  /** Names, or a start and `*`, the role may run on; null for any. */
  allowed: Schema.NullOr(Schema.Array(Schema.String)),
});

/** What a proposal run returns. */
export const ProjectProposal = Schema.Struct({
  project: Schema.String,
  /** The project's name in the loop's settings once it is set up. */
  name: Schema.String,
  /** The settings have the project already. A setup then goes on with what is missing. */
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
    /** A null `value` is a choice here: no state, or no ticket. */
    started: proposed(fields.started),
    done: proposed(fields.done),
    instructions: proposed(fields.instructions),
    firstTicket: proposed(fields.firstTicket),
    /** Left out when this server can't build a project a workspace of its own. */
    packages: Schema.optionalKey(proposed(packages)),
    /** Null for none. Left out when there is no such file, or this server can't build from one. */
    image: Schema.optionalKey(proposed(ProjectSetupImage)),
    /** Left out when this server can't choose where a project's tickets live. */
    tickets: Schema.optionalKey(proposed(ProjectSetupTickets)),
  }),
  /** What the choices may be. The setup refuses others. */
  lists: Schema.Struct({
    repos: Schema.Array(Schema.String),
    branches: Schema.Array(Schema.String),
    checks: Schema.Array(Schema.String),
    models: Schema.Struct({ planner: ModelList, builder: ModelList, reviewers: ModelList }),
    fewestReviewers: Schema.Number,
    dailyUsdMicros: Schema.Struct({ min: Schema.Number, max: Schema.Number }),
    /** Named by the project that uses it already; `roles` are the agents it has a box for. */
    workspaces: Schema.Array(
      Schema.Struct({ name: Schema.String, roles: Schema.Array(Schema.String) }),
    ),
    sites: Schema.Array(Schema.Struct({ name: Schema.String, opens: Schema.Array(Schema.String) })),
    /** Of the list its tickets live in now, as are the choices made from them. */
    labels: Schema.Array(Schema.String),
    states: Schema.Array(Schema.String),
    /** Where its tickets can live. A setup's labels and states are those of the one it picks. */
    tickets: Schema.optional(
      Schema.Array(
        Schema.Struct({
          ...ProjectSetupTickets.fields,
          /** A prefix that nothing uses yet, which the setup makes. */
          isNew: Schema.Boolean,
          labels: Schema.Array(Schema.String),
          states: Schema.Array(Schema.String),
          /** What is proposed with this list, in place of the choices of these names. */
          picks: Schema.Struct({
            tickets: proposed(ProjectSetupTickets),
            labels: proposed(fields.labels),
            started: proposed(fields.started),
            done: proposed(fields.done),
          }),
        }),
      ),
    ),
    /** The image files there are, each at the commit it would be built from. */
    images: Schema.optional(
      Schema.Array(
        Schema.Struct({
          ...ProjectSetupImage.fields,
          /** The project's workspace is built from this one now, and the branch has gone on since. */
          inUse: Schema.Boolean,
        }),
      ),
    ),
    /** Why each package is there: those picked, and others the project seems to need. */
    packages: Schema.optional(
      Schema.Array(
        Schema.Struct({
          name: Schema.String,
          why: Schema.String,
          by: Schema.Literals(["rules", "model"]),
        }),
      ),
    ),
  }),
  /** What must be put right before a setup can start: it refuses while one is left. */
  blocked: Schema.Array(ProjectSetupNote),
  /** What the project can't do yet once it is set up. */
  notYet: Schema.Array(ProjectSetupNote),
});
export type ProjectProposal = typeof ProjectProposal.Type;

export const ProjectSetupInput = Schema.Struct({
  project: Schema.String,
  choices: ProjectSetupChoices,
});
export type ProjectSetupInput = typeof ProjectSetupInput.Type;

/** What a setup run returns. */
export const ProjectSetupResult = Schema.Union([
  /** The choices didn't pass, so nothing was asked or changed. */
  Schema.Struct({
    state: Schema.Literal("refused"),
    problems: Schema.Array(
      Schema.Struct({
        /** The choice it is about, by its name above; null for none in particular. */
        choice: Schema.NullOr(Schema.String),
        text: Schema.String,
      }),
    ),
  }),
  /** The owner said no, or no Yes counted: nothing changed. */
  Schema.Struct({ state: Schema.Literal("declined"), text: Schema.String }),
  /** `ready` once nothing is `missing`. A setup started again goes on from there. */
  Schema.Struct({
    state: Schema.Literals(["ready", "incomplete"]),
    parts: Schema.Array(
      Schema.Struct({
        title: Schema.String,
        state: Schema.Literals(["done", "missing"]),
        /** Its `choice` is the one to change when it is missing for what was chosen. */
        ...ProjectSetupNote.fields,
      }),
    ),
  }),
]);
export type ProjectSetupResult = typeof ProjectSetupResult.Type;

/** 2 to 60 characters. */
export const PackageSearchInput = Schema.Struct({ query: Schema.String });
export type PackageSearchInput = typeof PackageSearchInput.Type;

/** What a search found, the closest first. */
export const PackageSearchResult = Schema.Struct({
  packages: Schema.Array(Schema.Struct({ name: Schema.String, summary: Schema.String })),
  /** There are more than these: a longer word finds fewer. */
  more: Schema.Boolean,
});
export type PackageSearchResult = typeof PackageSearchResult.Type;
