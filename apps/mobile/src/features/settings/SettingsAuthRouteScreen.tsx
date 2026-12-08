import { fetchRelayAccountInfo } from "@t3tools/client-runtime/relay";
import type { RelayAccountInfo } from "@t3tools/contracts/relay";
import { useNavigation } from "@react-navigation/native";
import * as Device from "expo-device";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { RelayAdminPanel } from "../cloud/RelayAdminPanel";
import { relayAccountStore, useRelayAccount } from "../cloud/relayAccount";
import { useRelayAccountErrorMessage } from "../cloud/relayAccountErrors";
import { T3ConnectProfilePage } from "../cloud/T3ConnectProfilePage";
import { ConnectionFormField } from "../connection/ConnectionFormField";

type Page = "account" | "environments" | "admin";

export function SettingsAuthRouteScreen() {
  const account = useRelayAccount();
  const navigation = useNavigation();
  const close = () => navigation.goBack();
  if (account.status === "loading") return <View className="flex-1 bg-sheet" />;
  return account.status === "signedIn" && account.user ? (
    <RelayAccountScreen onClose={close} />
  ) : (
    <RelaySignInScreen onClose={close} />
  );
}

function deviceLabel(): string {
  return (Device.deviceName ?? Device.modelName ?? Platform.OS).slice(0, 120);
}

function RelaySignInScreen(props: { readonly onClose: () => void }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const describeError = useRelayAccountErrorMessage();
  const account = useRelayAccount();
  const [relayUrl, setRelayUrl] = useState(account.relayUrl ?? "");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [registering, setRegistering] = useState(false);
  const [info, setInfo] = useState<{
    readonly url: string;
    readonly info: RelayAccountInfo;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const relayInfo = info?.url === relayUrl.trim() ? info.info : null;
  const firstAccount = relayInfo?.initialized === false;
  const register = firstAccount || registering;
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
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      const input = {
        relayUrl: relayUrl.trim(),
        username: username.trim(),
        password,
        label: deviceLabel(),
      };
      if (register) {
        await relayAccountStore.register({
          ...input,
          ...(inviteCode.trim() ? { inviteCode: inviteCode.trim() } : {}),
        });
      } else {
        await relayAccountStore.login(input);
      }
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setPending(false);
    }
  };

  const title = register ? gt`Create account` : gt`Sign in`;
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={title}
        subtitle="Neko Connect"
        onClose={props.onClose}
        confirm={{
          label: title,
          onPress: () => void submit(),
          loading: pending,
          disabled: !relayUrl.trim() || !username.trim() || !password,
        }}
      />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <Text className="text-sm leading-normal text-foreground-muted">
          {firstAccount
            ? gt`This relay has no accounts yet. The first account becomes its administrator.`
            : gt`Use the account on the relay you or your team deployed.`}
        </Text>
        <ConnectionFormField
          label={gt`Relay address`}
          placeholder="https://relay.example.com"
          keyboardType="url"
          autoCapitalize="none"
          autoCorrect={false}
          textContentType="URL"
          value={relayUrl}
          onChangeText={setRelayUrl}
          onBlur={() => void checkRelay()}
        />
        <ConnectionFormField
          label={gt`Username`}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="username"
          textContentType="username"
          value={username}
          onChangeText={setUsername}
        />
        <ConnectionFormField
          label={gt`Password`}
          secureTextEntry
          autoCapitalize="none"
          autoComplete={register ? "new-password" : "current-password"}
          textContentType={register ? "newPassword" : "password"}
          value={password}
          onChangeText={setPassword}
          returnKeyType="go"
          onSubmitEditing={() => void submit()}
        />
        {register && needsInvite ? (
          <ConnectionFormField
            label={gt`Invite code`}
            autoCapitalize="none"
            autoCorrect={false}
            value={inviteCode}
            onChangeText={setInviteCode}
          />
        ) : null}
        {error ? (
          <Text accessibilityLiveRegion="polite" className="text-sm text-danger-foreground">
            {error}
          </Text>
        ) : null}
        <Button
          label={title}
          tone="contrast"
          fullWidth
          loading={pending}
          disabled={!relayUrl.trim() || !username.trim() || !password}
          onPress={() => void submit()}
        />
        {!firstAccount && canRegister ? (
          <Button
            label={register ? gt`I have an account` : gt`Create an account`}
            tone="text"
            fullWidth
            onPress={() => {
              setRegistering(!register);
              setError(null);
              void checkRelay();
            }}
          />
        ) : null}
      </ScrollView>
    </View>
  );
}

