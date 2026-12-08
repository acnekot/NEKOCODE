import { RelayAccountRequestError } from "@t3tools/client-runtime/relay";
import { useGT } from "gt-react-native";

export function useRelayAccountErrorMessage() {
  const gt = useGT();
  return (error: unknown): string => {
    if (!(error instanceof RelayAccountRequestError)) return gt`Something went wrong. Try again.`;
    switch (error.code) {
      case "invalid_relay_url":
        return gt`Enter the relay's https:// address.`;
      case "network":
        return gt`Could not reach the relay. Check the address and your connection.`;
      case "invalid_credentials":
        return gt`Wrong username or password.`;
      case "invalid_username":
        return gt`Usernames are 3–32 lowercase letters, digits, dots, dashes, or underscores.`;
      case "weak_password":
        return gt`Use a password of at least 8 characters.`;
      case "username_taken":
        return gt`That username is taken.`;
      case "registration_closed":
        return gt`This relay is not accepting new accounts.`;
      case "invite_required":
        return gt`This relay needs an invite code to register.`;
      case "invite_invalid":
        return gt`That invite code is invalid, used, or expired.`;
      case "account_disabled":
        return gt`This account has been disabled by an administrator.`;
      case "forbidden":
        return gt`Only administrators can do that.`;
      case "last_admin":
        return gt`The relay needs at least one active administrator.`;
      case "not_found":
        return gt`It no longer exists. Refresh and try again.`;
      default:
        return gt`The relay returned an error (${{ message: error.message }}).`;
    }
  };
}
