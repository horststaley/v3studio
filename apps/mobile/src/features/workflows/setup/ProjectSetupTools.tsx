import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  type ProjectSetupRow,
  type ProjectSetupValues,
  setupTools,
  toolQuery,
  toolSearchView,
  withTool,
} from "@t3tools/client-runtime/project-setup";
import { EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectProposal, ProjectSetupNote } from "@t3tools/contracts/projectSetup";
import * as Haptics from "expo-haptics";
import { T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useRef, useState } from "react";
import { type TextInputInstance, View } from "react-native";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { ListToggleRow } from "../../../components/ui/ListToggleRow";
import { ScreenNotice } from "../../../components/ui/ScreenNotice";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { SearchField } from "../../../components/ui/SearchField";
import { SelectionRow } from "../../../components/ui/SelectionRow";
import { useSearchListBottomInset } from "../../../components/ui/useBarInset";
import { useDebouncedValue } from "../../../state/queries";
import { useEnvironmentQuery } from "../../../state/query";
import { toolSearch } from "../../../state/toolSearch";
import { SettingsScreen } from "../../settings/components/SettingsScreen";
import { AddRow } from "./AddRow";
import { useSetupChoices } from "./useProjectSetup";

export type ProjectSetupToolsParams = {
  readonly environmentId: string;
  readonly projectId: string;
};

/** The tools a project's workspace gets: each with its reason and a switch, and a search for more. */
export function ProjectSetupTools({
  field,
  proposal,
  values,
  disabled,
  onEdit,
  onAdd,
  notes,
  children,
}: {
  readonly field: ProjectSetupRow["field"];
  readonly proposal: ProjectProposal;
  readonly values: ProjectSetupValues;
  readonly disabled: boolean;
  readonly onEdit: (change: Partial<ProjectSetupValues>) => void;
  readonly onAdd: () => void;
  /** What they leave out. */
  readonly notes: ReadonlyArray<ProjectSetupNote>;
  /** What is wrong with them. */
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const [off, setOff] = useState<ReadonlyArray<string>>([]);
  return (
    <View className="border-t border-border-subtle">
      <View className="gap-1 px-4 pt-3 pb-1">
        <Text textRole="body" className="text-foreground">
          {field.title}
        </Text>
        <Text className="text-sm text-foreground-muted">{field.help}</Text>
      </View>
      {children}
      {setupTools(proposal, values, off, m).map(({ name, why, on }) => (
        <ListToggleRow
          key={name}
          label={name}
          description={why}
          value={on}
          disabled={disabled}
          onValueChange={(next) => {
            if (!next) setOff((all) => [...all, name]);
            onEdit(withTool(values, name, next));
          }}
        />
      ))}
      {notes.map(({ text, todo }) => (
        <Text key={text} className="px-4 py-2 text-sm text-foreground-muted">
          {todo === undefined ? text : `${text} ${todo}`}
        </Text>
      ))}
      {disabled ? null : <AddRow icon="plus" label={gt`Add a tool`} onPress={onAdd} />}
    </View>
  );
}

/** Finds a tool by its name or by what it does; those pressed go into the page's own choices. */
export function ProjectSetupToolsRouteScreen({
  route,
}: StaticScreenProps<ProjectSetupToolsParams>) {
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const setup = useSetupChoices(environmentId, route.params.projectId as ProjectId);
  const [typed, setTyped] = useState("");
  // Each search is a run on the server, so it waits until the typing stops.
  const query = useDebouncedValue(toolQuery(typed), 400);
  const found = useEnvironmentQuery(
    query === null ? null : toolSearch({ environmentId, input: { query } }),
  );
  const input = useRef<TextInputInstance>(null);
  const bottom = useSearchListBottomInset(undefined);
  const title = gt`Add a tool`;
  if (setup === null) {
    return (
      <SettingsScreen title={title}>
        <ScreenNotice>
          <View className="gap-3 p-5">
            <Text className="text-base text-foreground-muted">
              <T>These choices are no longer open. Go back to the project.</T>
            </Text>
            <Button tone="text" label={gt`Go back`} onPress={() => navigation.goBack()} />
          </View>
        </ScreenNotice>
      </SettingsScreen>
    );
  }
  const { values, locked, edit } = setup;
  const { state, text, tools } = toolSearchView(typed, query, found, values, m);
  return (
    <SettingsScreen title={title}>
      <ScreenScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-4 px-4 pt-4"
        contentContainerStyle={{ paddingBottom: bottom }}
      >
        {/* On the page itself: the Duo's tabs lie over the search of the bar. */}
        <View className="flex-row">
          <SearchField
            inputRef={input}
            autoFocus={false}
            accessibilityLabel={gt`Search for a tool`}
            clearAccessibilityLabel={gt`Clear search`}
            placeholder={gt`Search for a tool`}
            value={typed}
            onChangeText={setTyped}
          />
        </View>
        {tools.length === 0 ? null : (
          <View>
            {tools.map(({ name, why, on }, index) => (
              <SelectionRow
                key={name}
                role="checkbox"
                title={name}
                subtitle={why}
                selected={on}
                disabled={locked}
                isFirst={index === 0}
                isLast={index === tools.length - 1}
                onPress={() => {
                  void Haptics.selectionAsync();
                  edit(withTool(values, name, !on));
                }}
              />
            ))}
          </View>
        )}
        {text === null ? null : (
          <View
            className="flex-row items-center justify-center gap-3 px-2"
            accessibilityLiveRegion="polite"
          >
            {state === "searching" ? <AppActivityIndicator size="small" /> : null}
            <Text className="shrink text-sm text-foreground-muted">{text}</Text>
          </View>
        )}
        {state === "failed" ? (
          <Button tone="primary" label={gt`Search again`} onPress={found.refresh} />
        ) : null}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
