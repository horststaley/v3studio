import { useAtomValue } from "@effect/atom-react";
import {
  type CarriedEdits,
  changedCount,
  formKey,
  startingValues,
} from "@t3tools/client-runtime/workflow-settings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkflowSettingsGroup,
  WorkflowSettingsProblem,
  WorkflowSettingsValues,
} from "@t3tools/contracts/workflowSettings";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../../state/atom-registry";

/** One group's form as it is edited, kept in an atom so the picker screens on top can change it. */
export type SettingsDraft = {
  /** The version and values the form started from: once the server has others, it starts again. */
  readonly basis: string;
  readonly values: WorkflowSettingsValues;
  /** The version a save or undo made. Until the server lists it, the form waits. */
  readonly made: number | null;
  /** The entry asked for, or null for the first. */
  readonly entry: string | null;
  /** Whether "More" is open; null until a person opened or closed it. */
  readonly more: boolean | null;
  readonly saving: boolean;
  /** What the server found wrong with the last save. */
  readonly problems: ReadonlyArray<WorkflowSettingsProblem>;
  /** The form's edits while one of its texts is saved on its own: they come back on that version. */
  readonly carried: CarriedEdits | null;
};

type Drafts = Readonly<Record<string, Readonly<Record<string, SettingsDraft>>>>;

const draftsAtom = Atom.make<Drafts>({}).pipe(Atom.keepAlive);

/** What the server's values are: when it changes, the form starts again. */
export const basisOf = (group: WorkflowSettingsGroup) => `${group.version}:${formKey(group)}`;

/** A save under way, or one the server's list hasn't caught up with yet. */
export const busyOf = (draft: SettingsDraft, group: WorkflowSettingsGroup) =>
  draft.saving || (draft.made !== null && group.version < draft.made);

// New values on the server, a version or what the files give, start the form again, as the
// web page's form remounts. The entry shown stays, and so does the wait for a save or its version.
export const settled = (
  stored: SettingsDraft | undefined,
  group: WorkflowSettingsGroup,
): SettingsDraft => {
  const basis = basisOf(group);
  const carried = stored?.carried ?? null;
  const made = stored?.made ?? null;
  return stored?.basis === basis
    ? stored
    : {
        basis,
        values: startingValues(group, carried),
        made: made !== null && group.version < made ? made : null,
        entry: stored?.entry ?? null,
        more: stored?.more ?? null,
        saving: stored?.saving ?? false,
        problems: [],
        carried,
      };
};

/** The stored form with one change made. A new edit in it outdates the carried ones. */
export const applied = (
  stored: SettingsDraft | undefined,
  group: WorkflowSettingsGroup,
  change: (draft: SettingsDraft) => SettingsDraft,
): SettingsDraft => {
  const before = settled(stored, group);
  const after = change(before);
  return after.values === before.values ? after : { ...after, carried: null };
};

export function useSettingsDraft(environmentId: EnvironmentId, group: WorkflowSettingsGroup) {
  const { name } = group.declaration;
  const draft = settled(useAtomValue(draftsAtom)[environmentId]?.[name], group);
  const update = (change: (draft: SettingsDraft) => SettingsDraft) => {
    const all = appAtomRegistry.get(draftsAtom);
    const mine = all[environmentId] ?? {};
    appAtomRegistry.set(draftsAtom, {
      ...all,
      [environmentId]: { ...mine, [name]: applied(mine[name], group, change) },
    });
  };
  // A save's answer goes to the form as it is by then: the group known here is the one that save
  // began from, and settling on it would undo what came since.
  const answer = (change: (draft: SettingsDraft) => SettingsDraft) => {
    const all = appAtomRegistry.get(draftsAtom);
    const stored = all[environmentId]?.[name];
    if (stored === undefined) return;
    appAtomRegistry.set(draftsAtom, {
      ...all,
      [environmentId]: { ...all[environmentId], [name]: change(stored) },
    });
  };
  return { draft, update, answer };
}

/** What leaving the screen would cost: a save under way, or changes not saved. */
export function useSettingsLeaving(
  environmentId: EnvironmentId,
  groups: ReadonlyArray<WorkflowSettingsGroup> | null,
): "saving" | "changed" | null {
  const mine = useAtomValue(draftsAtom)[environmentId] ?? {};
  let leaving: "saving" | "changed" | null = null;
  for (const group of groups ?? []) {
    const stored = mine[group.declaration.name];
    if (stored === undefined) continue;
    const draft = settled(stored, group);
    if (busyOf(draft, group)) return "saving";
    if (changedCount(group.declaration, group.values, draft.values) > 0) leaving = "changed";
  }
  return leaving;
}

/** Has an environment's forms show the entry their screen is asked for, not one picked before. */
export function forgetPickedEntry(environmentId: EnvironmentId) {
  const all = appAtomRegistry.get(draftsAtom);
  const mine = Object.entries(all[environmentId] ?? {});
  appAtomRegistry.set(draftsAtom, {
    ...all,
    [environmentId]: Object.fromEntries(
      mine.map(([name, draft]) => [name, { ...draft, entry: null }]),
    ),
  });
}

/** Lets an environment's forms go, so the next visit starts from what the server has. */
export function forgetSettingsDrafts(environmentId: EnvironmentId) {
  const { [environmentId]: _gone, ...rest } = appAtomRegistry.get(draftsAtom);
  appAtomRegistry.set(draftsAtom, rest);
}
