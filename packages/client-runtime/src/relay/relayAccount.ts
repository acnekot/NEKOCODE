// @effect-diagnostics globalFetch:off extendsNativeError:off - Promise API for React and RN sign-in screens, outside an Effect runtime.
import type {
  RelayAccountErrorCode,
  RelayAccountInfo,
  RelayAccountInvite,
  RelayAccountRole,
  RelayAccountSession,
  RelayAccountUser,
  RelayRegistrationMode,
} from "@t3tools/contracts/relay";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";

/** Refresh this long before the access token expires, so a request never carries a stale one. */
const ACCESS_TOKEN_REFRESH_SKEW_MS = 60_000;

/** Where a platform keeps the signed-in relay account between launches. */
export interface RelayAccountStorage {
  readonly load: () => Promise<string | null>;
  readonly save: (value: string) => Promise<void>;
  readonly clear: () => Promise<void>;
}

interface StoredAccount {
  readonly relayUrl: string;
  readonly session: RelayAccountSession | null;
}

export type RelayAccountStatus = "loading" | "signedOut" | "signedIn";

export interface RelayAccountSnapshot {
  readonly status: RelayAccountStatus;
  /** The relay last signed in to, kept after sign-out so the form can offer it again. */
  readonly relayUrl: string | null;
  readonly user: RelayAccountUser | null;
}

export class RelayAccountRequestError extends Error {
  readonly code: RelayAccountErrorCode | "invalid_relay_url" | "network" | "unexpected";
  readonly status: number;

  constructor(code: RelayAccountRequestError["code"], status: number, detail?: string) {
    super(detail ?? code);
    this.name = "RelayAccountRequestError";
    this.code = code;
    this.status = status;
  }
}

const ACCOUNT_ERROR_CODES: ReadonlySet<string> = new Set<RelayAccountErrorCode>([
  "invalid_credentials",
  "invalid_username",
  "weak_password",
  "username_taken",
  "registration_closed",
  "invite_required",
  "invite_invalid",
  "account_disabled",
  "refresh_invalid",
  "forbidden",
  "not_found",
  "last_admin",
]);

