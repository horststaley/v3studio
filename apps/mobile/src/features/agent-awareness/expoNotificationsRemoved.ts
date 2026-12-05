// V3 Studio's Android app ships without Firebase Messaging, which only T3 Connect's relay pushes
// used: package.json keeps expo-notifications out of Android autolinking, and metro.config.js
// resolves it to this file there. Without a sign-in nothing registers for pushes, so the app only
// installs its tap handler at start; these answer "no notifications" for anything that asks.
const denied = {
  status: "denied",
  granted: false,
  canAskAgain: false,
  expires: "never",
  android: { importance: 0 },
} as const;

const noSubscription = { remove: () => {} };

const unavailable = () =>
  Promise.reject(new Error("Push notifications are not part of this build."));

export const AndroidImportance = {
  UNKNOWN: 0,
  UNSPECIFIED: 1,
  NONE: 2,
  MIN: 3,
  LOW: 4,
  DEFAULT: 5,
  HIGH: 6,
  MAX: 7,
} as const;

export const getPermissionsAsync = () => Promise.resolve(denied);
export const requestPermissionsAsync = () => Promise.resolve(denied);
export const getNotificationChannelAsync = () => Promise.resolve(null);
export const setNotificationChannelAsync = () => Promise.resolve(null);
export const getDevicePushTokenAsync = unavailable;
export const addPushTokenListener = () => noSubscription;
export const addNotificationResponseReceivedListener = () => noSubscription;
export const getLastNotificationResponseAsync = () => Promise.resolve(null);
export const clearLastNotificationResponseAsync = () => Promise.resolve();
export const dismissAllNotificationsAsync = () => Promise.resolve();
export const setNotificationHandler = () => {};
