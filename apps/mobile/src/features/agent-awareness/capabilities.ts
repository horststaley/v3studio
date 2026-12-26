import Constants from "expo-constants";
import { Platform } from "react-native";
import { supportsAndroidAgentNotifications } from "./androidNotifications";
import { buildHasIosPush } from "./iosPushEntitlement";

export function supportsAgentAwarenessPush() {
  return Platform.OS === "android"
    ? supportsAndroidAgentNotifications()
    : buildHasIosPush(Platform.OS, Constants.expoConfig?.extra);
}
