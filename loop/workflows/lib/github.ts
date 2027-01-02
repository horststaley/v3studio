// GitHub as the loop's own GitHub App: read PRs and CI, comment, take a PR out of draft and
// merge it at an exact head.
// Each call mints a token for the one repo and keeps it in memory for that call alone, so no
// token reaches a step's journaled result. Used only inside steps.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import {
  type ActionsJob,
  ASKS_CHECK,
  type CheckRun,
  type CommitStatus,
  ciOf,
  failedJobs,
  GATE_CONTEXT,
  gateStatusProblem,
  type GateStatus,
  lastCheckOf,
  neverBegan,
  prName,
} from "./decide.ts";
import { LOG_READ_BYTES, logEnd, logShare } from "./logs.ts";
import type { Ci, Gate, JobLog, Landed, Pull } from "./schemas.ts";
import { readSummary } from "./summary.ts";
import { gateRefusal, LAST_CANCELLED } from "./words.ts";

export interface GitHubConfig {
  /** GitHub's REST API. Plain `http://` only to this machine, for tests. */
  readonly api: string;
  /** The loop's App: its client id, its private key's file and its installation. */
  readonly app: {
    readonly client_id: string;
    readonly private_key: string;
    readonly installation: number;
  };
  /** The login the warden's own App posts `loop/gate` as, such as `loop-gate[bot]`. */
  readonly gate_app: string;
}

const CALL_MS = 30_000;
/** How long all of a head's failed jobs' logs may take to read. */
const LOGS_MS = 120_000;
// What the run asks GitHub to do and read, and nothing more. Taking a PR out of draft is a
// write to the pull request.
const PERMISSIONS = {
  contents: "write",
  pull_requests: "write",
  checks: "read",
  statuses: "read",
} as const;
// Asked for in a token of its own, as GitHub refuses a whole token over one permission the App
// lacks, and only a fix step's brief and Aristotle's nights need it.
const LOG_PERMISSIONS = { actions: "read" } as const;

const base64url = (data: Buffer | string) => Buffer.from(data).toString("base64url");

const appJwt = (app: GitHubConfig["app"], key: string, nowSeconds: number) => {
  const head = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  // Issued a minute early for clock drift, and good for nine minutes: GitHub takes ten at most.
  const claims = base64url(
    JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: app.client_id }),
  );
  const signature = NodeCrypto.sign("RSA-SHA256", Buffer.from(`${head}.${claims}`), key);
  return `${head}.${claims}.${base64url(signature)}`;
};

const checkApi = (api: string) => {
  const url = URL.parse(api);
  const local = url !== null && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
  if (url === null || !(url.protocol === "https:" || (url.protocol === "http:" && local))) {
    throw new Error(`github.api must be an https:// address, not ${api}`);
  }
  return api.replace(/\/+$/, "");
};

/** GitHub's GraphQL endpoint: `/graphql` beside GitHub.com's API, `/api/graphql` on a server. */
const graphqlApi = (api: string) => `${checkApi(api).replace(/\/api\/v3$/, "/api")}/graphql`;

const fetchJson = async (
  url: string,
  authorization: string,
  method: string,
  path: string,
  body?: object,
): Promise<{ readonly status: number; readonly json: unknown }> => {
  const response = await fetch(url, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      authorization,
      "x-github-api-version": "2022-11-28",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: "manual",
    signal: AbortSignal.timeout(CALL_MS),
  });
  const text = await response.text();
  let json: unknown = null;
  try {
    json = text === "" ? null : JSON.parse(text);
  } catch {
    throw new Error(`GitHub answered ${method} ${path} with HTTP ${response.status} and no JSON`);
  }
  return { status: response.status, json };
};

const send = (
  config: GitHubConfig,
  authorization: string,
  method: string,
  path: string,
  body?: object,
) => fetchJson(`${checkApi(config.api)}${path}`, authorization, method, path, body);

const failed = (method: string, path: string, answer: { status: number; json: unknown }) => {
  const message = (answer.json as { message?: unknown } | null)?.message;
  return new Error(
    `GitHub answered ${method} ${path} with HTTP ${answer.status}${typeof message === "string" ? `: ${message.slice(0, 200)}` : ""}`,
  );
};

/** A token of the loop's App for `repo` alone, with only what the run needs. */
const repoToken = async (
  config: GitHubConfig,
  repo: string,
  permissions: Readonly<Record<string, string>> = PERMISSIONS,
) => {
  const key = await NodeFSP.readFile(config.app.private_key, "utf8");
  const jwt = appJwt(config.app, key, Math.floor(Date.now() / 1000));
  const path = `/app/installations/${config.app.installation}/access_tokens`;
  const name = repo.split("/")[1] ?? repo;
  const answer = await send(config, `Bearer ${jwt}`, "POST", path, {
    repositories: [name],
    permissions,
  });
  const token = (answer.json as { token?: unknown } | null)?.token;
  if (answer.status !== 201 || typeof token !== "string" || token === "") {
    throw failed("POST", path, { status: answer.status, json: null });
  }
  return token;
};

/** What the loop's App needs in a repository. */
const NEEDS = { ...PERMISSIONS, ...LOG_PERMISSIONS };

