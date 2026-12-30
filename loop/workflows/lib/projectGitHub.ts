// What a project's setup changes on GitHub, as whoever the server is signed in as: which App may
// reach the repository, its first commit, and the branch rules. Each looks first and adds only what
// is missing, so one cut short goes on. Used only inside steps.
import * as programs from "./projectPrograms.ts";

/** The gate's status, which only the warden's App may give. */
const GATE = "loop/gate";
/** GitHub's own number for a repository's administrators. */
const ADMINISTRATORS = 5;

export const rulesPage = (repo: string) => `https://github.com/${repo}/settings/rules`;

/** Lets an App that is installed on the account reach one more repository; false when refused. */
export const letIn = async (installation: number, repository: number) => {
  const { status } = await programs.gh(
    "PUT",
    `user/installations/${installation}/repositories/${repository}`,
  );
  return status < 300;
};

/** Gives an empty repository its first commit, a README with its name; false when it has one. */
export const firstCommit = async (repo: string) => {
  const branches = await programs.read<ReadonlyArray<unknown>>(`repos/${repo}/branches?per_page=1`);
  if (branches.length > 0) return false;
  const { status } = await programs.gh("PUT", `repos/${repo}/contents/README.md`, {
    message: "Add a README",
    content: Buffer.from(`# ${repo.split("/")[1]}\n`).toString("base64"),
  });
  if (status >= 300) throw new Error(`GitHub refused the first commit, with ${status}`);
  return true;
};

export interface RulesFor {
  readonly repo: string;
  readonly base: string;
  readonly checks: ReadonlyArray<string>;
  /** The loop's App, which merges, and the warden's, whose word the gate is. */
  readonly loopApp: number;
  readonly gateApp: number;
}
interface Ruleset {
  readonly name: string;
  readonly target: string;
  readonly enforcement: string;
  readonly conditions?: {
    readonly ref_name?: {
      readonly include?: ReadonlyArray<string>;
      readonly exclude?: ReadonlyArray<string>;
    };
  };
  readonly bypass_actors?: ReadonlyArray<{
    readonly actor_id: number | null;
    readonly actor_type: string;
    readonly bypass_mode: string;
  }>;
  readonly rules?: ReadonlyArray<Rule>;
}
interface Rule {
  readonly type: string;
  readonly parameters?: {
    readonly strict_required_status_checks_policy?: boolean;
    readonly required_status_checks?: ReadonlyArray<{
      readonly context: string;
      readonly integration_id?: number | null;
    }>;
  };
}

/**
 * The two rulesets of `loop/warden/README.md`, "The rules the owner sets on GitHub". They are two, as
 * whoever may pass one rule of a ruleset passes all of it: the loop's App may update the branch, and
 * must wait for the gate all the same.
 */
export const rulesets = ({ repo: _, base, checks, loopApp, gateApp }: RulesFor) => {
  const shared = {
    target: "branch",
    enforcement: "active",
    conditions: { ref_name: { include: [`refs/heads/${base}`], exclude: [] } },
  };
  const administrators = {
    actor_id: ADMINISTRATORS,
    actor_type: "RepositoryRole",
    bypass_mode: "always",
  };
  return [
    {
      name: `V3 Studio: who may change ${base}`,
      ...shared,
      bypass_actors: [
        administrators,
        { actor_id: loopApp, actor_type: "Integration", bypass_mode: "always" },
      ],
      rules: [{ type: "update" }, { type: "deletion" }],
    },
    {
      name: `V3 Studio: what must pass before a merge into ${base}`,
      ...shared,
      bypass_actors: [administrators],
      rules: [
        {
          type: "required_status_checks",
          parameters: {
            strict_required_status_checks_policy: false,
            required_status_checks: [
              { context: GATE, integration_id: gateApp },
              ...checks.map((context) => ({ context })),
            ],
          },
        },
      ],
    },
  ] satisfies ReadonlyArray<Ruleset>;
};

const words = (texts: ReadonlyArray<string>) => JSON.stringify([...texts].toSorted());
const required = (rules: ReadonlyArray<Rule> | undefined) =>
  (rules ?? []).flatMap((rule) =>
    (rule.parameters?.required_status_checks ?? []).map(
      ({ context, integration_id }) => `${context} ${integration_id ?? ""}`,
    ),
  );
/** What a ruleset does, for two to be compared whatever else GitHub says of them. */
const does = (set: Ruleset) =>
  JSON.stringify([
    set.target,
    set.enforcement,
    words(set.conditions?.ref_name?.include ?? []),
    words(set.conditions?.ref_name?.exclude ?? []),
    words(
      (set.bypass_actors ?? []).map(
        (one) => `${one.actor_type} ${one.actor_id} ${one.bypass_mode}`,
      ),
    ),
    words((set.rules ?? []).map(({ type }) => type)),
    (set.rules ?? []).some((one) => one.parameters?.strict_required_status_checks_policy === true),
    words(required(set.rules)),
  ]);

/** Adds the rulesets that aren't there; why not, when GitHub refuses or another has the name. */
export const addRules = async (to: RulesFor): Promise<"added" | "refused" | "others"> => {
  const at = `repos/${to.repo}/rulesets`;
  const listed = await programs.gh("GET", `${at}?includes_parents=false&per_page=100`);
  if (programs.refused(listed)) return "refused";
  if (listed.status !== 200) throw programs.failed(listed);
  const there = listed.json as ReadonlyArray<{ readonly id: number; readonly name: string }>;
  for (const wanted of rulesets(to)) {
    const same = there.find(({ name }) => name === wanted.name);
    if (same === undefined) {
      const answer = await programs.gh("POST", at, wanted);
      if (programs.refused(answer)) return "refused";
      if (answer.status >= 300) throw programs.failed(answer);
    } else if (does(await programs.read<Ruleset>(`${at}/${Number(same.id)}`)) !== does(wanted)) {
      return "others";
    }
  }
  return "added";
};

/** Whether GitHub says that these rules are in force on the branch. */
export const rulesHold = async (to: RulesFor) => {
  const rules = await programs.read<ReadonlyArray<Rule>>(
    `repos/${to.repo}/rules/branches/${encodeURIComponent(to.base)}?per_page=100`,
  );
  const now = new Set(required(rules));
  return (
    rules.some(({ type }) => type === "update") &&
    now.has(`${GATE} ${to.gateApp}`) &&
    to.checks.every((check) => [...now].some((one) => one.slice(0, one.lastIndexOf(" ")) === check))
  );
};
