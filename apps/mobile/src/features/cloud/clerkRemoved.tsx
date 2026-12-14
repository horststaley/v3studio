// V3 Studio ships without T3 Connect, so its app leaves the Clerk SDK out: metro.config.js resolves
// @clerk/expo and its subpaths to this file, and package.json keeps Clerk's native code out of
// autolinking. Clerk mounts only once T3 Connect is started, which builds without its config never
// do, so nothing reaches these; they answer "signed out" if something does.
import type { ReactNode } from "react";

const unavailable = () => {
  throw new Error("Sign-in is not part of this build.");
};

export function ClerkProvider({ children }: { readonly children?: ReactNode }) {
  return children;
}

export const getClerkInstance = unavailable;

export const tokenCache = undefined;

export const resourceCache = undefined;

export function AuthView() {
  return null;
}

export function UserProfileView() {
  return null;
}

const AUTH = {
  isLoaded: true,
  isSignedIn: false,
  userId: null,
  sessionId: null,
  getToken: () => Promise.resolve(null),
  signOut: () => Promise.resolve(),
} as const;

// oxlint-disable-next-line t3code/no-hookless-use-function -- stands in for Clerk's hook and returns a constant.
export function useAuth() {
  return AUTH;
}

const USER = { isLoaded: true, isSignedIn: false, user: null } as const;

// oxlint-disable-next-line t3code/no-hookless-use-function -- stands in for Clerk's hook and returns a constant.
export function useUser() {
  return USER;
}
