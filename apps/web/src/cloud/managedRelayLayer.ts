import { DpopProof, ManagedRelay } from "@t3tools/client-runtime/relay";
import { RelayWebClientId } from "@t3tools/contracts/relay";
import * as Layer from "effect/Layer";

import { loadOrCreateProofKey } from "./dpop";
import { relayAccountStore } from "./relayAccount";

const layerRelayDpopSigner = DpopProof.layerSigner({
  keyStore: "indexed-db",
  loadOrCreateKey: loadOrCreateProofKey(),
});

export const layer = ManagedRelay.layerDynamic({
  readRelayUrl: relayAccountStore.getRelayUrl,
  clientId: RelayWebClientId,
}).pipe(Layer.provideMerge(layerRelayDpopSigner));
