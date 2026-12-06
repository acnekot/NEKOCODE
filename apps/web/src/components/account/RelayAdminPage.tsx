import type {
  RelayAccountInvite,
  RelayAccountUser,
  RelayRegistrationMode,
} from "@t3tools/contracts/relay";
import { fetchRelayAccountInfo } from "@t3tools/client-runtime/relay";
import { T, useGT, Var } from "gt-react";
import { CopyIcon, TicketIcon, Trash2Icon, UserIcon } from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";

import { relayAccountStore, useRelayAccount } from "../../cloud/relayAccount";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { AccountPage, AccountPageRefreshButton, AccountPageRow } from "./AccountPage";
import { useRelayAccountErrorMessage } from "./RelaySignInDialog";

interface AdminData {
  readonly users: ReadonlyArray<RelayAccountUser>;
  readonly invites: ReadonlyArray<RelayAccountInvite>;
  readonly registrationMode: RelayRegistrationMode;
  readonly loadedAt: number;
}

async function loadAdminData(relayUrl: string): Promise<AdminData> {
  const [users, invites, info] = await Promise.all([
    relayAccountStore.admin.listUsers(),
    relayAccountStore.admin.listInvites(),
    fetchRelayAccountInfo(relayUrl),
  ]);
  return { users, invites, registrationMode: info.registrationMode, loadedAt: Date.now() };
}