/** Which App the loop's own is, where it is installed, and whether that reaches `repo`. */
export const appOn = async (config: GitHubConfig, repo: string) => {
  const key = await NodeFSP.readFile(config.app.private_key, "utf8");
  const jwt = `Bearer ${appJwt(config.app, key, Math.floor(Date.now() / 1000))}`;
  const get = async (path: string) => {
    const answer = await send(config, jwt, "GET", path);
    if (answer.status !== 200 && answer.status !== 404) throw failed("GET", path, answer);
    return answer.status === 200 ? answer.json : undefined;
  };
  const { installation } = config.app;
  const [app, at, on] = (await Promise.all([
    get("/app"),
    get(`/app/installations/${installation}`),
    get(`/repos/${repo}/installation`),
  ])) as [
    { readonly id: number; readonly slug: string } | undefined,
    (
      | {
          readonly account: { readonly login: string };
          readonly permissions: Readonly<Record<string, string>>;
        }
      | undefined
    ),
    { readonly id: number; readonly suspended_at?: string | null } | undefined,
  ];
  if (app === undefined || at === undefined) {
    throw new Error("GitHub doesn't know the loop's own App, or where it is installed");
  }
  return {
    id: app.id,
    slug: app.slug,
    account: at.account.login.toLowerCase(),
    // GitHub names a suspended installation too, which gets no token.
    reaches: on?.id === installation && (on.suspended_at ?? null) === null,
    lacks: Object.entries(NEEDS).flatMap(([name, level]) => {
      const has = at.permissions[name];
      return has === "write" || has === level ? [] : [`${name}: ${level}`];
    }),
  };
};

/** Runs `use` with a client for `repo` holding a fresh token, as one effect a step can run. */
export const withRepo = <A>(
  config: GitHubConfig,
  repo: string,
  use: (
    call: (
      method: string,
      path: string,
      body?: object,
    ) => Promise<{ status: number; json: unknown }>,
    token: string,
  ) => Promise<A>,
  permissions?: Readonly<Record<string, string>>,
) =>
  Effect.tryPromise({
    try: async () => {
      const token = await repoToken(config, repo, permissions);
      return use(
        (method, path, body) =>
          send(config, `Bearer ${token}`, method, `/repos/${repo}${path}`, body),
        token,
      );
    },
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });

/** What GitHub answers at `path`; any other answer than 200 fails. */
export const ok = async (
  call: (method: string, path: string) => Promise<{ status: number; json: unknown }>,
  path: string,
) => {
  const answer = await call("GET", path);
  if (answer.status !== 200) throw failed("GET", path, answer);
  return answer.json;
};

interface PullJson {
  readonly number: number;
  /** The PR's GraphQL id. */
  readonly node_id?: string;
  readonly state: string;
  readonly draft?: boolean;
  readonly merged?: boolean;
  readonly merged_at?: string | null;
  readonly merge_commit_sha?: string | null;
  readonly mergeable_state?: string;
  readonly labels?: ReadonlyArray<{ readonly name: string }>;
  readonly body?: string | null;
  readonly html_url: string;
  readonly head: {
    readonly sha: string;
    readonly ref: string;
    readonly repo: { readonly full_name: string } | null;
  };
  readonly base: { readonly ref: string; readonly repo?: { readonly full_name: string } };
}

const pullOf = (json: PullJson): Pull => ({
  number: json.number,
  state:
    json.merged === true || (json.merged_at ?? null) !== null
      ? "merged"
      : json.state === "open"
        ? "open"
        : "closed",
  head: json.head.sha,
  headRef: json.head.ref,
  headRepo: json.head.repo?.full_name ?? null,
  base: json.base.ref,
  url: json.html_url,
});

const readPullWith = async (
  call: (method: string, path: string) => Promise<{ status: number; json: unknown }>,
  number: number,
) => (await ok(call, `/pulls/${number}`)) as PullJson;

/** The PR as GitHub has it now. */
export const readPull = (config: GitHubConfig, repo: string, number: number) =>
  withRepo(config, repo, async (call) => pullOf(await readPullWith(call, number)));

/** Every PR, open or not, from one of the repo's own `branches`. */
export const pullsFrom = (config: GitHubConfig, repo: string, branches: ReadonlyArray<string>) =>
  withRepo(config, repo, async (call) => {
    const found: Array<Pull> = [];
    for (const branch of branches) {
      const head = encodeURIComponent(`${repo.split("/")[0]}:${branch}`);
      for (let page = 1; ; page++) {
        const listed = (await ok(
          call,
          `/pulls?state=all&head=${head}&per_page=100&page=${page}`,
        )) as ReadonlyArray<PullJson>;
        // `head` names an owner, not a repo, and one GitHub can't read lists every PR. Compared
        // with the PR's own base, as the settings may spell the repo's name in another case.
        const own = listed.filter(
          ({ head, base }) => head.ref === branch && head.repo?.full_name === base.repo?.full_name,
        );
        found.push(...own.map(pullOf));
        if (listed.length < 100) break;
      }
    }
    return found;
  });

/**
 * Where CI stands on the PR's head now: its check runs and the latest status of each context.
 * GitHub runs no CI on a PR that conflicts with its base, so pending CI on one is a conflict.
 * GitHub works that out a moment after a push: until it has, CI just reads as pending.
 * It has the description's summary wherever a review can come next, with `conflicts` also before CI ended.
 */
