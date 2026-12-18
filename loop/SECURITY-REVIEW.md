# Security review of the loop on workflows

A review of the loop's code on `horststaley/workflows-loop` before it merges into `main`, as the
owner asked (GEN-107).

## Scope

The branch at `7195e99a87ee91cc5a71d86072a2fd7ea56479c6`, everything that acts for the owner or
holds a credential:

- the warden (`loop/warden`): policy, the merge gate, permits, holds, and tokens by role;
- the box launcher and each box's checkout (`loop/boxes`);
- the agent image and the egress proxy (`loop/boxes/image`, `loop/boxes/proxy`);
- the ticket workflow (`loop/workflows`);
- the server changes that pass roles, answers and step lists to them (`apps/server/src/workflows`,
  `apps/server/src/mcp`, and the orchestration and contract changes they rest on).

## How it was reviewed

Three independent reviewers, each on a different model, read the whole scope at that commit, each
told to find a way for a box, an agent, a ticket's text or a forged answer to act beyond what the
owner allowed: merge a head the gate didn't pass, reach a host no route names, keep or widen a
token, run code as the owner, change a hold, or read another box's work. Each reported every
finding with a code path or a reproduction. A list of known limits and earlier findings, kept
private, was checked item by item. The Rust suites were run at that commit.

## Found and fixed

- An agent could have the run's cleanup remove a worktree that wasn't the run's. The cleanup now
  removes only the worktrees the server made for the run's own agent steps.
- The proxy took a route that passes the box's GitHub token to any host. It now refuses that
  setting for any host but GitHub's.
- A workflow step's role listed the tools it couldn't call, so a builder kept every other V3
  Studio tool, among them some that act with the server's own sign-ins, run on its machine, or
  start threads outside the box. A role now lists the tools it may call, and every other tool,
  a new one included, is refused. A builder's delegated tasks run on its own provider instance,
  and a role reads only its own run's threads, on this machine. A role's session gets none of the
  owner's own MCP servers, and V3 Studio's relay to them refuses its credential.
- The merge gate passed a head even when no rule on the base made a merge wait for it. It now
  holds unless a ruleset on the base requires `loop/gate` from the warden's GitHub App.

## Known limits, with the owner's OK

- The gate's check holds only while GitHub enforces it, and the owner sets that rule on GitHub
  (`loop/warden/README.md`, "The rules the owner sets on GitHub"): on every protected branch,
  only the loop's GitHub App and the owner update it, never the warden's; on the project's base,
  `loop/gate` is required from the warden's App, in a ruleset the loop's App can't bypass; and
  the loop's App bypasses the first rule on the project's base alone.

- Anything running as the owner on V3 Studio's machine can sign in a new client, whose answers
  record a session like the owner's own devices. The warden trusts only sessions the owner lists
  by hand, and never adds one itself.
- The warden's daily spending limits are asked before each model request, which reserves the
  most a request on its route may cost and is charged its answer's usage after (GEN-108,
  `loop/boxes/README.md`, "Model routes and spending"). A request that costs more than its route
  reserves is still charged in full, so a project's day can pass its floor by the difference.
