import { fetchRelayAccountInfo } from "@t3tools/client-runtime/relay";
import type {
  RelayAccountInvite,
  RelayAccountUser,
  RelayRegistrationMode,
} from "@t3tools/contracts/relay";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { ConnectionFormField } from "../connection/ConnectionFormField";
import { relayAccountStore, useRelayAccount } from "./relayAccount";
import { useRelayAccountErrorMessage } from "./relayAccountErrors";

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

const REGISTRATION_MODES: ReadonlyArray<RelayRegistrationMode> = ["open", "invite", "closed"];

export function RelayAdminPanel() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const account = useRelayAccount();
  const describeError = useRelayAccountErrorMessage();
  const [data, setData] = useState<AdminData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [inviteNote, setInviteNote] = useState("");
  const [newInviteCode, setNewInviteCode] = useState<string | null>(null);
  const relayUrl = account.relayUrl;

  const run = async (action: () => Promise<unknown>) => {
    if (!relayUrl) return;
    setPending(true);
    setError(null);
    try {
      await action();
      setData(await loadAdminData(relayUrl));
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setPending(false);
    }
  };

  const reportLoadError = useEffectEvent((cause: unknown) => setError(describeError(cause)));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the relay's accounts when the panel opens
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

  const openUserActions = (user: RelayAccountUser) => {
    const isSelf = user.id === account.user?.id;
    Dialog.alert(user.username, undefined, [
      {
        text: user.role === "admin" ? gt`Make member` : gt`Make administrator`,
        onPress: () =>
          void run(() =>
            relayAccountStore.admin.updateUser(user.id, {
              role: user.role === "admin" ? "user" : "admin",
            }),
          ),
      },
      ...(isSelf
        ? []
        : [
            {
              text: user.disabled ? gt`Enable` : gt`Disable`,
              onPress: () =>
                void run(() =>
                  relayAccountStore.admin.updateUser(user.id, { disabled: !user.disabled }),
                ),
            },
            {
              text: gt`Delete`,
              style: "destructive" as const,
              onPress: () =>
                Dialog.confirm({
                  title: gt`Delete ${{ username: user.username }}?`,
                  message: gt`The account is signed out everywhere and its environments are removed.`,
                  confirmText: gt`Delete`,
                  destructive: true,
                  onConfirm: () => void run(() => relayAccountStore.admin.deleteUser(user.id)),
                }),
            },
          ]),
      { text: gt`Cancel`, style: "cancel" },
    ]);
  };

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      automaticallyAdjustKeyboardInsets
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="gap-6 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
    >
      {error ? (
        <Text accessibilityLiveRegion="polite" className="px-1 text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      {data === null ? (
        error ? null : (
          <Text className="px-1 text-sm text-foreground-muted">{gt`Loading…`}</Text>
        )
      ) : (
        <>
          <ListSection title={gt`Registration`}>
            {REGISTRATION_MODES.map((mode) => (
              <ListChoiceRow
                key={mode}
                label={registrationLabels[mode]}
                selected={data.registrationMode === mode}
                disabled={pending}
                onPress={() => void run(() => relayAccountStore.admin.setRegistrationMode(mode))}
              />
            ))}
          </ListSection>

          <ListSection
            title={gt`Users`}
            footer={gt`Disabling or deleting an account signs it out everywhere.`}
          >
            {data.users.map((user) => (
              <ListActionRow
                key={user.id}
                icon="person.crop.circle"
                label={user.username}
                description={[
                  user.role === "admin" ? gt`Administrator` : gt`Member`,
                  user.disabled ? gt`Disabled` : null,
                  user.id === account.user?.id ? gt`You` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
                disabled={pending}
                onPress={() => openUserActions(user)}
              />
            ))}
          </ListSection>

          <View className="gap-3">
            <Text className="px-1 text-sm font-t3-medium text-foreground-muted">{gt`Invites`}</Text>
            <ConnectionFormField
              label={gt`Note (optional)`}
              value={inviteNote}
              onChangeText={setInviteNote}
            />
            <Button
              label={gt`Create invite`}
              loading={pending}
              onPress={() =>
                void run(async () => {
                  const invite = await relayAccountStore.admin.createInvite({
                    ...(inviteNote.trim() ? { note: inviteNote.trim() } : {}),
                    expiresInHours: 24 * 7,
                  });
                  setNewInviteCode(invite.code ?? null);
                  setInviteNote("");
                })
              }
            />
            {newInviteCode ? (
              <ListSection footer={gt`The code is shown once and expires in 7 days.`}>
                <ListActionRow
                  icon="doc.on.doc"
                  label={newInviteCode}
                  description={gt`Tap to copy`}
                  onPress={() => copyTextWithHaptic(newInviteCode, { target: "invite code" })}
                />
              </ListSection>
            ) : null}
          </View>

          {data.invites.length > 0 ? (
            <ListSection>
              {data.invites.map((invite) => (
                <ListActionRow
                  key={invite.id}
                  icon="person.badge.plus"
                  label={invite.note || gt`Invite`}
                  description={
                    invite.usedAt
                      ? gt`Used`
                      : invite.expiresAt && Date.parse(invite.expiresAt) < data.loadedAt
                        ? gt`Expired`
                        : gt`Unused · tap to delete`
                  }
                  disabled={pending}
                  onPress={() =>
                    Dialog.confirm({
                      title: gt`Delete invite?`,
                      message: gt`Its code stops working.`,
                      confirmText: gt`Delete`,
                      destructive: true,
                      onConfirm: () =>
                        void run(() => relayAccountStore.admin.deleteInvite(invite.id)),
                    })
                  }
                />
              ))}
            </ListSection>
          ) : null}
        </>
      )}
    </ScrollView>
  );
}