export const ciOn = Effect.fn("ciOn")(function* (
  config: GitHubConfig,
  repo: string,
  number: number,
  also: {
    /** A check that answers every PR, so one that has no status yet is waited for. */
    readonly always?: string | undefined;
    /** The project's last checks, if it has any. */
    readonly last?: LastRead | undefined;
    /** The logs of what failed so far, while other checks still run. */
    readonly logsSoFar?: boolean;
    /** A conflict on a head whose checks passed too, as when its base has moved since. */
    readonly conflicts?: boolean;
  } = {},
) {
  const read = yield* withRepo(config, repo, async (call): Promise<CiRead> => {
    const json = await readPullWith(call, number);
    const pull = pullOf(json);
    if (pull.state !== "open") {
      return { ci: { head: pull.head, state: "closed", failing: [] }, failed: [] };
    }
    const labels = json.labels?.map((label) => label.name) ?? [];
    const at = await ciAt(call, pull.head, labels, also.always, also.last, (job) =>
      runNeverBegan(config, repo, job),
    );
    const begun =
      at.ci.state === "passing" || (also.conflicts === true && at.ci.state === "pending");
    const told = begun ? { ...at, ci: { ...at.ci, summary: readSummary(json.body ?? "") } } : at;
    if (at.ci.state !== "pending" && !(also.conflicts === true && at.ci.state === "passing")) {
      return told;
    }
    return json.mergeable_state === "dirty"
      ? { ...at, ci: { ...at.ci, state: "conflict" } }
      : json.mergeable_state === "unknown"
        ? { ...told, ci: { ...told.ci, unsure: true } }
        : told;
  });
  const logs =
    read.ci.state === "failing" || (also.logsSoFar === true && read.ci.state === "pending");
  if (!logs || read.failed.length === 0) return read.ci;
  return { ...read.ci, logs: yield* logsOf(config, repo, read.failed) } satisfies Ci;
});

/** How the check that reports the last checks is read. */
interface LastRead {
  readonly check: string;
  /** Whether it counts, and `last` says where it stands. Until its label is due it is left out. */
  readonly due: boolean;
}

interface CiRead {
  readonly ci: Ci;
  readonly failed: ReturnType<typeof failedJobs>;
}

/**
 * The jobs of `check`'s run that fault no one, by `neverBegan`. None where the run can't be read, as
 * by an App without Actions: read: then what failed goes to the builder like any other.
 */
const runNeverBegan = async (
  config: GitHubConfig,
  repo: string,
  check: number,
): Promise<ReadonlyArray<number>> => {
  try {
    const token = await repoToken(config, repo, LOG_PERMISSIONS);
    const get = (path: string) =>
      ok(
        (method, route) => send(config, `Bearer ${token}`, method, `/repos/${repo}${route}`),
        path,
      );
    const { run_id } = (await get(`/actions/jobs/${check}`)) as { readonly run_id: number };
    const listed = (await get(`/actions/runs/${run_id}/jobs?filter=latest&per_page=100`)) as {
      readonly total_count: number;
      readonly jobs: ReadonlyArray<ActionsJob>;
    };
    return listed.total_count > listed.jobs.length ? [] : neverBegan(check, listed.jobs);
  } catch {
    return [];
  }
};

const ciAt = async (
  call: (method: string, path: string) => Promise<{ status: number; json: unknown }>,
  head: string,
  labels?: ReadonlyArray<string>,
  always?: string,
  last?: LastRead,
  idleBeside: (job: number) => Promise<ReadonlyArray<number>> = async () => [],
): Promise<CiRead> => {
  // Read before the checks: a job that waits for another has no check yet, so a suite that isn't done
  // may still add some.
  const suites = (await ok(call, `/commits/${head}/check-suites?per_page=100`)) as {
    readonly total_count: number;
    readonly check_suites: ReadonlyArray<{
      readonly status: string | null;
      readonly app?: { readonly slug?: string } | null;
    }>;
  };
  const runs = (await ok(call, `/commits/${head}/check-runs?filter=latest&per_page=100`)) as {
    readonly total_count: number;
    readonly check_runs: ReadonlyArray<CheckRun>;
  };
  const combined = (await ok(call, `/commits/${head}/status?per_page=100`)) as {
    readonly total_count: number;
    readonly statuses: ReadonlyArray<CommitStatus>;
  };
  if (
    suites.total_count > suites.check_suites.length ||
    runs.total_count > runs.check_runs.length ||
    combined.total_count > combined.statuses.length
  ) {
    return {
      ci: { head, state: "failing", failing: ["more checks than one page of 100 holds"] },
      failed: [],
    };
  }
  const going = suites.check_suites.some(
    ({ app, status }) => app?.slug === "github-actions" && status !== "completed",
  );
  const stands =
    last === undefined ? undefined : lastCheckOf(last.check, runs.check_runs, combined.statuses);
  const idle = new Set<number>();
  if (stands === "failed" && !going) {
    const reports = failedJobs(runs.check_runs, combined.statuses).filter(
      ({ name }) => name === last?.check,
    );
    const each = await Promise.all(
      reports.map(async ({ job }) => (job === null ? [] : idleBeside(job))),
    );
    // One that failed for a reason of its own is the builder's, whatever became of another.
    if (each.every((jobs) => jobs.length > 0)) each.flat().forEach((job) => idle.add(job));
  }
  const early = last?.due === false ? last.check : undefined;
  const counted = runs.check_runs.filter(
    ({ id, name }) => name !== early && (id === undefined || !idle.has(id)),
  );
  const states = combined.statuses.filter(({ context }) => context !== early);
  const ci = ciOf(head, counted, states, labels, always);
  const waits = early === undefined && idle.size > 0 && ci.state !== "failing";
  return {
    ci: {
      ...ci,
      ...(going || waits ? { state: "pending" } : {}),
      ...(waits ? { waiting: [...(ci.waiting ?? []), LAST_CANCELLED] } : {}),
      ...(stands === undefined || early !== undefined
        ? {}
        : { last: idle.size > 0 ? "cancelled" : stands }),
    },
    failed: failedJobs(counted, states),
  };
};

