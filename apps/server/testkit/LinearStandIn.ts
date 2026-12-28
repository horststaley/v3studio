/**
 * A stand-in for the parts of Linear that bringing tickets over reads, answering by the name of
 * the query. It holds no real data and refuses everything that is not a query.
 */
const WHOLE = { hasNextPage: false, endCursor: null };
const NONE = { nodes: [], pageInfo: WHOLE };
export const list = (nodes: ReadonlyArray<unknown>) => ({ nodes, pageInfo: WHOLE });

export const person = (name: string) => ({
  id: `user-${name.toLowerCase().replaceAll(" ", "-")}`,
  name,
  displayName: name.split(" ")[0]!.toLowerCase(),
});

export const said = (id: string, name: string, body: string, createdAt: string) => ({
  id,
  body,
  createdAt,
  user: person(name),
  externalUser: null,
  botActor: null,
  reactions: [] as ReadonlyArray<{ readonly id: string }>,
});

/** One ticket as Linear answers with it. */
export const linearIssue = (key: string, overrides: Readonly<Record<string, unknown>> = {}) => ({
  id: `linear-${key}`,
  identifier: key,
  previousIdentifiers: [] as ReadonlyArray<string>,
  title: `Ticket ${key}`,
  description: `Text of ${key}.` as string | null,
  url: `https://linear.app/demo/issue/${key}`,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  completedAt: null,
  canceledAt: null,
  trashed: null,
  priority: 0,
  estimate: null,
  dueDate: null,
  state: { name: "Todo", type: "unstarted" },
  creator: person("Ada Example"),
  externalUserCreator: null,
  botActor: null,
  assignee: null,
  cycle: null,
  parent: null,
  reactions: [],
  labels: NONE,
  comments: NONE,
  history: NONE,
  attachments: NONE,
  relations: NONE,
  inverseRelations: NONE,
  children: NONE,
  ...overrides,
});
export type LinearIssue = ReturnType<typeof linearIssue>;

export interface LinearWorld {
  /** What its links call the workspace, `demo` when left out. */
  readonly workspace?: string;
  readonly projects: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    issues: ReadonlyArray<LinearIssue>;
  }>;
  /** Files by their address's path. */
  readonly files: Record<string, () => Response | Promise<Response>>;
}

interface Asked {
  readonly url: string;
  readonly authorization: string | null;
  /** `query T3ImportIssues`, or null for a file. */
  readonly operation: string | null;
}

interface Sent {
  readonly query: string;
  readonly variables: Record<string, any>;
}

const numberOf = (issue: LinearIssue) => Number(issue.identifier.split("-")[1]);

/** Answers each request, and keeps what was asked. `before` may answer in its place. */
export function linearStandIn(world: LinearWorld, before?: (asked: Asked) => Response | undefined) {
  const seen: Asked[] = [];
  const answer = async (request: Request): Promise<Response> => {
    const authorization = request.headers.get("authorization");
    const sent = request.method === "POST" ? ((await request.json()) as Sent) : null;
    const operation = sent === null ? null : (/^\s*(\w+ \w+)/.exec(sent.query)?.[1] ?? "?");
    const asked = { url: request.url, authorization, operation };
    seen.push(asked);
    const instead = before?.(asked);
    if (instead !== undefined) return instead;
    if (operation === null) {
      const file = world.files[new URL(request.url).pathname];
      return file?.() ?? new Response(null, { status: 404 });
    }
    const { variables } = sent!;
    const issues = world.projects.flatMap((project) => project.issues);
    switch (operation) {
      case "query T3Viewer":
        return Response.json({
          data: {
            viewer: { ...person("Ada Example"), email: "ada@example.com", avatarUrl: null },
            organization: { urlKey: "demo" },
            teams: { nodes: [] },
          },
        });
      case "query T3ImportProjects":
        return Response.json({
          data: {
            organization: { urlKey: world.workspace ?? "demo" },
            projects: list(
              world.projects.map(({ id, name, issues }) => ({
                id,
                name,
                archivedAt: null,
                teams: {
                  nodes: [...new Set(issues.map((issue) => issue.identifier.split("-")[0]))].map(
                    (key) => ({ key }),
                  ),
                },
              })),
            ),
          },
        });
      case "query T3ImportWorkspace":
        return Response.json({ data: { organization: { urlKey: world.workspace ?? "demo" } } });
      case "query T3ImportIssues": {
        const wanted = variables.project.project.id.eq;
        const all = world.projects.find((project) => project.id === wanted)?.issues ?? [];
        const start = Number(variables.after ?? 0);
        const end = start + variables.first;
        return Response.json({
          data: {
            issues: {
              nodes: all.slice(start, end),
              pageInfo: { hasNextPage: end < all.length, endCursor: String(end) },
            },
          },
        });
      }
      case "query T3ImportNumbered": {
        const { team, number } = variables.filter;
        const later = issues.filter(
          (issue) =>
            issue.identifier.startsWith(`${team.key.eq}-`) && numberOf(issue) >= number.gte,
        );
        return Response.json({
          data: { issues: { nodes: later.slice(0, 1).map((one) => ({ number: numberOf(one) })) } },
        });
      }
      default:
        return Response.json({ errors: [{ message: "This stand-in only answers imports." }] });
    }
  };
  return { answer, seen };
}
