import {
  type FoldedNote,
  saidValue,
  type SettingsNames,
} from "@t3tools/client-runtime/workflow-settings";
import { T, useGT, useMessages, Var } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { SettingsSection } from "../../settings/components/SettingsSection";

/** One folded setting a person must still hear of: its value, and what is wrong or unsaved. */
function NoteLine({
  note,
  shared,
  zone,
  names,
}: {
  readonly note: FoldedNote;
  /** The heading of the settings that every entry shares, for one of those. */
  readonly shared: string | null;
  readonly zone: string | null;
  readonly names: SettingsNames;
}) {
  const gt = useGT();
  const m = useMessages();
  const value = saidValue(note.field, note.value, names, m);
  return (
    <View className="gap-0.5">
      <Text className="text-sm text-foreground">
        {shared === null ? null : `${shared}: `}
        {note.field.title}:{" "}
        {note.missing ? (
          <Text className="text-sm text-warning-foreground">
            {gt({ context: "a setting that needs a value and has none" })`not set yet`}
          </Text>
        ) : (
          <Text className="font-t3-medium text-sm text-foreground">
            {zone === null ? value : `${value}, ${zone}`}
          </Text>
        )}
      </Text>
      {note.unsaved ? (
        <Text className="text-sm text-warning-foreground">
          <T context="a setting edited and not saved yet">Not saved yet</T>
        </Text>
      ) : null}
      {note.problems.map((problem) => (
        <Text key={problem} className="text-sm text-danger-foreground">
          {problem}
        </Text>
      ))}
    </View>
  );
}

/**
 * The settings people seldom change, folded. While it is, what a person must still hear of stands
 * under it: a setting with no value, one with a problem, an edit not saved, and changed values.
 */
export function MoreSettings({
  open,
  onToggle,
  groups,
  notes,
  others,
  sharedTitle,
  zoneOf,
  names,
  children,
}: {
  readonly open: boolean;
  readonly onToggle: () => void;
  /** The headings inside, which say what is there while it is folded. */
  readonly groups: ReadonlyArray<string>;
  readonly notes: ReadonlyArray<FoldedNote>;
  readonly others: number;
  /** What stands before a setting that every entry shares and that has no heading of its own. */
  readonly sharedTitle: string;
  readonly zoneOf: (note: FoldedNote) => string | null;
  readonly names: SettingsNames;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const urgent = notes.filter((note) => note.missing || note.unsaved || note.problems.length > 0);
  const changed = notes.filter((note) => !urgent.includes(note));
  const lines = (listed: ReadonlyArray<FoldedNote>) =>
    listed.map((note) => (
      <NoteLine
        key={`${note.entry ?? ""}/${note.field.key}`}
        note={note}
        shared={note.entry === null ? (note.field.group ?? sharedTitle) : null}
        zone={zoneOf(note)}
        names={names}
      />
    ));
  return (
    <>
      <SettingsSection>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`More settings`}
          accessibilityState={{ expanded: open }}
          onPress={onToggle}
          className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-70"
        >
          <View className="min-w-0 flex-1 gap-0.5">
            <Text textRole="body" className="text-foreground">
              <T context="the settings people seldom change, folded">More</T>
            </Text>
            {open ? null : (
              <Text className="text-sm text-foreground-muted">{groups.join(", ")}</Text>
            )}
          </View>
          <SymbolView
            name={open ? "chevron.down" : "chevron.right"}
            size={14}
            tintColorClassName="accent-chevron"
            type="monochrome"
          />
        </Pressable>
        {open || notes.length === 0 ? null : (
          <View className="gap-2 border-t border-border-subtle px-4 py-3">
            {lines(urgent)}
            {changed.length === 0 ? null : (
              <Text className="text-sm text-foreground-muted">
                <T context="settings whose value isn't the standard one">Changed</T>
              </Text>
            )}
            {lines(changed)}
            {others === 0 ? null : (
              <Text className="text-sm text-foreground-muted">
                <T context="more changed settings than the ones listed">
                  and <Var>{others}</Var> more
                </T>
              </Text>
            )}
          </View>
        )}
      </SettingsSection>
      {open ? children : null}
    </>
  );
}