/** The last `LOG_READ_BYTES` of `response`, however long it is, and whether that is all of it. */
const endOfBody = async (response: Response) => {
  const chunks: Array<Uint8Array> = [];
  let read = 0;
  let held = 0;
  for await (const chunk of response.body ?? []) {
    chunks.push(chunk);
    read += chunk.length;
    held += chunk.length;
    while (held - chunks[0]!.length >= LOG_READ_BYTES) held -= chunks.shift()!.length;
  }
  const end = Buffer.concat(chunks).subarray(-LOG_READ_BYTES);
  return { text: end.toString("utf8"), whole: read <= LOG_READ_BYTES };
};

/** The end of one GitHub Actions job's log, or why it can't be read, in the loop's own words. */
const jobLog = async (
  config: GitHubConfig,
  token: string,
  repo: string,
  job: number,
  limit: number,
  signal: AbortSignal,
) => {
  const answer = await fetch(`${checkApi(config.api)}/repos/${repo}/actions/jobs/${job}/logs`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
    },
    redirect: "manual",
    signal,
  });
  await answer.body?.cancel();
  const location = answer.headers.get("location");
  if (answer.status !== 302 || location === null) {
    return { why: `GitHub answered HTTP ${answer.status} for it` };
  }
  // The log is on another host, under an address good for a minute: the token never goes there.
  checkApi(location);
  const log = await fetch(location, { redirect: "error", signal });
  if (log.status !== 200) {
    await log.body?.cancel();
    return { why: `its storage answered HTTP ${log.status}` };
  }
  const { text, whole } = await endOfBody(log);
  const read = logEnd(text, whole, limit);
  return read.end !== ""
    ? read
    : { why: whole ? "it is empty" : "its last line is too long to show" };
};

/** The end of each failed check's log. One that can't be read says why, and never fails the step. */
const logsOf = Effect.fn("logsOf")(function* (
  config: GitHubConfig,
  repo: string,
  failed: CiRead["failed"],
) {
  const jobs = failed.filter(({ job }) => job !== null).length;
  const signal = AbortSignal.timeout(LOGS_MS);
  const token =
    jobs === 0
      ? undefined
      : yield* Effect.option(attempt(() => repoToken(config, repo, LOG_PERMISSIONS)));
  return yield* Effect.forEach(
    failed,
    ({ name, job }): Effect.Effect<JobLog> => {
      if (job === null) return Effect.succeed({ name, why: "it isn't a GitHub Actions job" });
      if (token === undefined || Option.isNone(token)) {
        return Effect.succeed({
          name,
          why: "GitHub gave the loop's App no token to read it: it may lack “Actions: read-only”",
        });
      }
      return attempt(() => jobLog(config, token.value, repo, job, logShare(jobs), signal)).pipe(
        Effect.orElseSucceed(() => ({ why: "it didn't come through" })),
        Effect.map((read) => ({ name, ...read })),
      );
    },
    { concurrency: 5 },
  );
});

interface ActionsRun {
  readonly id: number;
  readonly run_attempt?: number;
  readonly event: string;
  readonly status: string;
  readonly head_branch: string | null;
  readonly head_sha: string;
  readonly html_url: string;
  readonly created_at: string;
  readonly run_started_at?: string;
  readonly updated_at: string;
  readonly display_title: string;
  readonly repository: { readonly full_name: string };
}

