import { cloudAccountService } from "./cloudAccountService";
import { relayAccountStore } from "./relayAccount";

// The store outlives React, so the service observes it for the app's lifetime.
cloudAccountService.attach(relayAccountStore);
