import { openRelayAccount, useRelayAuth, type RelayAccountPage } from "../../cloud/relayAccount";

export type T3ConnectAccountPageUrl = Exclude<RelayAccountPage, "admin">;

export function useT3ConnectAccountPage(): {
  readonly open: ((page?: T3ConnectAccountPageUrl) => void) | null;
} {
  const { isSignedIn } = useRelayAuth();
  return { open: isSignedIn ? (page = "t3-connect") => openRelayAccount(page) : null };
}
