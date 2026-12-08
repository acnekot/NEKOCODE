import { DpopProof, ManagedRelay } from "@t3tools/client-runtime/relay";
import { RelayMobileClientId } from "@t3tools/contracts/relay";
import * as Layer from "effect/Layer";

import { loadOrCreateProofKey } from "./dpop";
import { managedRelayAccessTokenStore } from "./managedRelayTokenStore";
import { relayAccountStore } from "./relayAccount";

const layerRelayDpopSigner = DpopProof.layerSigner({
  keyStore: "expo-secure-store",
  loadOrCreateKey: loadOrCreateProofKey(),
});

export const layer = ManagedRelay.layerDynamic({
  readRelayUrl: relayAccountStore.getRelayUrl,
  clientId: RelayMobileClientId,
  accessTokenStore: managedRelayAccessTokenStore,
}).pipe(Layer.provideMerge(layerRelayDpopSigner));