async function relayRequest<A>(
  relayUrl: string,
  method: "GET" | "POST" | "DELETE",
  path: string,
  options: { readonly body?: unknown; readonly accessToken?: string } = {},
): Promise<A> {
  let response: Response;
  try {
    response = await fetch(`${relayUrl}${path}`, {
      method,
      headers: {
        accept: "application/json",
        ...(options.body === undefined ? {} : { "content-type": "application/json" }),
        ...(options.accessToken ? { authorization: `Bearer ${options.accessToken}` } : {}),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
  } catch (cause) {
    throw new RelayAccountRequestError(
      "network",
      0,
      cause instanceof Error ? cause.message : undefined,
    );
  }
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!response.ok) {
    const code = (body as { code?: unknown } | null)?.code;
    if (typeof code === "string" && ACCOUNT_ERROR_CODES.has(code)) {
      throw new RelayAccountRequestError(code as RelayAccountErrorCode, response.status);
    }
    if (response.status === 401) {
      throw new RelayAccountRequestError("invalid_credentials", response.status);
    }
    throw new RelayAccountRequestError("unexpected", response.status, `HTTP ${response.status}`);
  }
  return body as A;
}

function requireRelayUrl(value: string): string {
  const relayUrl = normalizeSecureRelayUrl(value);
  if (relayUrl === null) throw new RelayAccountRequestError("invalid_relay_url", 0);
  return relayUrl;
}

/** Reads a relay's public account settings, before anyone signs in. */
export function fetchRelayAccountInfo(relayUrlInput: string): Promise<RelayAccountInfo> {
  return relayRequest<RelayAccountInfo>(requireRelayUrl(relayUrlInput), "GET", "/v1/accounts/info");
}

export interface RelayAccountAdmin {
  readonly listUsers: () => Promise<ReadonlyArray<RelayAccountUser>>;
  readonly updateUser: (
    userId: string,
    patch: {
      readonly role?: RelayAccountRole;
      readonly disabled?: boolean;
      readonly password?: string;
    },
  ) => Promise<RelayAccountUser>;
  readonly deleteUser: (userId: string) => Promise<void>;
  readonly listInvites: () => Promise<ReadonlyArray<RelayAccountInvite>>;
  readonly createInvite: (input: {
    readonly note?: string;
    readonly expiresInHours?: number;
  }) => Promise<RelayAccountInvite>;
  readonly deleteInvite: (inviteId: string) => Promise<void>;
  readonly setRegistrationMode: (mode: RelayRegistrationMode) => Promise<RelayAccountInfo>;
}

/**
 * The signed-in relay account. Its `addListener` matches the account source the
 * cloud account service observes, so it drives the same activation and cleanup
 * that followed sign-in and sign-out before.
 */
export interface RelayAccountStore {
  readonly load: () => Promise<void>;
  readonly getSnapshot: () => RelayAccountSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly addListener: (
    listener: (resources: {
      readonly client: { readonly id: string } | null;
      readonly user: { readonly id: string } | null | undefined;
    }) => void,
  ) => () => void;
  readonly getRelayUrl: () => string | null;
  /** A current access token, refreshed when it is close to expiring; null when signed out. */
  readonly getAccessToken: () => Promise<string | null>;
  readonly login: (input: {
    readonly relayUrl: string;
    readonly username: string;
    readonly password: string;
    readonly label?: string;
  }) => Promise<RelayAccountUser>;
  readonly register: (input: {
    readonly relayUrl: string;
    readonly username: string;
    readonly password: string;
    readonly inviteCode?: string;
    readonly label?: string;
  }) => Promise<RelayAccountUser>;
  readonly signOut: () => Promise<void>;
  readonly changePassword: (input: {
    readonly currentPassword: string;
    readonly newPassword: string;
  }) => Promise<void>;
  readonly admin: RelayAccountAdmin;
}

export function createRelayAccountStore(options: {
  readonly storage: RelayAccountStorage;
  readonly now?: () => number;
}): RelayAccountStore {
  const now = options.now ?? Date.now;
  let status: RelayAccountStatus = "loading";
  let stored: StoredAccount | null = null;
  let snapshot: RelayAccountSnapshot = { status, relayUrl: null, user: null };
  let pendingRefresh: Promise<string | null> | null = null;
  let loading: Promise<void> | null = null;
  const subscribers = new Set<() => void>();
  const accountListeners = new Set<Parameters<RelayAccountStore["addListener"]>[0]>();

  const emitAccount = (listener: Parameters<RelayAccountStore["addListener"]>[0]) => {
    if (status === "loading") return;
    const userId = stored?.session?.user.id ?? null;
    // The relay answered (or the user signed out here), so a missing user is a confirmed sign-out.
    listener({ client: { id: "relay" }, user: userId === null ? null : { id: userId } });
  };

  const publish = () => {
    snapshot = {
      status,
      relayUrl: stored?.relayUrl ?? null,
      user: stored?.session?.user ?? null,
    };
    for (const subscriber of subscribers) subscriber();
    for (const listener of accountListeners) emitAccount(listener);
  };

  const persist = async (next: StoredAccount | null) => {
    stored = next;
    status = next?.session ? "signedIn" : "signedOut";
    if (next) await options.storage.save(JSON.stringify(next));
    else await options.storage.clear();
    publish();
  };

  const signInWith = async (relayUrl: string, session: RelayAccountSession) => {
    await persist({ relayUrl, session });
    return session.user;
  };

  const dropSession = async () => {
    const relayUrl = stored?.relayUrl;
    await persist(relayUrl ? { relayUrl, session: null } : null);
  };

  const refresh = async (): Promise<string | null> => {
    const current = stored;
    if (!current?.session) return null;
    try {
      const session = await relayRequest<RelayAccountSession>(
        current.relayUrl,
        "POST",
        "/v1/accounts/refresh",
        { body: { refreshToken: current.session.refreshToken } },
      );
      // Another sign-in or sign-out while refreshing wins over this result.
      if (stored !== current) return stored?.session?.accessToken ?? null;
      await persist({ relayUrl: current.relayUrl, session });
      return session.accessToken;
    } catch (error) {
      if (
        error instanceof RelayAccountRequestError &&
        (error.code === "refresh_invalid" || error.code === "account_disabled")
      ) {
        if (stored === current) await dropSession();
        return null;
      }
      throw error;
    }
  };

  const getAccessToken = async (): Promise<string | null> => {
    if (loading) await loading;
    const session = stored?.session;
    if (!session) return null;
    const expiresAt = Date.parse(session.accessTokenExpiresAt);
    if (Number.isFinite(expiresAt) && expiresAt - now() > ACCESS_TOKEN_REFRESH_SKEW_MS) {
      return session.accessToken;
    }
    pendingRefresh ??= refresh().finally(() => {
      pendingRefresh = null;
    });
    return await pendingRefresh;
  };

  const authorized = async <A>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<A> => {
    const relayUrl = stored?.relayUrl;
    const accessToken = await getAccessToken();
    if (!relayUrl || !accessToken) throw new RelayAccountRequestError("invalid_credentials", 401);
    return relayRequest<A>(relayUrl, method, path, {
      accessToken,
      ...(body === undefined ? {} : { body }),
    });
  };

  return {
    load: () => {
      loading ??= (async () => {
        try {
          const raw = await options.storage.load();
          const parsed = raw ? (JSON.parse(raw) as StoredAccount) : null;
          stored =
            parsed &&
            typeof parsed.relayUrl === "string" &&
            normalizeSecureRelayUrl(parsed.relayUrl)
              ? parsed
              : null;
        } catch {
          stored = null;
        }
        status = stored?.session ? "signedIn" : "signedOut";
        publish();
      })();
      return loading;
    },
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    addListener: (listener) => {
      accountListeners.add(listener);
      emitAccount(listener);
      return () => accountListeners.delete(listener);
    },
    getRelayUrl: () => stored?.relayUrl ?? null,
    getAccessToken,
    login: async (input) => {
      const relayUrl = requireRelayUrl(input.relayUrl);
      const session = await relayRequest<RelayAccountSession>(
        relayUrl,
        "POST",
        "/v1/accounts/login",
        {
          body: {
            username: input.username,
            password: input.password,
            ...(input.label ? { label: input.label } : {}),
          },
        },
      );
      return signInWith(relayUrl, session);
    },
    register: async (input) => {
      const relayUrl = requireRelayUrl(input.relayUrl);
      const session = await relayRequest<RelayAccountSession>(
        relayUrl,
        "POST",
        "/v1/accounts/register",
        {
          body: {
            username: input.username,
            password: input.password,
            ...(input.inviteCode?.trim() ? { inviteCode: input.inviteCode.trim() } : {}),
            ...(input.label ? { label: input.label } : {}),
          },
        },
      );
      return signInWith(relayUrl, session);
    },
    signOut: async () => {
      const current = stored;
      await dropSession();
      if (current?.session) {
        // Best effort: the local session is already gone, so a failed revoke only leaves a dead token.
        await relayRequest(current.relayUrl, "POST", "/v1/accounts/logout", {
          body: { refreshToken: current.session.refreshToken },
        }).catch(() => undefined);
      }
    },
    changePassword: async (input) => {
      const current = stored;
      await authorized("POST", "/v1/accounts/me/password", input);
      // The relay ended every session, so trade the new password for a fresh one here.
      if (current?.session) {
        const session = await relayRequest<RelayAccountSession>(
          current.relayUrl,
          "POST",
          "/v1/accounts/login",
          { body: { username: current.session.user.username, password: input.newPassword } },
        );
        await signInWith(current.relayUrl, session);
      }
    },
    admin: {
      listUsers: async () =>
        (await authorized<{ users: ReadonlyArray<RelayAccountUser> }>("GET", "/v1/admin/users"))
          .users,
      updateUser: (userId, patch) =>
        authorized<RelayAccountUser>(
          "POST",
          `/v1/admin/users/${encodeURIComponent(userId)}`,
          patch,
        ),
      deleteUser: async (userId) => {
        await authorized("DELETE", `/v1/admin/users/${encodeURIComponent(userId)}`);
      },
      listInvites: async () =>
        (
          await authorized<{ invites: ReadonlyArray<RelayAccountInvite> }>(
            "GET",
            "/v1/admin/invites",
          )
        ).invites,
      createInvite: (input) => authorized<RelayAccountInvite>("POST", "/v1/admin/invites", input),
      deleteInvite: async (inviteId) => {
        await authorized("DELETE", `/v1/admin/invites/${encodeURIComponent(inviteId)}`);
      },
      setRegistrationMode: (mode) =>
        authorized<RelayAccountInfo>("POST", "/v1/admin/registration", { mode }),
    },
  };
}