/** One run of a workflow on a branch, as GitHub lists it. */
export interface ListedRun {
  readonly id: number;
  readonly attempt: number;
  readonly done: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/**
 * Whether GitHub still starts a workflow: `absent` without its file, `off` once someone switched it off,
 * and `lapsed` where GitHub did, as in a repository without activity.
 */
export type WorkflowState = "on" | "off" | "lapsed" | "absent";

/**
 * The newest runs of the workflow file `file` on `branch` that one of `events` started. GitHub runs one
 * again for 30 days, and a hundred hold those days' nights.
 */
export const runsOf = (
  config: GitHubConfig,
  repo: string,
  branch: string,
  file: string,
  events: ReadonlyArray<string>,
) =>
  withRepo(
    config,
    repo,
    async (
      call,
    ): Promise<{
      readonly state: WorkflowState;
      readonly runs: ReadonlyArray<ListedRun>;
    }> => {
      const at = `/actions/workflows/${file}`;
      const found = await call("GET", at);
      if (found.status === 404) return { state: "absent", runs: [] };
      if (found.status !== 200) throw failed("GET", at, found);
      const listed = (await ok(
        call,
        `${at}/runs?branch=${encodeURIComponent(branch)}&per_page=100`,
      )) as { readonly workflow_runs: ReadonlyArray<ActionsRun> };
      const { state } = found.json as { readonly state?: string };
      return {
        state: state === "active" ? "on" : state === "disabled_manually" ? "off" : "lapsed",
        runs: listed.workflow_runs
          .filter((run) => run.head_branch === branch && events.includes(run.event))
          .map((run) => ({
            id: run.id,
            attempt: run.run_attempt ?? 1,
            done: run.status === "completed",
            createdAt: Date.parse(run.created_at),
            updatedAt: Date.parse(run.updated_at),
          })),
      };
    },
    LOG_PERMISSIONS,
  );

/**
 * One try of a workflow's run, with each of its jobs and the end of that job's log. It fails where
 * the log of a job that ended can't be read, unless `bare`: then it gives the job without one.
 */
export const runWithJobs = (
  config: GitHubConfig,
  repo: string,
  id: number,
  attempt: number,
  bare = false,
) =>
  withRepo(
    config,
    repo,
    async (call, token) => {
      const at = `/actions/runs/${id}/attempts/${attempt}`;
      const run = (await ok(call, at)) as ActionsRun;
      const { jobs } = (await ok(call, `${at}/jobs?per_page=100`)) as {
        readonly jobs: ReadonlyArray<{
          readonly id: number;
          readonly name: string;
          readonly conclusion: string | null;
          readonly steps?: ReadonlyArray<{
            readonly name: string;
            readonly conclusion: string | null;
          }>;
        }>;
      };
      const signal = AbortSignal.timeout(LOGS_MS);
      const read = [];
      for (const { id: job, name, conclusion, steps = [] } of jobs) {
        // One that was stopped or never ran says nothing in its log that GitHub doesn't.
        const says = conclusion === "success" || conclusion === "failure";
        const log =
          bare || !says
            ? { why: "not read" }
            : await jobLog(config, token, repo, job, logShare(jobs.length), signal);
        if (!bare && says && "why" in log) {
          throw new Error(`The log of the job ${name} can't be read: ${log.why}`);
        }
        read.push({ name, conclusion, steps, ...("why" in log ? {} : { log: log.end }) });
      }
      return {
        branch: run.head_branch,
        event: run.event,
        head: run.head_sha,
        url: run.html_url,
        title: run.display_title,
        createdAt: run.created_at,
        // A run started again keeps when it was made.
        startedAt: run.run_started_at ?? run.created_at,
        repository: run.repository.full_name,
        jobs: read,
      };
    },
    LOG_PERMISSIONS,
  );

/**
 * The paths the PR changes, as GitHub has them at `head`; `moved` when the PR's head is no longer
 * `head`, so nothing read here is another commit's; `cut` when GitHub's list of 3,000 is full.
 */
export const changedFiles = (config: GitHubConfig, repo: string, number: number, head: string) =>
  withRepo(config, repo, async (call) => {
    const changed: Array<string> = [];
    let cut = false;
    // GitHub lists at most 3,000 files of a PR, 100 a page.
    for (let page = 1; page <= 30; page++) {
      const listed = (await ok(
        call,
        `/pulls/${number}/files?per_page=100&page=${page}`,
      )) as ReadonlyArray<{ readonly filename: string; readonly status: string }>;
      changed.push(
        ...listed.filter((file) => file.status !== "removed").map((file) => file.filename),
      );
      if (listed.length < 100) break;
      cut = page === 30;
    }
    const pull = pullOf(await readPullWith(call, number));
    return pull.head === head ? { moved: false, changed, cut } : { moved: true, changed: [], cut };
  });

/** `bytes` as UTF-8 text, a BOM kept, or undefined when they aren't: a file may hold U+FFFD itself. */
const utf8 = (bytes: Uint8Array) => {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
};

/** GitHub's refusal of a file over 1 MB, which its contents API gives only raw. */
const tooLarge = (body: unknown) => {
  const errors = (body as { readonly errors?: unknown } | null)?.errors;
  return (
    Array.isArray(errors) &&
    errors.some((error) => (error as { readonly code?: unknown } | null)?.code === "too_large")
  );
};

/**
 * Each file at exactly commit `head`, as text, or why it can't be read: one GitHub has no file
 * at, one larger than its contents API gives, one that isn't UTF-8.
 */
export const filesAt = (
  config: GitHubConfig,
  repo: string,
  head: string,
  paths: ReadonlyArray<string>,
) =>
  withRepo(config, repo, async (call) => {
    const read: Array<{ readonly path: string; readonly content: string }> = [];
    const problems: Array<string> = [];
    for (const path of paths) {
      const route = `/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${head}`;
      const answer = await call("GET", route);
      if (answer.status === 404) {
        problems.push(`${path}: no such file at ${head.slice(0, 7)}`);
        continue;
      }
      if (answer.status === 403 && tooLarge(answer.json)) {
        problems.push(`${path}: larger than the 1 MB GitHub's contents API gives`);
        continue;
      }
      if (answer.status !== 200) throw failed("GET", route, answer);
      const file = answer.json as {
        readonly type?: string;
        readonly encoding?: string;
        readonly content?: string;
      } | null;
      if (file?.type !== "file" || file.encoding !== "base64" || typeof file.content !== "string") {
        problems.push(`${path}: not a file GitHub gives whole`);
        continue;
      }
      const bytes = Buffer.from(file.content, "base64");
      const content = utf8(bytes);
      if (content === undefined || bytes.includes(0)) {
        problems.push(`${path}: not text`);
        continue;
      }
      read.push({ path, content });
    }
    return { read, problems };
  });

/** The commit `branch` is at. */
export const branchHead = (config: GitHubConfig, repo: string, branch: string) =>
  withRepo(config, repo, async (call) => {
    const route = `/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`;
    const ref = (await ok(call, route)) as { readonly object?: { readonly sha?: string } } | null;
    const sha = ref?.object?.sha ?? "";
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`GitHub names no commit for ${branch}`);
    return sha;
  });

