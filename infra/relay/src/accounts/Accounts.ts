// @effect-diagnostics nodeBuiltinImport:off -- scrypt and timingSafeEqual have no Effect equivalent.
import * as NodeCrypto from "node:crypto";

import {
  RelayAccountError,
  type RelayAccountErrorCode,
  type RelayAccountInvite,
  type RelayAccountRole,
  type RelayAccountSession,
  type RelayAccountUser,
  type RelayRegistrationMode,
} from "@t3tools/contracts/relay";
import { and, asc, count, desc, eq, isNull, lt } from "drizzle-orm";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as CloudMintSigner from "../auth/CloudMintSigner.ts";
import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import {
  relayAccountInvites,
  relayAccounts,
  relayAccountSessions,
  relayEnvironmentLinks,
  relaySettings,
} from "../persistence/schema.ts";

export const ACCOUNT_ACCESS_TOKEN_TYP = "nekocode-account+jwt";
export const ACCOUNT_ACCESS_TOKEN_TTL = Duration.minutes(15);
const ACCOUNT_SESSION_TTL = Duration.days(60);
const REGISTRATION_MODE_KEY = "registration_mode";
const DEFAULT_REGISTRATION_MODE: RelayRegistrationMode = "invite";
const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{2,31}$/;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 256;
const SCRYPT_PARAMS = { N: 2 ** 15, r: 8, p: 1, keyLength: 32 } as const;

const AccessTokenClaims = Schema.Struct({
  iss: Schema.String,
  aud: Schema.String,
  sub: Schema.String,
  iat: Schema.Int,
  exp: Schema.Int,
  sid: Schema.String,
});

export class AccountPersistenceError extends Schema.TaggedError<AccountPersistenceError>()(
  "AccountPersistenceError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Account operation '${this.operation}' failed`;
  }
}

export interface AccountPrincipal {
  readonly userId: string;
  readonly role: RelayAccountRole;
}

const fail = (code: RelayAccountErrorCode) => Effect.fail(new RelayAccountError({ code }));

const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
const randomToken = (bytes: number) => NodeCrypto.randomBytes(bytes).toString("base64url");
const randomId = (prefix: string) => `${prefix}_${NodeCrypto.randomBytes(12).toString("hex")}`;

export const hashPassword = (password: string) =>
  Effect.callback<string>((resume) => {
    const salt = NodeCrypto.randomBytes(16);
    const { N, r, p, keyLength } = SCRYPT_PARAMS;
    NodeCrypto.scrypt(
      password,
      salt,
      keyLength,
      { N, r, p, maxmem: 64 * 1024 * 1024 },
      (error, key) =>
        resume(
          error
            ? Effect.die(error)
            : Effect.succeed(
                `scrypt$${N}$${r}$${p}$${salt.toString("base64")}$${key.toString("base64")}`,
              ),
        ),
    );
  });

export const verifyPassword = (password: string, stored: string) =>
  Effect.callback<boolean>((resume) => {
    const [scheme, n, r, p, salt, hash] = stored.split("$");
    if (scheme !== "scrypt" || !n || !r || !p || !salt || !hash) {
      resume(Effect.succeed(false));
      return;
    }
    const expected = Buffer.from(hash, "base64");
    NodeCrypto.scrypt(
      password,
      Buffer.from(salt, "base64"),
      expected.length,
      { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 },
      (error, key) =>
        resume(
          Effect.succeed(
            !error && key.length === expected.length && NodeCrypto.timingSafeEqual(key, expected),
          ),
        ),
    );
  });

export const normalizeUsername = (value: string) => value.trim().toLowerCase();

type AccountRow = typeof relayAccounts.$inferSelect;
type InviteRow = typeof relayAccountInvites.$inferSelect;

const toUser = (row: AccountRow): RelayAccountUser => ({
  id: row.id,
  username: row.username,
  role: row.role,
  disabled: row.disabledAt !== null,
  createdAt: row.createdAt,
});

