import { createRelayAccountStore } from "@t3tools/client-runtime/relay";
import * as SecureStore from "expo-secure-store";
import { useSyncExternalStore } from "react";

const STORAGE_KEY = "nekocode.relay-account";

export const relayAccountStore = createRelayAccountStore({
  storage: {
    load: () => SecureStore.getItemAsync(STORAGE_KEY),
    save: (value) => SecureStore.setItemAsync(STORAGE_KEY, value),
    clear: () => SecureStore.deleteItemAsync(STORAGE_KEY),
  },
});

void relayAccountStore.load();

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