/**
 * Every file of `repo` at `at`, a commit or a branch, by its path, as git names its content; `cut`
 * when GitHub left some out, as of a repository too large to list. Links and submodules are no files.
 */
export const treeAt = (config: GitHubConfig, repo: string, at: string) =>
  withRepo(config, repo, async (call) => {
    const listed = (await ok(call, `/git/trees/${encodeURIComponent(at)}?recursive=1`)) as {
      readonly truncated?: boolean;
      readonly tree?: ReadonlyArray<{
        readonly path?: string;
        readonly mode?: string;
        readonly sha?: string;
      }>;
    } | null;
    if (!Array.isArray(listed?.tree)) throw new Error("GitHub gave no list of the files");
    const files: Record<string, string> = {};
    for (const { path, mode, sha } of listed.tree) {
      if (path !== undefined && sha !== undefined && /^100/.test(mode ?? "")) files[path] = sha;
    }
    return { files, cut: listed.truncated !== false };
  });

/**
 * Posts `body` on the PR once: a comment carrying `marker` already there is the same step's,
 * run again, and nothing more is posted.
 */
export const comment = (
  config: GitHubConfig,
  repo: string,
  number: number,
  body: string,
  marker: string,
) =>
  withRepo(config, repo, async (call) => {
    for (let page = 1; page <= 10; page++) {
      const listed = (await ok(
        call,
        `/issues/${number}/comments?per_page=100&page=${page}`,
      )) as ReadonlyArray<{
        readonly body?: string | null;
      }>;
      if (listed.some((entry) => (entry.body ?? "").includes(marker))) return;
      if (listed.length < 100) break;
    }
    const path = `/issues/${number}/comments`;
    const answer = await call("POST", path, { body: `${body}\n\n${marker}` });
    if (answer.status !== 201) throw failed("POST", path, answer);
  });

/** The PR's head, its state and its labels now. */
export const labelsOn = (config: GitHubConfig, repo: string, number: number) =>
  withRepo(config, repo, async (call) => {
    const json = await readPullWith(call, number);
    return { ...pullOf(json), labels: json.labels?.map(({ name }) => name) ?? [] };
  });

/** Puts `label` on the PR; GitHub takes one that is on already without a word, or an event. */
export const putLabelOn = (config: GitHubConfig, repo: string, number: number, label: string) =>
  withRepo(config, repo, async (call) => {
    const path = `/issues/${number}/labels`;
    const answer = await call("POST", path, { labels: [label] });
    if (answer.status !== 200) throw failed("POST", path, answer);
  });

/** Takes `label` off the PR; one that isn't on is no error. */
export const takeLabelOff = (config: GitHubConfig, repo: string, number: number, label: string) =>
  withRepo(config, repo, async (call) => {
    const path = `/issues/${number}/labels/${encodeURIComponent(label)}`;
    const answer = await call("DELETE", path);
    if (answer.status !== 200 && answer.status !== 404) throw failed("DELETE", path, answer);
  });

/** How many pull requests, the last updated first, the checks seen on a repository are read from. */
const SEEN_PULLS = 10;

/**
 * What the last checks of a project can be picked from: the repository's labels, less those that ask
 * a machine for a check, and the names of the checks on its newest pull requests.
 */
export const labelsAndChecks = (config: GitHubConfig, repo: string) =>
  withRepo(config, repo, async (call) => {
    const names = (all: ReadonlyArray<string>) =>
      [...new Set(all)].toSorted((a, b) => a.localeCompare(b));
    const labelled = async () => {
      const labels: Array<string> = [];
      for (let page = 1; page <= 10; page++) {
        const listed = (await ok(call, `/labels?per_page=100&page=${page}`)) as ReadonlyArray<{
          readonly name: string;
        }>;
        labels.push(...listed.map(({ name }) => name));
        if (listed.length < 100) break;
      }
      return names(labels.filter((name) => !name.startsWith(ASKS_CHECK)));
    };
    const checked = async () => {
      const pulls = (await ok(
        call,
        `/pulls?state=all&sort=updated&direction=desc&per_page=${SEEN_PULLS}`,
      )) as ReadonlyArray<PullJson>;
      const seen = await Promise.all(
        [...new Set(pulls.map(({ head }) => head.sha))].map(async (head) => {
          const [runs, combined] = (await Promise.all([
            ok(call, `/commits/${head}/check-runs?filter=latest&per_page=100`),
            ok(call, `/commits/${head}/status?per_page=100`),
          ])) as [
            { readonly check_runs: ReadonlyArray<CheckRun> },
            { readonly statuses: ReadonlyArray<CommitStatus> },
          ];
          return [
            ...runs.check_runs.map(({ name }) => name),
            ...combined.statuses.map(({ context }) => context),
          ];
        }),
      );
      return names(seen.flat().filter((name) => name !== GATE_CONTEXT));
    };
    const [labels, checks] = await Promise.all([labelled(), checked()]);
    return { labels, checks };
  });

/**
 * `description` with `lines` under the run's own Known limits heading, between the marks `start`
 * and `end`: in place of what they held, else at its end. The author's own section stays theirs.
 */
