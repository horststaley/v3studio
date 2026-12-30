import { useState } from "react";
import { View } from "react-native";

import { secretFieldProps } from "../../features/browser/signIn";
import { cn } from "../../lib/cn";
import { AppTextInput, PLAIN_INPUT_CLASS_NAME, PLAIN_INPUT_LINE_STYLE } from "./AppText";
import { SecretRevealButton } from "./SecretRevealButton";
import type { SecretTextInputProps } from "./SecretTextInput.types";

/** Masked field for a value that stays out of suggestions, and of password managers without `autofill`. */
export function SecretTextInput({
  onMount,
  secret = true,
  plain = false,
  ...props
}: SecretTextInputProps) {
  const [revealed, setRevealed] = useState(false);
  const returnKeyType = props.returnKeyType ?? "done";
  return (
    <View className={cn("justify-center", plain && "flex-1")}>
      <AppTextInput
        ref={onMount}
        className={cn(plain && PLAIN_INPUT_CLASS_NAME, secret && (plain ? "pr-9" : "pr-12"))}
        style={plain ? PLAIN_INPUT_LINE_STYLE : undefined}
        accessibilityLabel={props.accessibilityLabel}
        placeholder={props.placeholder}
        value={props.saving && secret ? "" : props.value}
        onChangeText={props.onChangeText}
        editable={props.editable}
        secureTextEntry={secret && !revealed}
        autoCorrect={false}
        autoCapitalize="none"
        {...secretFieldProps(props.autofill, "ios")}
        spellCheck={false}
        returnKeyType={returnKeyType}
        submitBehavior={returnKeyType === "next" ? "submit" : "blurAndSubmit"}
        onFocus={() => props.onFocusChange?.(true)}
        onBlur={() => props.onFocusChange?.(false)}
        onSubmitEditing={(event) => props.onSubmitEditing(event.nativeEvent.text)}
      />
      {secret ? (
        <View className={cn("absolute", plain ? "-right-2.5" : "right-1.5")}>
          <SecretRevealButton revealed={revealed} onPress={() => setRevealed(!revealed)} />
        </View>
      ) : null}
    </View>
  );
}
