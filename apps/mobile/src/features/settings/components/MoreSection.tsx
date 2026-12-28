import { type ReactNode, useState } from "react";
import { View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { RowPressable } from "../../../components/ui/RowPressable";
import { SettingsSection } from "./SettingsSection";

/** The part of a list that isn't in use, closed until asked for. Names what it holds meanwhile. */
export function MoreSection(props: {
  readonly label: string;
  readonly names: ReadonlyArray<string>;
  /** When a search led to something inside. */
  readonly startsOpen: boolean;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(props.startsOpen);
  return (
    <View className="gap-2">
      <SettingsSection>
        <RowPressable
          accessibilityRole="button"
          accessibilityLabel={props.label}
          accessibilityState={{ expanded: open }}
          onPress={() => setOpen(!open)}
          className="bg-grouped-card active:opacity-60"
        >
          <ListRowLayout
            label={props.label}
            description={props.names.join(", ")}
            oneLine
            accessory={
              <SymbolView
                name={open ? "chevron.down" : "chevron.right"}
                size={16}
                tintColorClassName="accent-chevron"
                type="monochrome"
                weight="semibold"
              />
            }
          />
        </RowPressable>
      </SettingsSection>
      {open ? props.children : null}
    </View>
  );
}