const toInvite = (row: InviteRow, code?: string): RelayAccountInvite => ({
  id: row.id,
  ...(code === undefined ? {} : { code }),
  note: row.note,
  createdAt: row.createdAt,
  expiresAt: row.expiresAt,
  usedBy: row.usedBy,
  usedAt: row.usedAt,
});

export class Accounts extends Context.Service<
  Accounts,
  {
    readonly registrationMode: Effect.Effect<RelayRegistrationMode, AccountPersistenceError>;
    readonly isInitialized: Effect.Effect<boolean, AccountPersistenceError>;
    readonly register: (input: {
      readonly username: string;
      readonly password: string;
      readonly inviteCode?: string | undefined;
      readonly label?: string | undefined;
    }) => Effect.Effect<RelayAccountSession, RelayAccountError | AccountPersistenceError>;
    readonly login: (input: {
      readonly username: string;
      readonly password: string;
      readonly label?: string | undefined;
    }) => Effect.Effect<RelayAccountSession, RelayAccountError | AccountPersistenceError>;
    readonly refresh: (
      refreshToken: string,
    ) => Effect.Effect<RelayAccountSession, RelayAccountError | AccountPersistenceError>;
    readonly logout: (refreshToken: string) => Effect.Effect<void, AccountPersistenceError>;
    /** Verifies an access token and that its account and session are still live. */
    readonly authenticate: (
      accessToken: string,
    ) => Effect.Effect<AccountPrincipal, RelayAccountError | AccountPersistenceError>;
    readonly getUser: (
      userId: string,
    ) => Effect.Effect<RelayAccountUser, RelayAccountError | AccountPersistenceError>;
    readonly changePassword: (input: {
      readonly userId: string;
      readonly currentPassword: string;
      readonly newPassword: string;
    }) => Effect.Effect<void, RelayAccountError | AccountPersistenceError>;
    readonly requireAdmin: (
      userId: string,
    ) => Effect.Effect<void, RelayAccountError | AccountPersistenceError>;
    readonly listUsers: Effect.Effect<ReadonlyArray<RelayAccountUser>, AccountPersistenceError>;
    readonly updateUser: (input: {
      readonly userId: string;
      readonly role?: RelayAccountRole | undefined;
      readonly disabled?: boolean | undefined;
      readonly password?: string | undefined;
    }) => Effect.Effect<RelayAccountUser, RelayAccountError | AccountPersistenceError>;
    readonly deleteUser: (
      userId: string,
    ) => Effect.Effect<void, RelayAccountError | AccountPersistenceError>;
    readonly listInvites: Effect.Effect<ReadonlyArray<RelayAccountInvite>, AccountPersistenceError>;
    readonly createInvite: (input: {
      readonly createdBy: string;
      readonly note?: string | undefined;
      readonly expiresInHours?: number | undefined;
    }) => Effect.Effect<RelayAccountInvite, AccountPersistenceError>;
    readonly deleteInvite: (inviteId: string) => Effect.Effect<void, AccountPersistenceError>;
    readonly setRegistrationMode: (
      mode: RelayRegistrationMode,
    ) => Effect.Effect<void, AccountPersistenceError>;
  }