export const withKnownLimits = (
  description: string,
  lines: string,
  start: string,
  end: string,
): string => {
  const block = `${start}\n## Known limits from review\n\n${lines}\n${end}`;
  const from = description.indexOf(start);
  const to = from === -1 ? -1 : description.indexOf(end, from);
  if (to !== -1) return description.slice(0, from) + block + description.slice(to + end.length);
  // A start whose end someone removed is dropped, so no later update spans from it.
  if (from !== -1) {
    return withKnownLimits(
      description.slice(0, from) + description.slice(from + start.length).replace(/^\r?\n/, ""),
      lines,
      start,
      end,
    );
  }
  // A fence or comment the description leaves open would swallow the section: it's closed first.
  // A fence closes on a line of its own character, at least as long; backticks with a backtick
  // after them are inline code. GitHub's editor saves a description with CRLF line ends.
  let fence: string | undefined;
  for (const line of description.split("\n")) {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*?)\r?$/.exec(line);
    if (mark === null) continue;
    const [run, rest] = [mark[1]!, mark[2]!];
    if (fence === undefined) fence = run[0] === "~" || !rest.includes("`") ? run : undefined;
    else if (run[0] === fence[0] && run.length >= fence.length && rest.trim() === "") {
      fence = undefined;
    }
  }
  const comment = description.lastIndexOf("<!--") > description.lastIndexOf("-->");
  const before =
    description.trimEnd() + (fence !== undefined ? `\n${fence}` : comment ? "\n-->" : "");
  return `${before === "" ? "" : `${before}\n\n`}${block}\n`;
};

/** Puts `lines` in the PR's own Known limits section, between `marks`: the same lines change nothing. */
export const setKnownLimits = (
  config: GitHubConfig,
  repo: string,
  number: number,
  lines: string,
  marks: { readonly start: string; readonly end: string },
) =>
  withRepo(config, repo, async (call) => {
    const before = (await readPullWith(call, number)).body ?? "";
    const after = withKnownLimits(before, lines, marks.start, marks.end);
    if (after === before) return;
    const path = `/pulls/${number}`;
    const answer = await call("PATCH", path, { body: after });
    if (answer.status !== 200) throw failed("PATCH", path, answer);
  });

/** Why the PR, as GitHub has it now, may not be merged at the gated head; undefined if it may. */
const unready = (
  json: PullJson,
  gated: { readonly head: string; readonly base: string },
  pr: string,
): Landed | undefined => {
  const pull = pullOf(json);
  if (pull.state === "merged") {
    // The run's own merge, done before a crash, checked the base: a merge does not change it.
    return pull.head === gated.head && pull.base === gated.base
      ? { outcome: "merged", sha: json.merge_commit_sha ?? null }
      : {
          outcome: "refused",
          why: `${pr} was merged into ${pull.base} at ${pull.head}, not into ${gated.base} at ${gated.head}`,
        };
  }
  if (pull.state === "closed") return { outcome: "closed" };
  if (pull.head !== gated.head) return { outcome: "moved", head: pull.head };
  if (pull.base !== gated.base) {
    return { outcome: "refused", why: `${pr} now merges into ${pull.base}, not ${gated.base}` };
  }
  return undefined;
};

const attempt = <A>(use: () => Promise<A>) =>
  Effect.tryPromise({
    try: use,
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });

const MARK_READY = `mutation ($id: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } }
}`;

/**
 * Takes the PR out of draft with GraphQL's `markPullRequestReadyForReview`, as REST has no call
 * for it. Undefined once GitHub took it out; GitHub's reason when it refused.
 */
const markReady = async (config: GitHubConfig, token: string, json: PullJson) => {
  if (json.node_id === undefined) return "GitHub's answer for the PR had no id to name it by";
  const answer = await fetchJson(graphqlApi(config.api), `Bearer ${token}`, "POST", "/graphql", {
    query: MARK_READY,
    variables: { id: json.node_id },
  });
  const reply = answer.json as {
    readonly data?: {
      readonly markPullRequestReadyForReview?: {
        readonly pullRequest?: { readonly isDraft?: boolean } | null;
      } | null;
    } | null;
    readonly errors?: ReadonlyArray<{ readonly message?: unknown }>;
    readonly message?: unknown;
  } | null;
  const errors = (reply?.errors ?? []).flatMap((error) =>
    typeof error.message === "string" ? [error.message] : [],
  );
  if (answer.status === 200 && (reply?.errors ?? []).length === 0) {
    if (reply?.data?.markPullRequestReadyForReview?.pullRequest?.isDraft === false) return;
    return "GitHub answered without taking it out of draft";
  }
  if (answer.status === 200 || (answer.status >= 400 && answer.status < 500)) {
    const message =
      errors.length > 0
        ? errors.join("; ")
        : typeof reply?.message === "string"
          ? reply.message
          : `HTTP ${answer.status}`;
    return message.slice(0, 200).replace(/[.\s]+$/, "");
  }
  throw failed("POST", "/graphql", answer);
};

/** GitHub's word, on a refused merge, that the head's required checks haven't all passed yet. */
const WAITING_ON_CHECKS = /required status checks?\b/i;

/**
 * Merges the PR at exactly the gated head, only while it's open there on that base, `gate` allows
 * it, the head's newest `loop/gate` is this run's for this PR, nothing holds it, its `lastCheck`
 * stands as passed and its ticket isn't `outdated`. A draft leaves draft only after those checks; then
 * the last three and the PR are read again. A merge this step already did is reported again, with no gate asked.
 */
