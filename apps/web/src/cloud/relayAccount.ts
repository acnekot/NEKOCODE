import { createRelayAccountStore } from "@t3tools/client-runtime/relay";
import { useSyncExternalStore } from "react";
import { create } from "zustand";

const STORAGE_KEY = "nekocode:relay-account";

export const relayAccountStore = createRelayAccountStore({
  storage: {
    load: async () => {
      try {
        return window.localStorage.getItem(STORAGE_KEY);
      } catch {
        return null;
      }
    },
    save: async (value) => {
      try {
        window.localStorage.setItem(STORAGE_KEY, value);
      } catch {
        // Private windows can refuse storage; the session then lasts until reload.
      }
    },
    clear: async () => {
      try {
        window.localStorage.removeItem(STORAGE_KEY);
      } catch {
        // See save.
      }
    },
  },
});

if (typeof window !== "undefined") void relayAccountStore.load();

export function useRelayAccount() {
  return useSyncExternalStore(relayAccountStore.subscribe, relayAccountStore.getSnapshot);
}

export function useRelayAuth() {
  const snapshot = useRelayAccount();
  return {
    isLoaded: snapshot.status !== "loading",
    isSignedIn: snapshot.status === "signedIn",
    userId: snapshot.user?.id ?? null,
    user: snapshot.user,
    relayUrl: snapshot.relayUrl,
  };
}

export type RelayAccountPage = "account" | "t3-connect" | "mobile-clients" | "admin";

interface RelayAccountDialogState {
  readonly signInOpen: boolean;
  readonly accountPage: RelayAccountPage | null;
}

export const useRelayAccountDialogs = create<RelayAccountDialogState>(() => ({
  signInOpen: false,
  accountPage: null,
}));

export function openRelaySignIn(): void {
  useRelayAccountDialogs.setState({ signInOpen: true, accountPage: null });
}

export function closeRelaySignIn(): void {
  useRelayAccountDialogs.setState({ signInOpen: false });
}

export function openRelayAccount(page: RelayAccountPage = "t3-connect"): void {
  useRelayAccountDialogs.setState({ signInOpen: false, accountPage: page });
}

export function closeRelayAccount(): void {
  useRelayAccountDialogs.setState({ accountPage: null });
}