>()("t3code-relay/accounts/Accounts") {}

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const config = yield* RelayConfiguration.RelayConfiguration;
  const signer = yield* CloudMintSigner.CloudMintSigner;

  const persist =
    (operation: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.mapError((cause) => new AccountPersistenceError({ operation, cause })));

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const findByUsername = (username: string) =>
    db
      .select()
      .from(relayAccounts)
      .where(eq(relayAccounts.username, username))
      .limit(1)
      .pipe(
        Effect.map((rows) => rows[0]),
        persist("find-account"),
      );

  const findById = (userId: string) =>
    db
      .select()
      .from(relayAccounts)
      .where(eq(relayAccounts.id, userId))
      .limit(1)
      .pipe(
        Effect.map((rows) => rows[0]),
        persist("find-account"),
      );

  const registrationMode = db
    .select({ value: relaySettings.value })
    .from(relaySettings)
    .where(eq(relaySettings.key, REGISTRATION_MODE_KEY))
    .limit(1)
    .pipe(
      Effect.map((rows) => {
        const value = rows[0]?.value;
        return value === "open" || value === "invite" || value === "closed"
          ? value
          : DEFAULT_REGISTRATION_MODE;
      }),
      persist("registration-mode"),
    );

  const accountCount = db
    .select({ value: count() })
    .from(relayAccounts)
    .pipe(
      Effect.map((rows) => rows[0]?.value ?? 0),
      persist("count-accounts"),
    );

  const adminCount = db
    .select({ value: count() })
    .from(relayAccounts)
    .where(and(eq(relayAccounts.role, "admin"), isNull(relayAccounts.disabledAt)))
    .pipe(
      Effect.map((rows) => rows[0]?.value ?? 0),
      persist("count-admins"),
    );

  const validatePassword = (password: string) =>
    password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH
      ? fail("weak_password")
      : Effect.void;

  const issueAccessToken = Effect.fn("Accounts.issueAccessToken")(function* (
    user: AccountRow,
    sessionId: string,
  ) {
    const now = yield* DateTime.now;
    const expires = DateTime.add(now, { minutes: Duration.toMinutes(ACCOUNT_ACCESS_TOKEN_TTL) });
    const token = yield* signer
      .sign({
        typ: ACCOUNT_ACCESS_TOKEN_TYP,
        payload: {
          iss: config.relayIssuer,
          aud: config.relayIssuer,
          sub: user.id,
          sid: sessionId,
          iat: Math.floor(now.epochMilliseconds / 1000),
          exp: Math.floor(expires.epochMilliseconds / 1000),
        },
      })
      .pipe(persist("sign-access-token"));
    return { token, expiresAt: DateTime.formatIso(expires) };
  });

  // Expired sessions are only ever rejected; drop them occasionally so the table stays small.
  const pruneExpiredSessions = nowIso.pipe(
    Effect.flatMap((now) =>
      db.delete(relayAccountSessions).where(lt(relayAccountSessions.expiresAt, now)),
    ),
    Effect.asVoid,
    persist("prune-sessions"),
  );

  const startSession = Effect.fn("Accounts.startSession")(function* (
    user: AccountRow,
    label: string | undefined,
  ) {
    yield* pruneExpiredSessions;
    const now = yield* DateTime.now;
    const refreshToken = randomToken(32);
    const sessionId = randomId("ses");
    yield* db
      .insert(relayAccountSessions)
      .values({
        id: sessionId,
        userId: user.id,
        refreshTokenHash: sha256(refreshToken),
        label: label?.trim().slice(0, 120) || null,
        createdAt: DateTime.formatIso(now),
        lastUsedAt: DateTime.formatIso(now),
        expiresAt: DateTime.formatIso(DateTime.addDuration(now, ACCOUNT_SESSION_TTL)),
      })
      .pipe(persist("insert-session"));
    const access = yield* issueAccessToken(user, sessionId);
    return {
      accessToken: access.token,
      accessTokenExpiresAt: access.expiresAt,
      refreshToken,
      user: toUser(user),
    } satisfies RelayAccountSession;
  });

  const consumeInvite = Effect.fn("Accounts.consumeInvite")(function* (
    code: string,
    userId: string,
  ) {
    const now = yield* nowIso;
    const [invite] = yield* db
      .select()
      .from(relayAccountInvites)
      .where(eq(relayAccountInvites.codeHash, sha256(code.trim())))
      .limit(1)
      .pipe(persist("find-invite"));
    if (
      !invite ||
      invite.usedAt !== null ||
      (invite.expiresAt !== null && invite.expiresAt < now)
    ) {
      return yield* fail("invite_invalid");
    }
    const claimed = yield* db
      .update(relayAccountInvites)
      .set({ usedBy: userId, usedAt: now })
      .where(and(eq(relayAccountInvites.id, invite.id), isNull(relayAccountInvites.usedAt)))
      .returning({ id: relayAccountInvites.id })
      .pipe(persist("claim-invite"));
    if (claimed.length === 0) return yield* fail("invite_invalid");
  });

  const register: Accounts["Service"]["register"] = Effect.fn("Accounts.register")(
    function* (input) {
      const username = normalizeUsername(input.username);
      if (!USERNAME_PATTERN.test(username)) return yield* fail("invalid_username");
      yield* validatePassword(input.password);
      const first = (yield* accountCount) === 0;
      const mode = yield* registrationMode;
      const inviteCode = input.inviteCode?.trim();
      if (!first) {
        if (mode === "closed") return yield* fail("registration_closed");
        if (mode === "invite" && !inviteCode) return yield* fail("invite_required");
      }
      if (yield* findByUsername(username)) return yield* fail("username_taken");

      const userId = randomId("usr");
      if (!first && inviteCode) yield* consumeInvite(inviteCode, userId);

      const now = yield* nowIso;
      const row: AccountRow = {
        id: userId,
        username,
        passwordHash: yield* hashPassword(input.password),
        role: first ? "admin" : "user",
        disabledAt: null,
        createdAt: now,
        updatedAt: now,
      };
      const inserted = yield* db
        .insert(relayAccounts)
        .values(row)
        .onConflictDoNothing()
        .returning({ id: relayAccounts.id })
        .pipe(persist("insert-account"));
      if (inserted.length === 0) return yield* fail("username_taken");
      return yield* startSession(row, input.label);
    },
  );

  const login: Accounts["Service"]["login"] = Effect.fn("Accounts.login")(function* (input) {
    const user = yield* findByUsername(normalizeUsername(input.username));
    // Hash even for an unknown name so timing does not reveal which names exist.
    const ok = yield* verifyPassword(
      input.password,
      user?.passwordHash ?? "scrypt$16384$8$1$AA$AA",
    );
    if (!user || !ok) return yield* fail("invalid_credentials");
    if (user.disabledAt !== null) return yield* fail("account_disabled");
    return yield* startSession(user, input.label);
  });

  const refresh: Accounts["Service"]["refresh"] = Effect.fn("Accounts.refresh")(
    function* (refreshToken) {
      const now = yield* DateTime.now;
      const nowText = DateTime.formatIso(now);
      const [session] = yield* db
        .select()
        .from(relayAccountSessions)
        .where(eq(relayAccountSessions.refreshTokenHash, sha256(refreshToken)))
        .limit(1)
        .pipe(persist("find-session"));
      if (!session || session.expiresAt < nowText) return yield* fail("refresh_invalid");
      const user = yield* findById(session.userId);
      if (!user) return yield* fail("refresh_invalid");
      if (user.disabledAt !== null) return yield* fail("account_disabled");
      // Rotate: the old refresh token stops working the moment a new one is handed out.
      const nextRefreshToken = randomToken(32);
      const rotated = yield* db
        .update(relayAccountSessions)
        .set({
          refreshTokenHash: sha256(nextRefreshToken),
          lastUsedAt: nowText,
          expiresAt: DateTime.formatIso(DateTime.addDuration(now, ACCOUNT_SESSION_TTL)),
        })
        .where(
          and(
            eq(relayAccountSessions.id, session.id),
            eq(relayAccountSessions.refreshTokenHash, session.refreshTokenHash),
          ),
        )
        .returning({ id: relayAccountSessions.id })
        .pipe(persist("rotate-session"));
      if (rotated.length === 0) return yield* fail("refresh_invalid");
      const access = yield* issueAccessToken(user, session.id);
      return {
        accessToken: access.token,
        accessTokenExpiresAt: access.expiresAt,
        refreshToken: nextRefreshToken,
        user: toUser(user),
      };
    },
  );

  const logout: Accounts["Service"]["logout"] = (refreshToken) =>
    db
      .delete(relayAccountSessions)
      .where(eq(relayAccountSessions.refreshTokenHash, sha256(refreshToken)))
      .pipe(Effect.asVoid, persist("delete-session"));

  const authenticate: Accounts["Service"]["authenticate"] = Effect.fn("Accounts.authenticate")(
    function* (accessToken) {
      const claims = yield* signer
        .verify(AccessTokenClaims, {
          token: accessToken,
          typ: ACCOUNT_ACCESS_TOKEN_TYP,
          issuer: config.relayIssuer,
          audience: config.relayIssuer,
          maxTokenAge: ACCOUNT_ACCESS_TOKEN_TTL,
        })
        .pipe(Effect.catch(() => fail("invalid_credentials")));
      const [row] = yield* db
        .select({ role: relayAccounts.role, disabledAt: relayAccounts.disabledAt })
        .from(relayAccounts)
        .innerJoin(relayAccountSessions, eq(relayAccountSessions.userId, relayAccounts.id))
        .where(and(eq(relayAccounts.id, claims.sub), eq(relayAccountSessions.id, claims.sid)))
        .limit(1)
        .pipe(persist("authenticate"));
      if (!row) return yield* fail("invalid_credentials");
      if (row.disabledAt !== null) return yield* fail("account_disabled");
      return { userId: claims.sub, role: row.role };
    },
  );

  const getUser: Accounts["Service"]["getUser"] = Effect.fn("Accounts.getUser")(function* (userId) {
    const user = yield* findById(userId);
    if (!user) return yield* fail("not_found");
    return toUser(user);
  });

  const revokeSessions = (userId: string) =>
    db
      .delete(relayAccountSessions)
      .where(eq(relayAccountSessions.userId, userId))
      .pipe(Effect.asVoid, persist("revoke-sessions"));

  const changePassword: Accounts["Service"]["changePassword"] = Effect.fn(
    "Accounts.changePassword",
  )(function* (input) {
    const user = yield* findById(input.userId);
    if (!user) return yield* fail("not_found");
    if (!(yield* verifyPassword(input.currentPassword, user.passwordHash))) {
      return yield* fail("invalid_credentials");
    }
    yield* validatePassword(input.newPassword);
    yield* db
      .update(relayAccounts)
      .set({ passwordHash: yield* hashPassword(input.newPassword), updatedAt: yield* nowIso })
      .where(eq(relayAccounts.id, user.id))
      .pipe(persist("update-password"));
    // Every session ends, the caller's included; clients sign in again with the new password.
    yield* revokeSessions(user.id);
  });

  const requireAdmin: Accounts["Service"]["requireAdmin"] = Effect.fn("Accounts.requireAdmin")(
    function* (userId) {
      const user = yield* findById(userId);
      if (!user || user.role !== "admin" || user.disabledAt !== null) {
        return yield* fail("forbidden");
      }
    },
  );

  const listUsers = db
    .select()
    .from(relayAccounts)
    .orderBy(asc(relayAccounts.createdAt))
    .pipe(
      Effect.map((rows) => rows.map(toUser)),
      persist("list-accounts"),
    );

  // Demoting, disabling or deleting the last active administrator would lock everyone out.
  const guardLastAdmin = Effect.fn("Accounts.guardLastAdmin")(function* (user: AccountRow) {
    if (user.role === "admin" && user.disabledAt === null && (yield* adminCount) <= 1) {
      return yield* fail("last_admin");
    }
  });

  const updateUser: Accounts["Service"]["updateUser"] = Effect.fn("Accounts.updateUser")(
    function* (input) {
      const user = yield* findById(input.userId);
      if (!user) return yield* fail("not_found");
      if (input.role === "user" || input.disabled === true) yield* guardLastAdmin(user);
      const now = yield* nowIso;
      const patch: Partial<AccountRow> = { updatedAt: now };
      if (input.role !== undefined) patch.role = input.role;
      if (input.disabled !== undefined) patch.disabledAt = input.disabled ? now : null;
      if (input.password !== undefined) {
        yield* validatePassword(input.password);
        patch.passwordHash = yield* hashPassword(input.password);
      }
      const [updated] = yield* db
        .update(relayAccounts)
        .set(patch)
        .where(eq(relayAccounts.id, user.id))
        .returning()
        .pipe(persist("update-account"));
      if (input.disabled === true || input.password !== undefined) yield* revokeSessions(user.id);
      return toUser(updated ?? user);
    },
  );

  const deleteUser: Accounts["Service"]["deleteUser"] = Effect.fn("Accounts.deleteUser")(
    function* (userId) {
      const user = yield* findById(userId);
      if (!user) return yield* fail("not_found");
      yield* guardLastAdmin(user);
      yield* revokeSessions(user.id);
      // Revoking the links stops every environment from minting credentials for this account.
      yield* db
        .update(relayEnvironmentLinks)
        .set({ revokedAt: yield* nowIso })
        .where(
          and(eq(relayEnvironmentLinks.userId, user.id), isNull(relayEnvironmentLinks.revokedAt)),
        )
        .pipe(persist("revoke-links"));
      yield* db
        .delete(relayAccounts)
        .where(eq(relayAccounts.id, user.id))
        .pipe(persist("delete-account"));
    },
  );

  const listInvites = db
    .select()
    .from(relayAccountInvites)
    .orderBy(desc(relayAccountInvites.createdAt))
    .pipe(
      Effect.map((rows) => rows.map((row) => toInvite(row))),
      persist("list-invites"),
    );

  const createInvite: Accounts["Service"]["createInvite"] = Effect.fn("Accounts.createInvite")(
    function* (input) {
      const now = yield* DateTime.now;
      const code = randomToken(12);
      const row: InviteRow = {
        id: randomId("inv"),
        codeHash: sha256(code),
        note: input.note?.trim().slice(0, 200) || null,
        createdBy: input.createdBy,
        createdAt: DateTime.formatIso(now),
        expiresAt:
          input.expiresInHours === undefined
            ? null
            : DateTime.formatIso(DateTime.add(now, { hours: input.expiresInHours })),
        usedBy: null,
        usedAt: null,
      };
      yield* db.insert(relayAccountInvites).values(row).pipe(persist("insert-invite"));
      return toInvite(row, code);
    },
  );

  const deleteInvite: Accounts["Service"]["deleteInvite"] = (inviteId) =>
    db
      .delete(relayAccountInvites)
      .where(eq(relayAccountInvites.id, inviteId))
      .pipe(Effect.asVoid, persist("delete-invite"));

  const setRegistrationMode: Accounts["Service"]["setRegistrationMode"] = (mode) =>
    nowIso.pipe(
      Effect.flatMap((updatedAt) =>
        db
          .insert(relaySettings)
          .values({ key: REGISTRATION_MODE_KEY, value: mode, updatedAt })
          .onConflictDoUpdate({ target: relaySettings.key, set: { value: mode, updatedAt } }),
      ),
      Effect.asVoid,
      persist("set-registration-mode"),
    );

  return Accounts.of({
    registrationMode,
    isInitialized: accountCount.pipe(Effect.map((value) => value > 0)),
    register,
    login,
    refresh,
    logout,
    authenticate,
    getUser,
    changePassword,
    requireAdmin,
    listUsers,
    updateUser,
    deleteUser,
    listInvites,
    createInvite,
    deleteInvite,
    setRegistrationMode,
  });
});

export const layer = Layer.effect(Accounts, make);
