/**
 * Reads a whole Linear project so its tickets can be brought over. It only reads: its operations,
 * in `LinearImport.graphql`, hold no mutation. The owner's other tools share the key's hourly
 * allowance, so it rests once half of that is gone, and the key goes to Linear's own hosts alone.
 */
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as GraphQLClient from "effect/graphql/GraphQLClient";
import type * as GraphQLClientError from "effect/graphql/GraphQLClientError";
import * as GraphQLProtocol from "effect/graphql/GraphQLProtocol";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import type * as Headers from "effect/http/Headers";
import type { IssueTrackerError } from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import * as LinearApi from "./LinearApi.ts";
import {
  LinearImportGraphQLGroup,
  type ImportBot,
  type ImportComment,
  type ImportHistory,
  type T3ImportBeside,
  type T3ImportIssues,
} from "./LinearImport.graphql.ts";

/** Ten tickets with what hangs off them stay well under the 10,000 points a query may cost. */
const PAGE = 10;
const PROJECTS_PAGE = 100;
/** Linear is asked again this long after a refusal that names no time. */
const REFUSED_WAIT = Duration.minutes(5);
const MAX_REDIRECTS = 3;
const FILES_ORIGIN = "https://uploads.linear.app";
/** New keys start at a thousand with at least this many numbers between it and Linear's last. */
const SPARE_NUMBERS = 500;
const CLOSED_STATE_TYPES = ["completed", "canceled", "duplicate"];

export interface LinearWriter {
  readonly kind: "linear" | "linear-app";
  readonly name: string;
  readonly ref: string | null;
}

export type LinearRelationKind =
  | "partOf"
  | "has"
  | "blocks"
  | "blockedBy"
  | "duplicateOf"
  | "duplicatedBy"
  | "related";

export interface LinearTicket {
  readonly id: string;
  readonly key: string;
  /** Keys it had in other teams before it moved. */
  readonly formerKeys: ReadonlyArray<string>;
  readonly title: string;
  readonly body: string;
  readonly state: {
    readonly name: string;
    readonly category: "open" | "closed";
    readonly closeReason: string | null;
  };
  readonly labels: ReadonlyArray<{ readonly name: string; readonly color: string }>;
  readonly by: LinearWriter;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedAt: string | null;
  readonly comments: ReadonlyArray<{
    readonly body: string;
    readonly by: LinearWriter;
    readonly createdAt: string;
  }>;
  readonly history: ReadonlyArray<{
    readonly kind: "state-changed" | "renamed" | "labeled" | "unlabeled";
    readonly detail: string;
    readonly by: LinearWriter;
    readonly createdAt: string;
  }>;
  readonly links: ReadonlyArray<{ readonly url: string; readonly title: string }>;
  readonly relations: ReadonlyArray<{ readonly kind: LinearRelationKind; readonly key: string }>;
  /** What it has that V3 Studio keeps no place for. */
  readonly lost: {
    readonly assignee: boolean;
    readonly dueDate: boolean;
    readonly priority: boolean;
    readonly estimate: boolean;
    readonly cycle: boolean;
    readonly reactions: number;
  };
  readonly trashed: boolean;
  /** Linear had more labels, links or related tickets than one read of it gives. */
  readonly cutShort: boolean;
}

export interface LinearProject {
  readonly id: string;
  readonly name: string;
  readonly archived: boolean;
  readonly prefixes: ReadonlyArray<string>;
}

/** Why a file of a ticket could not be read; the caller words it. */
export class LinearFileError extends Schema.TaggedError<LinearFileError>()("LinearFileError", {
  reason: Schema.Literals(["not-found", "refused", "unreachable"]),
  cause: Schema.optional(Schema.Defect()),
}) {}

type IssueNode = T3ImportIssues.Result["issues"]["nodes"][number];
type Beside = Pick<
  NonNullable<T3ImportBeside.Result["issue"]>,
  "labels" | "attachments" | "relations" | "inverseRelations" | "children"
>;
type Person = { readonly id: string; readonly name: string; readonly displayName: string };

