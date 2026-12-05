// V3 Studio ships without T3 Connect, so its builds leave the Clerk SDK out: vite.config.ts
// resolves @clerk/react, @clerk/electron/react and @clerk/electron/passkeys to this file. Every
// Clerk mount is gated on the relay config builds never get, so nothing reaches these; they
// answer "signed out" if something does.
import type { ReactNode } from "react";

const unavailable = () => Promise.reject(new Error("Sign-in is not part of this build."));

export function ClerkProvider({ children }: { readonly children?: ReactNode }) {
  return children;
}

export const passkeys = undefined;

export function UserButton() {
  return null;
}

const AUTH = {
  isLoaded: true,
  isSignedIn: false,
  userId: null,
  sessionId: null,
  getToken: () => Promise.resolve(null),
  signOut: unavailable,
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

const CLERK = {
  status: "ready",
  session: null,
  user: null,
  openSignIn: unavailable,
  openUserProfile: unavailable,
  signOut: unavailable,
} as const;

// oxlint-disable-next-line t3code/no-hookless-use-function -- stands in for Clerk's hook and returns a constant.
export function useClerk() {
  return CLERK;
}
