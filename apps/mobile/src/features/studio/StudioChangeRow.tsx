import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { StudioChange } from "@t3tools/contracts/studio";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

/** One setting the Studio chat changed: what it was, what it is, and the way back. */
export function StudioChangeRow(props: {
  readonly change: StudioChange;
  readonly canUndo: boolean;
  /** Undoes it; resolves to why it wasn't undone, or to null. */
  readonly onUndo: () => Promise<string | null>;
}) {
  const { change } = props;
  const { undone } = change;
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const undo = async () => {
    setBusy(true);
    setProblem(await props.onUndo());
    setBusy(false);
  };
  return (
    <View className="mb-3 flex-row items-center gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="font-t3-medium text-sm text-foreground">
          {change.project === undefined ? change.title : `${change.title} · ${change.project}`}
        </Text>
        <Text
          className="text-sm text-foreground-secondary"
          accessibilityLabel={gt`Before: ${{ before: change.before }}. After: ${{ after: change.after }}.`}
        >
          {`${change.before} → `}
          <Text
            className={
              undone === null
                ? "text-sm text-foreground"
                : "text-sm text-foreground-secondary line-through"
            }
          >
            {change.after}
          </Text>
        </Text>
        {undone === null ? null : (
          <Text className="text-xs text-foreground-secondary">
            {gt`Undone from ${{ device: undone.by }}`}
          </Text>
        )}
        {problem === null || undone !== null ? null : (
          <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
            {problem}
          </Text>
        )}
      </View>
      {undone === null ? (
        <Button
          size="compact"
          label={gt`Undo`}
          accessibilityLabel={gt`Undo the change of ${{ setting: change.title }}`}
          loading={busy}
          disabled={!props.canUndo}
          onPress={() => void undo()}
        />
      ) : null}
    </View>
  );
}

/** The change a tool call of the Studio chat made, as it stands now on every device. */
export function ThreadStudioChange(props: {
  readonly environmentId: EnvironmentId;
  readonly changeId: string;
}) {
  const { environmentId, changeId } = props;
  const gt = useGT();
  const { data } = useEnvironmentQuery(
    serverEnvironment.studioChanges({ environmentId, input: {} }),
  );
  const canUndo = useAtomValue(serverEnvironment.undoStudioChange.permissionAtom(environmentId));
  const undo = useAtomCommand(serverEnvironment.undoStudioChange, {
    label: "studio change undo",
    reportFailure: false,
  });
  const change = data?.changes.find(({ id }) => id === changeId);
  if (change === undefined) {
    // Not read yet, or so old that the server lists it no more.
    return (
      <View className="mb-3 rounded-[20px] border border-border bg-card-alt p-4">
        <Text className="text-sm text-foreground-secondary">{gt`A setting was changed`}</Text>
      </View>
    );
  }
  return (
    <StudioChangeRow
      change={change}
      canUndo={canUndo}
      onUndo={async () => {
        const result = await undo({ environmentId, input: { id: change.id } });
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
        const failure = squashAtomCommandFailure(result);
        return failure instanceof Error ? failure.message : gt`It couldn't be undone just now.`;
      }}
    />
  );
}
