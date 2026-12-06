import { msg, T, useGT, useMessages } from "gt-react";
import { ServerIcon, ShieldIcon, SmartphoneIcon, UserIcon } from "lucide-react";
import { useId, useState } from "react";

import {
  closeRelayAccount,
  openRelayAccount,
  relayAccountStore,
  useRelayAccount,
  useRelayAccountDialogs,
} from "../../cloud/relayAccount";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { toastManager } from "../ui/toast";
import { AccountPage } from "./AccountPage";
import { MobileClientsUserProfilePage } from "./MobileClientsUserProfilePage";
import { RelayAdminPage } from "./RelayAdminPage";
import { useRelayAccountErrorMessage } from "./RelaySignInDialog";
import { T3ConnectUserProfilePage } from "./T3ConnectUserProfilePage";

const PAGES = [
  { id: "account", label: msg("Account"), icon: <UserIcon />, adminOnly: false },
  { id: "t3-connect", label: msg("Environments"), icon: <ServerIcon />, adminOnly: false },
  {
    id: "mobile-clients",
    label: msg("Mobile clients"),
    icon: <SmartphoneIcon />,
    adminOnly: false,
  },
  { id: "admin", label: msg("Administration"), icon: <ShieldIcon />, adminOnly: true },
] as const;

export function RelayAccountDialog() {
  const page = useRelayAccountDialogs((state) => state.accountPage);
  const account = useRelayAccount();
  const m = useMessages();
  const signedIn = account.status === "signedIn" && account.user !== null;
  const isAdmin = account.user?.role === "admin";
  const pages = PAGES.filter((entry) => !entry.adminOnly || isAdmin);
  const current = pages.find((entry) => entry.id === page) ?? PAGES[0];

  return (
    <Dialog
      open={page !== null && signedIn}
      onOpenChange={(open) => {
        if (!open) closeRelayAccount();
      }}
    >
      <DialogPopup className="h-[min(42rem,100%)] max-w-4xl">
        <DialogTitle className="sr-only">Neko Connect</DialogTitle>
        <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
          <nav className="flex shrink-0 gap-1 overflow-x-auto border-b p-2 sm:w-52 sm:flex-col sm:border-e sm:border-b-0 sm:p-3">
            <p className="hidden px-2 pt-1 pb-3 text-xs text-muted-foreground sm:block">
              {account.relayUrl ? new URL(account.relayUrl).host : null}
            </p>
            {pages.map((entry) => (
              <button
                key={entry.id}
                type="button"
                className={cn(
                  "flex shrink-0 items-center gap-2 rounded-md px-2 py-1.5 text-start text-sm [&_svg]:size-4 [&_svg]:text-muted-foreground",
                  entry.id === current.id
                    ? "bg-accent text-accent-foreground"
                    : "hover:bg-accent/50",
                )}
                aria-current={entry.id === current.id ? "page" : undefined}
                onClick={() => openRelayAccount(entry.id)}
              >
                {entry.icon}
                {m(entry.label)}
              </button>
            ))}
          </nav>
          <div className="min-h-0 flex-1 overflow-y-auto p-6">
            {signedIn ? (
              current.id === "account" ? (
                <RelayAccountSettingsPage />
              ) : current.id === "t3-connect" ? (
                <T3ConnectUserProfilePage />
              ) : current.id === "mobile-clients" ? (
                <MobileClientsUserProfilePage />
              ) : (
                <RelayAdminPage />
              )
            ) : null}
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}

function RelayAccountSettingsPage() {
  const gt = useGT();
  const account = useRelayAccount();
  const describeError = useRelayAccountErrorMessage();
  const ids = { current: useId(), next: useId() };
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const user = account.user;
  if (!user) return null;

  const changePassword = async () => {
    setPending(true);
    setError(null);
    try {
      await relayAccountStore.changePassword({ currentPassword, newPassword });
      setCurrentPassword("");
      setNewPassword("");
      toastManager.add({ type: "success", title: gt`Password changed` });
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setPending(false);
    }
  };

  return (
    <AccountPage
      title={user.username}
      description={account.relayUrl}
      action={
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            closeRelayAccount();
            void relayAccountStore.signOut();
          }}
        >
          <T>Sign out</T>
        </Button>
      }
    >
      <div className="flex flex-col gap-6 border-t pt-4">
        <div>
          <Badge variant="outline">{user.role === "admin" ? gt`Administrator` : gt`Member`}</Badge>
        </div>
        <form
          className="flex max-w-sm flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void changePassword();
          }}
        >
          <h3 className="text-sm font-medium">
            <T>Change password</T>
          </h3>
          <input type="text" autoComplete="username" value={user.username} readOnly hidden />
          <div className="flex flex-col gap-2">
            <Label htmlFor={ids.current}>
              <T>Current password</T>
            </Label>
            <Input
              id={ids.current}
              type="password"
              autoComplete="current-password"
              required
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
            />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor={ids.next}>
              <T>New password</T>
            </Label>
            <Input
              id={ids.next}
              type="password"
              autoComplete="new-password"
              required
              minLength={8}
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
            />
          </div>
          {error ? (
            <p className="text-sm text-destructive-foreground" role="alert">
              {error}
            </p>
          ) : null}
          <div>
            <Button type="submit" size="sm" disabled={pending}>
              <T>Change password</T>
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            <T>Changing your password signs out your other devices.</T>
          </p>
        </form>
      </div>
    </AccountPage>
  );
}
