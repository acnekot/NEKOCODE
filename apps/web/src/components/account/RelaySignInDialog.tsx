import { fetchRelayAccountInfo, RelayAccountRequestError } from "@t3tools/client-runtime/relay";
import type { RelayAccountInfo } from "@t3tools/contracts/relay";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";

import {
  closeRelaySignIn,
  relayAccountStore,
  useRelayAccount,
  useRelayAccountDialogs,
} from "../../cloud/relayAccount";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";

type Mode = "login" | "register";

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
        return gt`The relay returned an error (${error.message}).`;
    }
  };
}

export function RelaySignInDialog() {
  const open = useRelayAccountDialogs((state) => state.signInOpen);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) closeRelaySignIn();
      }}
    >
      <DialogPopup>{open ? <RelaySignInForm /> : null}</DialogPopup>
    </Dialog>
  );
}

function RelaySignInForm() {
  const gt = useGT();
  const describeError = useRelayAccountErrorMessage();
  const account = useRelayAccount();
  const ids = { relay: useId(), username: useId(), password: useId(), invite: useId() };
  const [relayUrl, setRelayUrl] = useState(account.relayUrl ?? "");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [mode, setMode] = useState<Mode>("login");
  const [info, setInfo] = useState<{
    readonly url: string;
    readonly info: RelayAccountInfo;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const relayInfo = info?.url === relayUrl.trim() ? info.info : null;
  const firstAccount = relayInfo?.initialized === false;
  const effectiveMode: Mode = firstAccount ? "register" : mode;
  const canRegister = firstAccount || relayInfo?.registrationMode !== "closed";
  const needsInvite = !firstAccount && relayInfo?.registrationMode === "invite";

  const checkRelay = async () => {
    const url = relayUrl.trim();
    if (!url || info?.url === url) return;
    try {
      setInfo({ url, info: await fetchRelayAccountInfo(url) });
      setError(null);
    } catch (cause) {
      setError(describeError(cause));
    }
  };

  const submit = async () => {
    setPending(true);
    setError(null);
    try {
      const input = {
        relayUrl,
        username: username.trim(),
        password,
        label: navigator.userAgent.slice(0, 120),
      };
      if (effectiveMode === "register") {
        await relayAccountStore.register({ ...input, inviteCode });
      } else {
        await relayAccountStore.login(input);
      }
      closeRelaySignIn();
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setPending(false);
    }
  };

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <DialogHeader>
        <DialogTitle>
          {effectiveMode === "register"
            ? gt`Create a Neko Connect account`
            : gt`Sign in to Neko Connect`}
        </DialogTitle>
        <DialogDescription>
          {firstAccount ? (
            <T>This relay has no accounts yet. The first account becomes its administrator.</T>
          ) : (
            <T>Use the account on the relay you or your team deployed.</T>
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="flex flex-col gap-2">
          <Label htmlFor={ids.relay}>
            <T>Relay address</T>
          </Label>
          <Input
            id={ids.relay}
            type="url"
            inputMode="url"
            autoComplete="url"
            placeholder="https://relay.example.com"
            required
            value={relayUrl}
            onChange={(event) => setRelayUrl(event.target.value)}
            onBlur={() => void checkRelay()}
          />
        </div>
        <div className="flex flex-col gap-2">
          <Label htmlFor={ids.username}>
            <T>Username</T>
          </Label>
          <Input
            id={ids.username}
            autoComplete="username"
            required
            value={username}
            onChange={(event) => setUsername(event.target.value)}
          />
        </div>
        <div className="flex flex-col gap-2">
          <Label htmlFor={ids.password}>
            <T>Password</T>
          </Label>
          <Input
            id={ids.password}
            type="password"
            autoComplete={effectiveMode === "register" ? "new-password" : "current-password"}
            required
            minLength={effectiveMode === "register" ? 8 : undefined}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </div>
        {effectiveMode === "register" && needsInvite ? (
          <div className="flex flex-col gap-2">
            <Label htmlFor={ids.invite}>
              <T>Invite code</T>
            </Label>
            <Input
              id={ids.invite}
              autoComplete="off"
              required
              value={inviteCode}
              onChange={(event) => setInviteCode(event.target.value)}
            />
          </div>
        ) : null}
        {error ? (
          <p className="text-sm text-destructive-foreground" role="alert">
            {error}
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        {!firstAccount && canRegister ? (
          <Button
            type="button"
            variant="ghost"
            className="sm:me-auto"
            onClick={() => {
              setMode(effectiveMode === "register" ? "login" : "register");
              setError(null);
              void checkRelay();
            }}
          >
            {effectiveMode === "register" ? gt`I have an account` : gt`Create an account`}
          </Button>
        ) : null}
        <Button type="submit" disabled={pending}>
          {effectiveMode === "register" ? gt`Create account` : gt`Sign in`}
        </Button>
      </DialogFooter>
    </form>
  );
}
