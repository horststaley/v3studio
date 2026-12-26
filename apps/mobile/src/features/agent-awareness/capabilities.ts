import Constants from "expo-constants";
import { Platform } from "react-native";
import { supportsAndroidAgentNotifications } from "./androidNotifications";
import { iosBuildHasPush } from "./iosPushEntitlement";

export function supportsAgentAwarenessPush() {
  return Platform.OS === "android"
    ? supportsAndroidAgentNotifications()
    : Platform.OS === "ios" && iosBuildHasPush(Constants.expoConfig?.extra);
}
