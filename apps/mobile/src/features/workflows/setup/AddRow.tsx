import { Pressable } from "react-native";

import { SymbolView, type AppSymbolName } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";

/** A row of a group that adds something to it, or opens where that is done. */
export function AddRow(props: {
  readonly icon: AppSymbolName;
  readonly label: string;
  /** Where the page has more than one such row: the label, and what it adds to. */
  readonly accessibilityLabel?: string;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onPress}
      className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-70"
    >
      <SymbolView
        name={props.icon}
        size={18}
        tintColorClassName="accent-primary-text"
        type="monochrome"
      />
      <Text textRole="body" className="min-w-0 flex-1 text-primary-text">
        {props.label}
      </Text>
    </Pressable>
  );
}
