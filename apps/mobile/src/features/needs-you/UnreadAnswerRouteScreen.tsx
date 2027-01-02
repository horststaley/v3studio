import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { unreadAnswerChat } from "@t3tools/client-runtime/state/unread-answers";
import { T, useGT } from "gt-react-native";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { KeyboardScrollView } from "../../components/ui/KeyboardScrollView";
import { ScreenNotice } from "../../components/ui/ScreenNotice";
import { useEnvironmentShellReadiness } from "../../state/shell";
import { useEnabledNavigationTabs } from "../layout/workspace/navigation-tabs";
import { useSelectWorkspaceTab } from "../layout/workspace/useSelectWorkspaceTab";
import { UnreadAnswerCard, useOpenedAnswer } from "./UnreadAnswerCard";

export type UnreadAnswerParams = {
  /** The answer's key, as To read names it. */
  readonly read: string;
};

/** One message of To read as a page of its own, where it doesn't fit beside the list. */
export function UnreadAnswerRouteScreen({ route }: StaticScreenProps<UnreadAnswerParams>) {
  // Each message is a page of its own, with nothing of the one before.
  return <AnswerScreen key={route.params.read} read={route.params.read} />;
}

function AnswerScreen({ read }: UnreadAnswerParams) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const item = useOpenedAnswer(read);
  const chat = unreadAnswerChat(read);
  // Opened from a link, the app may not have the server's chats yet.
  const { status } = useEnvironmentShellReadiness(chat?.environmentId ?? null);
  const pending = chat !== null && (status === "empty" || status === "synchronizing");
  const hasList = useEnabledNavigationTabs().includes("needsYou");
  const selectTab = useSelectWorkspaceTab();
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt({
          context: "heading over the agents' answers that the user hasn't read",
        })`To read`}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
      {item !== undefined ? (
        <KeyboardScrollView
          contentInsetAdjustmentBehavior="automatic"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingBottom: insets.bottom + 32 }}
        >
          <UnreadAnswerCard
            item={item}
            onRead={() => {
              // It can be sent after the user has gone elsewhere, which must not pull them back.
              if (!navigation.isFocused()) return;
              if (navigation.canGoBack()) navigation.goBack();
              else if (hasList) selectTab("needsYou");
            }}
            onOpenChat={(written) => {
              // Its chat reads it, so Back goes to the list, but not past what is written here.
              const ref = scopeThreadRef(item.environmentId, item.thread.id);
              navigation.dispatch(
                written ? StackActions.push("Thread", ref) : StackActions.replace("Thread", ref),
              );
            }}
          />
        </KeyboardScrollView>
      ) : (
        <ScreenNotice>
          {pending ? (
            <Text className="px-5 py-8 text-center text-sm text-foreground-muted">
              <T>Loading…</T>
            </Text>
          ) : (
            <EmptyState
              variant="plain"
              title={gt`Nothing to read here any more`}
              detail={gt`This message was read, here or on another device, or something new happened in its chat.`}
              actionLabel={chat === null ? undefined : gt`Open the chat`}
              onAction={() => {
                if (chat !== null) navigation.dispatch(StackActions.replace("Thread", chat));
              }}
            />
          )}
        </ScreenNotice>
      )}
    </View>
  );
}