function writerOf(user: Person | null, external: Person | null, bot: ImportBot | null) {
  const person = user ?? external;
  if (person !== null) {
    return {
      kind: "linear",
      name: person.name.trim() || person.displayName.trim() || "Linear",
      ref: person.id,
    } satisfies LinearWriter;
  }
  const name = bot?.userDisplayName?.trim() || bot?.name?.trim() || "Linear";
  return { kind: "linear-app", name, ref: null } satisfies LinearWriter;
}

const byTime = <A extends { readonly createdAt: string; readonly id: string }>(
  rows: ReadonlyArray<A>,
) =>
  [...new Map(rows.map((row) => [row.id, row])).values()].toSorted(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id),
  );

function historyOf(entries: ReadonlyArray<ImportHistory>): LinearTicket["history"] {
  return byTime(entries).flatMap((entry) => {
    const by = writerOf(entry.actor, null, entry.botActor);
    const change = (kind: LinearTicket["history"][number]["kind"], detail: string) => ({
      kind,
      detail,
      by,
      createdAt: entry.createdAt,
    });
    return [
      ...(entry.toState !== null &&
      entry.fromState !== null &&
      entry.fromState.name !== entry.toState.name
        ? [change("state-changed", entry.toState.name)]
        : []),
      ...(entry.toTitle !== null && entry.fromTitle !== null && entry.toTitle !== entry.fromTitle
        ? [change("renamed", entry.toTitle)]
        : []),
      ...(entry.addedLabels ?? []).map((label) => change("labeled", label.name)),
      ...(entry.removedLabels ?? []).map((label) => change("unlabeled", label.name)),
    ];
  });
}

function relationsOf(issue: IssueNode, beside: Beside): LinearTicket["relations"] {
  const relations: Array<LinearTicket["relations"][number]> = [];
  if (issue.parent !== null) relations.push({ kind: "partOf", key: issue.parent.identifier });
  for (const child of beside.children.nodes) relations.push({ kind: "has", key: child.identifier });
  for (const { type, relatedIssue } of beside.relations.nodes) {
    const kind = { blocks: "blocks", duplicate: "duplicateOf", related: "related" }[type];
    if (kind !== undefined)
      relations.push({ kind: kind as LinearRelationKind, key: relatedIssue.identifier });
  }
  for (const { type, issue: other } of beside.inverseRelations.nodes) {
    const kind = { blocks: "blockedBy", duplicate: "duplicatedBy", related: "related" }[type];
    if (kind !== undefined)
      relations.push({ kind: kind as LinearRelationKind, key: other.identifier });
  }
  const order: ReadonlyArray<LinearRelationKind> = [
    "blockedBy",
    "blocks",
    "partOf",
    "has",
    "duplicateOf",
    "duplicatedBy",
    "related",
  ];
  // Linear gives no order of its own, and the same ticket read twice must read the same.
  return [...new Map(relations.map((one) => [`${one.kind} ${one.key}`, one])).values()].toSorted(
    (a, b) =>
      order.indexOf(a.kind) - order.indexOf(b.kind) ||
      a.key.localeCompare(b.key, "en", { numeric: true }),
  );
}

function toTicket(
  issue: IssueNode,
  beside: Beside,
  comments: ReadonlyArray<ImportComment>,
  history: ReadonlyArray<ImportHistory>,
): LinearTicket {
  const closed = CLOSED_STATE_TYPES.includes(issue.state.type);
  // One that was done before it was canceled, or the reverse, may have both dates.
  const closedAt =
    issue.state.type === "completed"
      ? (issue.completedAt ?? issue.canceledAt)
      : (issue.canceledAt ?? issue.completedAt);
  return {
    id: issue.id,
    key: issue.identifier,
    formerKeys: issue.previousIdentifiers.filter((key) => key !== issue.identifier),
    title: issue.title,
    body: issue.description ?? "",
    state: {
      name: issue.state.name,
      category: closed ? "closed" : "open",
      closeReason: closed ? issue.state.type : null,
    },
    labels: [...new Map(beside.labels.nodes.map((label) => [label.name, label])).values()]
      .map(({ name, color }) => ({ name, color }))
      .toSorted((a, b) => a.name.localeCompare(b.name)),
    by: writerOf(issue.creator, issue.externalUserCreator, issue.botActor),
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    closedAt: closed ? (closedAt ?? issue.updatedAt) : null,
    comments: byTime(comments).map((comment) => ({
      body: comment.body,
      by: writerOf(comment.user, comment.externalUser, comment.botActor),
      createdAt: comment.createdAt,
    })),
    history: historyOf(history),
    links: [...new Map(beside.attachments.nodes.map((link) => [link.url, link])).values()]
      .map(({ url, title }) => ({ url, title }))
      .toSorted((a, b) => a.url.localeCompare(b.url)),
    relations: relationsOf(issue, beside),
    lost: {
      assignee: issue.assignee !== null,
      dueDate: issue.dueDate !== null,
      priority: issue.priority > 0,
      estimate: issue.estimate !== null,
      cycle: issue.cycle !== null,
      reactions: comments.reduce(
        (sum, comment) => sum + comment.reactions.length,
        issue.reactions.length,
      ),
    },
    trashed: issue.trashed === true,
    cutShort: isCutShort(beside),
  };
}

