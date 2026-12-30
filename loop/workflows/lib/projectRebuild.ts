// `loop-workspace-rebuild`: once a day, has the server build each project's own workspace again whose
// standard one changed, from its saved list. It is switched over once no agent is at work, and one that
// can't be built stays as it is.
import { asked } from "./projectFacts.ts";
import * as programs from "./projectPrograms.ts";

/** Between two tries, each of which waits a quarter of an hour, and how many: until the next day's. */
export const REBUILD_TIMES = { busy: 10 * 60_000, tries: 50 };

export const workspaceRebuild = (times: typeof REBUILD_TIMES = REBUILD_TIMES) =>
  T3.workflow(
    "loop-workspace-rebuild",
    {
      version: 1,
      title: "Build projects' workspaces again",
      description:
        "Once a day, builds a project's own workspace again if the standard one it is made from changed.",
      outcome: (told: string) => told,
      payload: T3.Tick,
      returns: Schema.String,
      listed: "background",
      triggers: [T3.daily("04:30")],
    },
    Effect.fn(function* () {
      for (let nth = 1; nth <= times.tries; nth++) {
        const said = yield* T3.step(
          `rebuild/${nth}`,
          {
            returns: programs.Rebuilt,
            label: {
              title: "Building what is out of date",
              bookkeeping: {
                onceDone: ({ end }) => end === "busy",
              },
            },
          },
          asked(() => programs.rebuild()),
        );
        if (said.end === "failed") {
          return yield* T3.stop(
            `A project's workspace couldn't be built again, so it keeps the one it has: ${said.why}`,
          );
        }
        if (said.end === "done") {
          return said.repos.length === 0
            ? yield* T3.skip("Every project's workspace is up to date")
            : `Built again for ${said.repos.join(", ")}`;
        }
        yield* T3.sleep(`rebuild/${nth}/wait`, times.busy, {
          label: { title: "Waiting until no agent is at work" },
        });
      }
      return yield* T3.stop("Something was at work on the server all day");
    }),
  );
