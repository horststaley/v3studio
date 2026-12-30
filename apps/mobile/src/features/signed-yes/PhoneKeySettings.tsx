import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { yesKeyFailure } from "../../native/yesKey";
import { SettingsSection } from "../settings/components/SettingsSection";
import { makePhoneKey, phoneKeyAtom } from "./phoneKey";

/** Makes the key this phone signs a Yes with, then shows its code and how a server takes it. */
export function PhoneKeySettings() {
  const gt = useGT();
  const result = useAtomValue(phoneKeyAtom);
  const [busy, setBusy] = useState(false);
  const key = AsyncResult.isSuccess(result) ? result.value : null;

  const make = async () => {
    setBusy(true);
    try {
      await makePhoneKey();
    } catch (error) {
      const failure = yesKeyFailure(error);
      Dialog.alert(
        gt`This phone can't sign yet`,
        failure === "no-passcode"
          ? gt`Set a passcode or a screen lock on this phone first.`
          : failure === "unsupported"
            ? gt`It needs the newest V3 Studio app and, on Android, Android 11 or later.`
            : error instanceof Error
              ? error.message
              : String(error),
      );
    } finally {
      setBusy(false);
    }
  };

  if (key === null) {
    return (
      <SettingsSection title={gt`Signed answers`}>
        <ListActionRow
          icon={{ ios: "lock.shield", android: "lock" }}
          label={gt`Sign with this phone`}
          description={gt`Some questions take a Yes only from your phone, after Face ID, a fingerprint or the passcode.`}
          loading={busy}
          disabled={result.waiting}
          onPress={() => void make()}
        />
      </SettingsSection>
    );
  }
  const command = `sudo loop-warden phone add ${key.code}`;
  return (
    <SettingsSection
      title={gt`Signed answers`}
      footer={gt`Run this once on each server that should take this phone's signed answers. The code there has to be the one shown here.`}
    >
      <View className="gap-1 px-4 py-3">
        <Text textRole="footnote" className="text-foreground-muted">
          {gt`This phone's code`}
        </Text>
        <Text
          selectable
          numberOfLines={1}
          adjustsFontSizeToFit
          className="font-mono text-lg text-foreground"
        >
          {key.code}
        </Text>
      </View>
      <ListActionRow
        icon="doc.on.doc"
        label={gt`Copy the command`}
        description={command}
        onPress={() => copyTextWithHaptic(command)}
      />
    </SettingsSection>
  );
}