const isCutShort = (beside: Beside) =>
  [
    beside.labels,
    beside.attachments,
    beside.relations,
    beside.inverseRelations,
    beside.children,
  ].some((connection) => connection.pageInfo.hasNextPage);

const headerNumber = (headers: Headers.Headers, name: string) => {
  const value = headers[name]?.trim() ?? "";
  return /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : undefined;
};

/** When half of an hourly allowance is gone, the time it is whole again; otherwise undefined. */
function restUntil(headers: Headers.Headers, now: number): number | undefined {
  const resets = ["requests", "complexity"].flatMap((kind) => {
    const limit = headerNumber(headers, `x-ratelimit-${kind}-limit`);
    const remaining = headerNumber(headers, `x-ratelimit-${kind}-remaining`);
    const reset = headerNumber(headers, `x-ratelimit-${kind}-reset`);
    return limit !== undefined &&
      remaining !== undefined &&
      reset !== undefined &&
      reset > now &&
      remaining < limit / 2
      ? [reset]
      : [];
  });
  return resets.length === 0 ? undefined : Math.max(...resets);
}

export const make = Effect.fn("LinearImport.make")(function* (options: {
  /** Told when reading rests, with the time it goes on, and null once it does. */
  readonly onRest: (until: number | null) => Effect.Effect<void>;
}) {
  const config = yield* LinearApi.LinearApiConfig.pipe(Effect.orDie);
  const http = yield* HttpClient.HttpClient;
  const host = yield* IssueTrackerHost.IssueTrackerHost;
  // A server pointed at another API sends the key there already, so its files may be there too.
  const fileOrigins = new Set([
    FILES_ORIGIN,
    ...(config.apiUrl === LinearApi.DEFAULT_API_URL ? [] : [new URL(config.apiUrl).origin]),
  ]);
  let resting: number | undefined;

  const watched = http.pipe(
    HttpClient.tap((response) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        resting = restUntil(response.headers, now);
      }),
    ),
  );
  const client = yield* GraphQLClient.make(
    LinearImportGraphQLGroup.middleware(LinearApi.LinearAuth),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        LinearApi.layerLinearAuth,
        GraphQLProtocol.layerHttp({ url: config.apiUrl }).pipe(
          Layer.provide(Layer.succeed(HttpClient.HttpClient, watched)),
        ),
      ),
    ),
  );

  const token = (operation: string) =>
    host.credentials.get(LinearApi.KIND).pipe(
      Effect.flatMap(
        Effect.fromOption(() =>
          LinearApi.fail(operation, "unauthenticated", "Linear is not connected on this server."),
        ),
      ),
      Effect.map((credential) => credential.token),
    );
  let began: string | undefined;

  const rest = Effect.fn("LinearImport.rest")(function* (until: number) {
    yield* options.onRest(until);
    yield* Effect.sleep(Duration.millis(Math.max(until - (yield* Clock.currentTimeMillis), 0)));
    yield* options.onRest(null);
  });

  const ask = Effect.fn("LinearImport.ask")(function* <A>(
    operation: string,
    run: (
      linear: typeof client,
    ) => Effect.Effect<A, GraphQLClientError.GraphQLClientError, LinearApi.LinearToken>,
  ): Effect.fn.Return<A, IssueTrackerError> {
    const key = yield* token(operation);
    // Another workspace's key finds nothing, which would read as the end of what this one has.
    if (key !== (began ??= key)) {
      return yield* LinearApi.fail(
        operation,
        "unauthenticated",
        "The Linear key was replaced meanwhile. Go on to read with the new one.",
      );
    }
    return yield* run(client).pipe(
      Effect.provideService(LinearApi.LinearToken, key),
      // `fetch` would follow a redirect with the key still on it.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.catch((error) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.fail(LinearApi.toTrackerError(operation, error, now)),
        ),
      ),
    );
  });

  /** Asks once the allowance permits, and again after a refusal or a lost connection. */
  const read = Effect.fn("LinearImport.read")(function* <A>(
    operation: string,
    run: Parameters<typeof ask<A>>[1],
  ): Effect.fn.Return<A, IssueTrackerError> {
    for (;;) {
      if (resting !== undefined) {
        yield* rest(resting);
        resting = undefined;
      }
      const answer = yield* ask(operation, run).pipe(
        Effect.retry({
          while: (error) => error.reason === "failed" && error.cause !== undefined,
          times: 3,
          schedule: Schedule.exponential("1 second"),
        }),
        Effect.map((value) => ({ value })),
        Effect.catchIf(
          (error) => error.reason === "rate-limited",
          (error) =>
            Effect.map(Clock.currentTimeMillis, (now) => {
              resting = error.retryAt ?? now + Duration.toMillis(REFUSED_WAIT);
              return undefined;
            }),
        ),
      );
      if (answer !== undefined) return answer.value;
    }
  });

  const gone = (operation: string) =>
    LinearApi.fail(operation, "failed", "A ticket was deleted in Linear while it was read.");

  const restOf = Effect.fnUntraced(function* <A>(
    first: {
      readonly nodes: ReadonlyArray<A>;
      readonly pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null };
    },
    next: (after: string) => Effect.Effect<typeof first, IssueTrackerError>,
  ) {
    const nodes = [...first.nodes];
    let info = first.pageInfo;
    while (info.hasNextPage && info.endCursor !== null) {
      const page = yield* next(info.endCursor);
      nodes.push(...page.nodes);
      info = page.pageInfo;
    }
    return nodes;
  });

  const whole = Effect.fnUntraced(function* (issue: IssueNode) {
    const comments = yield* restOf(issue.comments, (after) =>
      read("importComments", (linear) => linear.T3ImportComments({ id: issue.id, after })).pipe(
        Effect.flatMap((data) =>
          data.issue === null
            ? Effect.fail(gone("importComments"))
            : Effect.succeed(data.issue.comments),
        ),
      ),
    );
    const history = yield* restOf(issue.history, (after) =>
      read("importHistory", (linear) => linear.T3ImportHistory({ id: issue.id, after })).pipe(
        Effect.flatMap((data) =>
          data.issue === null
            ? Effect.fail(gone("importHistory"))
            : Effect.succeed(data.issue.history),
        ),
      ),
    );
    const beside = isCutShort(issue)
      ? yield* read("importBeside", (linear) => linear.T3ImportBeside({ id: issue.id })).pipe(
          Effect.flatMap((data) =>
            data.issue === null ? Effect.fail(gone("importBeside")) : Effect.succeed(data.issue),
          ),
        )
      : issue;
    return toTicket(issue, beside, comments, history);
  });

  /** Whether Linear ever gave out `number` or a later one under `prefix`, as far as it still shows. */
  const reaches = (prefix: string, number: number) =>
    read("importNumbered", (linear) =>
      linear.T3ImportNumbered({
        filter: { team: { key: { eq: prefix } }, number: { gte: number } },
      }),
    ).pipe(Effect.map((data) => data.issues.nodes.length > 0));

  const get = (url: URL, key: string | null) =>
    http
      .execute(
        HttpClientRequest.get(url.href, key === null ? {} : { headers: { authorization: key } }),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        // A signed address is a credential of its own, so no span may carry it.
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.mapError((cause) => new LinearFileError({ reason: "unreachable", cause })),
      );

  const isLinearFile = (address: string) => {
    if (!URL.canParse(address)) return false;
    const url = new URL(address);
    return fileOrigins.has(url.origin) && url.username === "" && url.password === "";
  };

  return {
    /** Every project the key reaches, archived ones too, and the workspace its links name. */
    projects: Effect.gen(function* () {
      const projects: LinearProject[] = [];
      let workspace = "";
      let after: string | null = null;
      do {
        // Asked by someone waiting, so a refusal is told at once instead of rested out.
        const data: Effect.Success<ReturnType<typeof client.T3ImportProjects>> = yield* ask(
          "importProjects",
          (linear) => linear.T3ImportProjects({ first: PROJECTS_PAGE, after }),
        );
        workspace = data.organization.urlKey;
        projects.push(
          ...data.projects.nodes.map((project) => ({
            id: project.id,
            name: project.name,
            archived: project.archivedAt !== null,
            prefixes: project.teams.nodes.map((team) => team.key),
          })),
        );
        after = data.projects.pageInfo.hasNextPage ? data.projects.pageInfo.endCursor : null;
      } while (after !== null);
      return { workspace, projects };
    }).pipe(Effect.withSpan("LinearImport.projects")),

    /** One page of a project's tickets, each whole, and the cursor to the next. */
    page: Effect.fn("LinearImport.readPage")(function* (projectId: string, after: string | null) {
      const { issues } = yield* read("importIssues", (linear) =>
        linear.T3ImportIssues({
          project: { project: { id: { eq: projectId } } },
          first: PAGE,
          after,
        }),
      );
      return {
        tickets: yield* Effect.forEach(issues.nodes, whole),
        next: issues.pageInfo.hasNextPage ? issues.pageInfo.endCursor : null,
      };
    }),

    /** The workspace the key reaches now, as Linear's links name it. */
    workspace: Effect.map(
      read("importWorkspace", (linear) => linear.T3ImportWorkspace({})),
      (data) => data.organization.urlKey,
    ),

    /**
     * The first thousand safely past every number Linear has given out under `prefix`. It can't be
     * asked about one whose ticket is in another team now, so the highest known is passed in.
     */
    firstFreeNumber: Effect.fn("LinearImport.firstFreeNumber")(function* (
      prefix: string,
      known = 0,
    ) {
      const free = (thousands: number) =>
        Effect.map(reaches(prefix, thousands * 1000 - SPARE_NUMBERS + 1), (reached) => !reached);
      let taken = Math.ceil((known + SPARE_NUMBERS) / 1000) - 1;
      let open = taken + 1;
      while (!(yield* free(open))) {
        taken = open;
        open *= 2;
      }
      while (open - taken > 1) {
        const middle = Math.floor((taken + open) / 2);
        if (yield* free(middle)) open = middle;
        else taken = middle;
      }
      return open * 1000;
    }),

    /** Whether an address is a file Linear keeps, which only the key can read. */
    isLinearFile,

    /** A file Linear keeps. Its redirects are followed here, over https and without the key. */
    file: Effect.fn("LinearImport.file")(function* (address: string) {
      if (!isLinearFile(address)) return yield* new LinearFileError({ reason: "refused" });
      const key = yield* token("importFile").pipe(
        Effect.mapError((cause) => new LinearFileError({ reason: "refused", cause })),
      );
      let url = new URL(address);
      let response: HttpClientResponse.HttpClientResponse = yield* get(url, key);
      for (let hop = 0; response.status >= 300 && response.status < 400; hop++) {
        const location = response.headers["location"];
        if (hop === MAX_REDIRECTS || location === undefined || !URL.canParse(location, url)) {
          return yield* new LinearFileError({ reason: "unreachable" });
        }
        url = new URL(location, url);
        if (url.protocol !== "https:") return yield* new LinearFileError({ reason: "refused" });
        response = yield* get(url, null);
      }
      if (response.status === 200) return response;
      return yield* new LinearFileError({
        reason:
          response.status === 404 || response.status === 410
            ? "not-found"
            : response.status === 401 || response.status === 403
              ? "refused"
              : "unreachable",
      });
    }),
  };
});
export type LinearImport = Effect.Success<ReturnType<typeof make>>;