export function RelayAdminPage() {
  const gt = useGT();
  const account = useRelayAccount();
  const describeError = useRelayAccountErrorMessage();
  const [data, setData] = useState<AdminData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [inviteNote, setInviteNote] = useState("");
  const [newInviteCode, setNewInviteCode] = useState<string | null>(null);

  const run = async (action: () => Promise<unknown>, success?: string) => {
    if (!account.relayUrl) return;
    setPending(true);
    setError(null);
    try {
      await action();
      setData(await loadAdminData(account.relayUrl));
      if (success) toastManager.add({ type: "success", title: success });
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setPending(false);
    }
  };

  const relayUrl = account.relayUrl;
  const reportLoadError = useEffectEvent((cause: unknown) => setError(describeError(cause)));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the relay's accounts when the page opens
  useEffect(() => {
    if (!relayUrl) return;
    let current = true;
    loadAdminData(relayUrl).then(
      (loaded) => {
        if (current) setData(loaded);
      },
      (cause: unknown) => {
        if (current) reportLoadError(cause);
      },
    );
    return () => {
      current = false;
    };
  }, [relayUrl]);

  const registrationLabels: Record<RelayRegistrationMode, string> = {
    open: gt`Anyone can register`,
    invite: gt`Invite code required`,
    closed: gt`Registration closed`,
  };

  return (
    <AccountPage
      title={gt`Administration`}
      description={gt`Accounts on this relay. Disabling or deleting an account signs it out everywhere.`}
      action={
        <AccountPageRefreshButton
          isPending={pending}
          onClick={() => void run(async () => undefined)}
        />
      }
    >
      {error ? (
        <p
          className="mb-4 border-t border-destructive/35 py-3 text-sm text-destructive-foreground"
          role="alert"
        >
          {error}
        </p>
      ) : null}
      {data ? (
        <div className="flex flex-col gap-8">
          <section className="flex flex-col gap-2 border-t pt-4">
            <h3 className="text-sm font-medium">
              <T>Registration</T>
            </h3>
            <Select
              value={data.registrationMode}
              items={registrationLabels}
              onValueChange={(mode) => {
                if (mode === null) return;
                void run(() => relayAccountStore.admin.setRegistrationMode(mode));
              }}
            >
              <SelectTrigger className="max-w-xs" disabled={pending}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {(Object.keys(registrationLabels) as Array<RelayRegistrationMode>).map((mode) => (
                  <SelectItem key={mode} value={mode}>
                    {registrationLabels[mode]}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </section>

          <section>
            <h3 className="pb-2 text-sm font-medium">
              <T>Users</T>
            </h3>
            <ul className="border-t">
              {data.users.map((user) => (
                <RelayAdminUserRow
                  key={user.id}
                  user={user}
                  isSelf={user.id === account.user?.id}
                  pending={pending}
                  run={run}
                />
              ))}
            </ul>
          </section>

          <section>
            <h3 className="pb-2 text-sm font-medium">
              <T>Invites</T>
            </h3>
            <form
              className="flex gap-2 border-t pt-4 pb-2"
              onSubmit={(event) => {
                event.preventDefault();
                void run(async () => {
                  const invite = await relayAccountStore.admin.createInvite({
                    ...(inviteNote.trim() ? { note: inviteNote.trim() } : {}),
                    expiresInHours: 24 * 7,
                  });
                  setNewInviteCode(invite.code ?? null);
                  setInviteNote("");
                });
              }}
            >
              <Input
                className="max-w-xs"
                placeholder={gt`Note (optional)`}
                value={inviteNote}
                onChange={(event) => setInviteNote(event.target.value)}
              />
              <Button type="submit" size="sm" disabled={pending}>
                <T>Create invite</T>
              </Button>
            </form>
            {newInviteCode ? (
              <div className="mb-2 flex items-center gap-2 rounded-md border bg-muted/32 p-2 text-sm">
                <code className="min-w-0 flex-1 truncate font-mono">{newInviteCode}</code>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    void navigator.clipboard?.writeText(newInviteCode);
                    toastManager.add({ type: "success", title: gt`Invite code copied` });
                  }}
                >
                  <CopyIcon />
                  <T>Copy</T>
                </Button>
              </div>
            ) : null}
            {newInviteCode ? (
              <p className="mb-2 text-xs text-muted-foreground">
                <T>The code is shown once and expires in 7 days.</T>
              </p>
            ) : null}
            <ul className="border-t">
              {data.invites.map((invite) => (
                <AccountPageRow key={invite.id} icon={<TicketIcon className="size-4" />}>
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 text-sm">
                      <p className="truncate">{invite.note || gt`Invite`}</p>
                      <p className="text-xs text-muted-foreground">
                        {invite.usedAt ? (
                          <T>Used</T>
                        ) : invite.expiresAt && Date.parse(invite.expiresAt) < data.loadedAt ? (
                          <T>Expired</T>
                        ) : (
                          <T>Unused</T>
                        )}
                      </p>
                    </div>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={gt`Delete invite`}
                      disabled={pending}
                      onClick={() =>
                        void run(() => relayAccountStore.admin.deleteInvite(invite.id))
                      }
                    >
                      <Trash2Icon />
                    </Button>
                  </div>
                </AccountPageRow>
              ))}
            </ul>
          </section>
        </div>
      ) : error ? null : (
        <p className="border-t py-4 text-xs text-muted-foreground" role="status">
          <T>Loading…</T>
        </p>
      )}
    </AccountPage>
  );
}

function RelayAdminUserRow({
  user,
  isSelf,
  pending,
  run,
}: {
  readonly user: RelayAccountUser;
  readonly isSelf: boolean;
  readonly pending: boolean;
  readonly run: (action: () => Promise<unknown>, success?: string) => Promise<void>;
}) {
  const gt = useGT();
  const [resetting, setResetting] = useState(false);
  const [password, setPassword] = useState("");
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const update = (patch: Parameters<typeof relayAccountStore.admin.updateUser>[1]) =>
    run(() => relayAccountStore.admin.updateUser(user.id, patch));

  return (
    <AccountPageRow icon={<UserIcon className="size-4" />}>
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="font-medium">{user.username}</span>
          {user.role === "admin" ? <Badge variant="outline">{gt`Administrator`}</Badge> : null}
          {user.disabled ? <Badge variant="warning">{gt`Disabled`}</Badge> : null}
          {isSelf ? <span className="text-xs text-muted-foreground">{gt`(you)`}</span> : null}
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button
            size="xs"
            variant="outline"
            disabled={pending}
            onClick={() => void update({ role: user.role === "admin" ? "user" : "admin" })}
          >
            {user.role === "admin" ? gt`Make member` : gt`Make administrator`}
          </Button>
          {isSelf ? null : (
            <Button
              size="xs"
              variant="outline"
              disabled={pending}
              onClick={() => void update({ disabled: !user.disabled })}
            >
              {user.disabled ? gt`Enable` : gt`Disable`}
            </Button>
          )}
          <Button
            size="xs"
            variant="outline"
            disabled={pending}
            onClick={() => setResetting(!resetting)}
          >
            <T>Reset password</T>
          </Button>
          {isSelf ? null : confirmingDelete ? (
            <Button
              size="xs"
              variant="destructive"
              disabled={pending}
              onClick={() => void run(() => relayAccountStore.admin.deleteUser(user.id))}
            >
              <T>
                Delete <Var>{user.username}</Var>
              </T>
            </Button>
          ) : (
            <Button
              size="xs"
              variant="ghost"
              disabled={pending}
              onClick={() => setConfirmingDelete(true)}
            >
              <T>Delete</T>
            </Button>
          )}
        </div>
        {resetting ? (
          <form
            className="flex max-w-sm gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void run(
                async () => {
                  await relayAccountStore.admin.updateUser(user.id, { password });
                  setPassword("");
                  setResetting(false);
                },
                gt`Password reset`,
              );
            }}
          >
            <Input
              type="password"
              autoComplete="new-password"
              minLength={8}
              required
              placeholder={gt`New password`}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
            <Button type="submit" size="sm" disabled={pending}>
              <T>Save</T>
            </Button>
          </form>
        ) : null}
      </div>
    </AccountPageRow>
  );
}