export const land = Effect.fn("land")(function* <R = never>(
  config: GitHubConfig,
  gated: {
    readonly repo: string;
    readonly number: number;
    readonly head: string;
    readonly base: string;
    readonly run: string;
    readonly method: "merge" | "squash" | "rebase";
    /** The check that reports the project's last checks, whether or not GitHub requires it. */
    readonly lastCheck?: string | undefined;
  },
  gate: Effect.Effect<Gate, Error>,
  holds: (pr: string) => Effect.Effect<number, Error>,
  outdated: Effect.Effect<boolean, Error, R> = Effect.succeed(false),
) {
  const pr = prName(gated.repo, gated.number);
  const token = yield* attempt(() => repoToken(config, gated.repo));
  const call = (method: string, path: string, body?: object) =>
    send(config, `Bearer ${token}`, method, `/repos/${gated.repo}${path}`, body);
  const read = () => attempt(() => readPullWith(call, gated.number));
  const notHeld = Effect.fn("notHeld")(function* () {
    if (yield* outdated) return { outcome: "ticket" } as const;
    const held = yield* holds(pr);
    if (held > 0) {
      return { outcome: "refused", why: `${pr} has ${held} of the owner's holds on it` } as const;
    }
    const check = gated.lastCheck;
    if (check === undefined) return undefined;
    const { ci } = yield* attempt(() =>
      ciAt(call, gated.head, undefined, undefined, { check, due: true }),
    );
    return ci.last === "passed" ? undefined : ({ outcome: "last" } as const);
  });
  const first = unready(yield* read(), gated, pr);
  if (first !== undefined) return first;
  const said = yield* gate;
  if (!said.allow || said.seq === null) {
    return {
      outcome: "refused",
      why: gateRefusal(said),
      gate: true,
      ...(said.unlisted === true ? { unlisted: true } : {}),
    } satisfies Landed;
  }
  const { seq } = said;
  const statuses = (yield* attempt(() =>
    ok(call, `/commits/${gated.head}/statuses?per_page=100`),
  )) as ReadonlyArray<{
    readonly context: string;
    readonly state: string;
    readonly description: string | null;
    readonly creator: { readonly login: string } | null;
  }>;
  const problem = gateStatusProblem(
    statuses.map((status): GateStatus => ({
      context: status.context,
      state: status.state,
      description: status.description,
      creator: status.creator?.login ?? null,
    })),
    { seq, pr, base: gated.base, run: gated.run, app: config.gate_app },
  );
  if (problem !== undefined) return { outcome: "refused", why: problem } satisfies Landed;
  const held = yield* notHeld();
  if (held !== undefined) return held;
  // GitHub's merge names the head but not the base: read the base once more, as late as it can be.
  let last = yield* read();
  const moved = unready(last, gated, pr);
  if (moved !== undefined) return moved;
  const draft = last.draft === true;
  if (draft) {
    // A draft can't be merged. Only now, every check passed, does it leave draft; run again after
    // a crash, the step finds it ready already and goes on.
    const refusal = yield* attempt(() => markReady(config, token, last));
    if (refusal !== undefined) {
      const now = yield* read();
      const changed = unready(now, gated, pr);
      if (changed !== undefined) return changed;
      if (now.draft === true) {
        return {
          outcome: "refused",
          why: `GitHub wouldn't take ${pr} out of draft, so it can't be merged: ${refusal}. Mark it ready for review on GitHub, or give the loop's GitHub App write access to pull requests, then gate again.`,
        } satisfies Landed;
      }
    }
    const stillHeld = yield* notHeld();
    if (stillHeld !== undefined) return stillHeld;
    last = yield* read();
    const changed = unready(last, gated, pr);
    if (changed !== undefined) return changed;
  }
  const path = `/pulls/${gated.number}/merge`;
  const answer = yield* attempt(() =>
    call("PUT", path, { sha: gated.head, merge_method: gated.method }),
  );
  if (answer.status === 200) {
    const sha = (answer.json as { sha?: unknown } | null)?.sha;
    return { outcome: "merged", sha: typeof sha === "string" ? sha : null } satisfies Landed;
  }
  // GitHub's answer when the head is no longer `sha`.
  if (answer.status === 409) {
    const now = pullOf(yield* read());
    return (
      now.head === gated.head
        ? { outcome: "refused", why: failed("PUT", path, answer).message }
        : { outcome: "moved", head: now.head }
    ) satisfies Landed;
  }
  if (answer.status === 405 || answer.status === 422) {
    // Conflicts with the base are the builder's to fix. Required checks GitHub names, or checks
    // still running on a head this step just took out of draft, are waited for; any other reason
    // is the owner's.
    const now = yield* read();
    if (now.mergeable_state === "dirty") return { outcome: "conflict" } satisfies Landed;
    const why = failed("PUT", path, answer).message;
    if (WAITING_ON_CHECKS.test(why)) return { outcome: "checks", why } satisfies Landed;
    if (draft && (yield* attempt(() => ciAt(call, gated.head))).ci.state === "pending") {
      return { outcome: "checks", why } satisfies Landed;
    }
    return { outcome: "refused", why } satisfies Landed;
  }
  return yield* Effect.fail(failed("PUT", path, answer));
});
