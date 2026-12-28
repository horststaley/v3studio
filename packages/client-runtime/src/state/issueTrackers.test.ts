import {
  IssueTrackerAccountId,
  IssueTrackerKind,
  type IssueTrackerConnection,
  type IssueTrackerProjectBinding,
} from "@t3tools/contracts/issue";
import { describe, expect, it } from "vite-plus/test";
import {
  boundIssueTrackerScopes,
  issueTrackerBindingFor,
  issueTrackerNoScopeChoice,
  issueTrackerProjectChange,
  issueTrackerProjectValue,
  issueTrackerScopeChoice,
  issueTrackerSummary,
} from "./issueTrackers.ts";

describe("boundIssueTrackerScopes", () => {
  it("keeps each account's teams apart, and binds new picks with that account", () => {
    const tracker = IssueTrackerKind.make("linear");
    const second = { tracker, accountId: IssueTrackerAccountId.make("second") };
    const binding = issueTrackerBindingFor(second, [], ["ENG", "OPS"]) ?? undefined;
    expect(binding).toEqual({ ...second, scope: "ENG", additionalScopes: ["OPS"] });
    expect(boundIssueTrackerScopes(second, binding)).toEqual(["ENG", "OPS"]);
    expect(boundIssueTrackerScopes({ tracker }, binding)).toEqual([]);
  });
});

const connection = (fields: Partial<IssueTrackerConnection>): IssueTrackerConnection =>
  ({
    connected: true,
    account: "Sam",
    scopes: [],
    scopeNoun: "team",
    credential: { label: "Personal API key", helpUrl: null },
    ...fields,
  }) as IssueTrackerConnection;

const studio = connection({
  tracker: IssueTrackerKind.make("v3studio"),
  displayName: "V3 Studio",
  builtIn: true,
  account: "owner",
  scopeNoun: "prefix",
  scopes: [{ key: "GEN", name: "GEN" }],
});
const linear = connection({
  tracker: IssueTrackerKind.make("linear"),
  displayName: "Linear",
  workspace: "Acme",
  scopes: [{ key: "MOB", name: "Mobile" }],
});
const linearSecond = connection({
  tracker: IssueTrackerKind.make("linear"),
  accountId: IssueTrackerAccountId.make("second"),
  displayName: "Linear",
  workspace: "Side",
});
const accounts = [studio, linear, linearSecond];
const onLinear: IssueTrackerProjectBinding = { tracker: linear.tracker, scope: "MOB" };

describe("a tracker's page", () => {
  it("says what the built-in tracker is, and what each project uses", () => {
    expect(issueTrackerSummary(studio, {})).toBe(
      "Tickets kept on this server. No project uses them yet.",
    );
    expect(issueTrackerProjectValue(studio, [], onLinear, accounts)).toBe("Uses Linear");
    expect(issueTrackerProjectValue(studio, [], undefined, accounts)).toBe("Not linked");
    expect(issueTrackerProjectValue(studio, ["GEN"], undefined, accounts)).toBe("GEN");
    expect(issueTrackerProjectValue(linearSecond, [], onLinear, accounts)).toBe(
      "Uses Linear (Acme)",
    );
    expect(
      issueTrackerProjectValue(linear, [], { tracker: studio.tracker, scope: "GEN" }, accounts),
    ).toBe("Uses V3 Studio tickets");
    expect(issueTrackerScopeChoice(studio, { key: "GEN", name: "GEN" })).toBe(
      "Use V3 Studio tickets (GEN)",
    );
    expect(issueTrackerNoScopeChoice(studio, onLinear, accounts)).toBe("Don't use");
    expect(issueTrackerScopeChoice(linear, { key: "MOB", name: "Mobile" })).toBe("Mobile (MOB)");
    expect(issueTrackerNoScopeChoice(linear, undefined, accounts)).toBe("Not linked");
  });

  it("asks once before a pick takes a project from another tracker", () => {
    const move = (scopes: ReadonlyArray<string>, picked: ReadonlyArray<string> = []) =>
      issueTrackerProjectChange({
        tracker: studio,
        project: "Archimedes",
        picked,
        scopes,
        binding: picked.length > 0 ? { tracker: studio.tracker, scope: "GEN" } : onLinear,
        accounts,
      });
    expect(move(["GEN"])).toEqual({
      binding: { tracker: studio.tracker, scope: "GEN" },
      ask: {
        title: "Move Archimedes from Linear to V3 Studio tickets?",
        message:
          "Its Linear tickets stay in Linear, but the app and its workflows stop reading them.",
      },
    });
    // Picking none for a project this tracker never read keeps its Linear link.
    expect(move([])).toBeNull();
    // A project already on this tracker changes without a question.
    expect(move([], ["GEN"])).toEqual({ binding: null, ask: null });
    expect(
      issueTrackerProjectChange({
        tracker: linear,
        project: "Archimedes",
        picked: [],
        scopes: ["MOB"],
        binding: { tracker: studio.tracker, scope: "GEN" },
        accounts,
      })?.ask,
    ).toEqual({
      title: "Move Archimedes from V3 Studio tickets to Linear?",
      message: "Its tickets stay on this server, but the app and its workflows stop reading them.",
    });
    expect(
      issueTrackerProjectChange({
        tracker: linear,
        project: "Archimedes",
        picked: [],
        scopes: ["MOB"],
        binding: undefined,
        accounts,
      }),
    ).toEqual({ binding: { tracker: linear.tracker, scope: "MOB" }, ask: null });
  });
});