function RelayAccountScreen(props: { readonly onClose: () => void }) {
  const gt = useGT();
  const account = useRelayAccount();
  const [page, setPage] = useState<Page>("account");
  const isAdmin = account.user?.role === "admin";
  const current = page === "admin" && !isAdmin ? "account" : page;
  const back = () => setPage("account");

  if (current === "environments") {
    return (
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader title={gt`Environments`} onCancel={back} />
        <T3ConnectProfilePage />
      </View>
    );
  }
  if (current === "admin") {
    return (
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader title={gt`Administration`} onCancel={back} />
        <RelayAdminPanel />
      </View>
    );
  }
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title="Neko Connect" onClose={props.onClose} />
      <RelayAccountOverview onOpen={setPage} onSignedOut={props.onClose} />
    </View>
  );
}

function RelayAccountOverview(props: {
  readonly onOpen: (page: Page) => void;
  readonly onSignedOut: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const account = useRelayAccount();
  const describeError = useRelayAccountErrorMessage();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [passwordMessage, setPasswordMessage] = useState<{
    readonly tone: "error" | "success";
    readonly text: string;
  } | null>(null);
  const [pending, setPending] = useState(false);
  const user = account.user;
  if (!user) return null;
  const relayHost = account.relayUrl ? new URL(account.relayUrl).host : "";

  const changePassword = async () => {
    setPending(true);
    setPasswordMessage(null);
    try {
      await relayAccountStore.changePassword({ currentPassword, newPassword });
      setCurrentPassword("");
      setNewPassword("");
      setPasswordMessage({ tone: "success", text: gt`Password changed.` });
    } catch (cause) {
      setPasswordMessage({ tone: "error", text: describeError(cause) });
    } finally {
      setPending(false);
    }
  };

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      automaticallyAdjustKeyboardInsets
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="gap-6 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
    >
      <View className="gap-1 px-1">
        <Text className="font-t3-bold text-xl text-foreground">{user.username}</Text>
        <Text className="text-sm text-foreground-muted">
          {user.role === "admin"
            ? gt`Administrator on ${{ relay: relayHost }}`
            : gt`Member on ${{ relay: relayHost }}`}
        </Text>
      </View>

      <ListSection>
        <ListRow
          icon="server.rack"
          label={gt`Environments`}
          description={gt`Machines registered to this account`}
          onPress={() => props.onOpen("environments")}
        />
        {user.role === "admin" ? (
          <ListRow
            icon="person.2"
            label={gt`Administration`}
            description={gt`Users, invites, and registration`}
            onPress={() => props.onOpen("admin")}
          />
        ) : null}
      </ListSection>

      <View className="gap-3">
        <Text className="px-1 text-sm font-t3-medium text-foreground-muted">
          {gt`Change password`}
        </Text>
        <ConnectionFormField
          label={gt`Current password`}
          secureTextEntry
          autoCapitalize="none"
          autoComplete="current-password"
          textContentType="password"
          value={currentPassword}
          onChangeText={setCurrentPassword}
        />
        <ConnectionFormField
          label={gt`New password`}
          secureTextEntry
          autoCapitalize="none"
          autoComplete="new-password"
          textContentType="newPassword"
          value={newPassword}
          onChangeText={setNewPassword}
        />
        {passwordMessage ? (
          <Text
            accessibilityLiveRegion="polite"
            className={
              passwordMessage.tone === "error"
                ? "text-sm text-danger-foreground"
                : "text-sm text-foreground-muted"
            }
          >
            {passwordMessage.text}
          </Text>
        ) : null}
        <Button
          label={gt`Change password`}
          loading={pending}
          disabled={!currentPassword || newPassword.length < 8}
          onPress={() => void changePassword()}
        />
        <Text className="px-1 text-xs text-foreground-muted">
          {gt`Changing your password signs out your other devices.`}
        </Text>
      </View>

      <ListSection>
        <ListActionRow
          icon="arrow.right.circle"
          label={gt`Sign out`}
          tone="danger"
          onPress={() => {
            void relayAccountStore.signOut();
            props.onSignedOut();
          }}
        />
      </ListSection>
    </ScrollView>
  );
}
