import { RelayAccountErrorCode, RelayAccountSession } from "@t3tools/contracts/relay";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

// A new name: credentials from the hosted identity provider cannot sign in to a self-hosted relay.
const CLOUD_CLI_SESSION_SECRET = "relay-account-cli-session";
const CLOUD_CLI_REFRESH_EARLY_MS = Duration.toMillis(Duration.minutes(1));
// A stalled request holds the semaphore and blocks all credential calls.
const RELAY_ACCOUNT_REQUEST_TIMEOUT = Duration.seconds(10);

const PersistedToken = Schema.Struct({
  relayUrl: Schema.String,
  accessToken: Schema.String,
  refreshToken: Schema.String,
  expiresAtEpochMs: Schema.Number,
  userId: Schema.String,
  identity: Schema.String,
});
export type PersistedToken = typeof PersistedToken.Type;

const PersistedTokenJson = Schema.fromJsonString(PersistedToken);
const decodePersistedToken = Schema.decodeUnknownEffect(PersistedTokenJson);
const encodePersistedToken = Schema.encodeEffect(PersistedTokenJson);

const RelayAccountErrorBody = Schema.Struct({ code: RelayAccountErrorCode });
const decodeRelayAccountErrorBody = Schema.decodeUnknownOption(RelayAccountErrorBody);

export class CloudCliCredentialRemovalError extends Schema.TaggedError<CloudCliCredentialRemovalError>()(
  "CloudCliCredentialRemovalError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not remove the stored Neko Connect CLI credential.";
  }
}

export class CloudCliCredentialRefreshError extends Schema.TaggedError<CloudCliCredentialRefreshError>()(
  "CloudCliCredentialRefreshError",
  {
    cause: Schema.Defect(),
    status: Schema.optional(Schema.Number),
    accountErrorCode: Schema.optional(RelayAccountErrorCode),
  },
) {
  /** The relay rejected the session itself, so only signing in again helps. */
  get requiresLogin(): boolean {
    return this.accountErrorCode !== undefined || this.status === 401;
  }

  override get message(): string {
    return this.requiresLogin
      ? `The Neko Connect sign-in is no longer valid${
          this.accountErrorCode === undefined ? "" : ` (${this.accountErrorCode})`
        }. Run \`t3 connect login\` to sign in again.`
      : "Could not refresh the Neko Connect CLI credential.";
  }
}

export const isCloudCliCredentialRefreshError = Schema.is(CloudCliCredentialRefreshError);

export class CloudCliCredentialReadError extends Schema.TaggedError<CloudCliCredentialReadError>()(
  "CloudCliCredentialReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read the stored Neko Connect CLI credential.";
  }
}

export class CloudCliAuthorizationError extends Schema.TaggedError<CloudCliAuthorizationError>()(
  "CloudCliAuthorizationError",
  {
    cause: Schema.Defect(),
    accountErrorCode: Schema.optional(RelayAccountErrorCode),
  },
) {
  override get message(): string {
    switch (this.accountErrorCode) {
      case "invalid_credentials":
        return "Wrong username or password.";
      case "invalid_username":
        return "Usernames are 3–32 lowercase letters, digits, dots, dashes, or underscores.";
      case "weak_password":
        return "Use a password of at least 8 characters.";
      case "username_taken":
        return "That username is taken.";
      case "registration_closed":
        return "This relay is not accepting new accounts.";
      case "invite_required":
        return "This relay needs an invite code to register. Pass it with --invite.";
      case "invite_invalid":
        return "That invite code is invalid, used, or expired.";
      case "account_disabled":
        return "This account has been disabled by an administrator.";
      case undefined:
        return "Could not sign in to the Neko Connect relay.";
      default:
        return `The relay refused the sign-in (${this.accountErrorCode}).`;
    }
  }
}

export class CloudCliRelayUrlError extends Schema.TaggedError<CloudCliRelayUrlError>()(
  "CloudCliRelayUrlError",
  { relayUrl: Schema.String },
) {
  override get message(): string {
    return `"${this.relayUrl}" is not a relay address. Use its https:// URL.`;
  }
}

export const CloudCliTokenManagerError = Schema.Union([
  CloudCliCredentialRemovalError,
  CloudCliCredentialRefreshError,
  CloudCliCredentialReadError,
  CloudCliAuthorizationError,
  CloudCliRelayUrlError,
]);
export type CloudCliTokenManagerError = typeof CloudCliTokenManagerError.Type;
const isCloudCliTokenManagerError = Schema.is(CloudCliTokenManagerError);

export interface CloudCliLoginInput {
  readonly relayUrl: string;
  readonly username: string;
  readonly password: string;
  /** Creates the account instead of signing in to an existing one. */
  readonly register?: { readonly inviteCode?: string };
  readonly label?: string;
}

export class CloudCliTokenManager extends Context.Service<
  CloudCliTokenManager,
  {
    /** The stored session, refreshed when its access token is about to expire. */
    readonly getExisting: Effect.Effect<Option.Option<PersistedToken>, CloudCliTokenManagerError>;
    /** The stored session as it is, without contacting the relay. */
    readonly peek: Effect.Effect<Option.Option<PersistedToken>, CloudCliTokenManagerError>;
    readonly hasCredential: Effect.Effect<boolean, CloudCliTokenManagerError>;
    readonly login: (
      input: CloudCliLoginInput,
    ) => Effect.Effect<PersistedToken, CloudCliTokenManagerError>;
    /** Forgets the session locally and, best effort, revokes it on the relay. */
    readonly clear: Effect.Effect<void, CloudCliTokenManagerError>;
  }
>()("t3/cloud/CliTokenManager/CloudCliTokenManager") {}

function stringToBytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function bytesToString(value: Uint8Array): string {
  return new TextDecoder().decode(value);
}

const sessionToToken = (relayUrl: string, session: RelayAccountSession): PersistedToken => ({
  relayUrl,
  accessToken: session.accessToken,
  refreshToken: session.refreshToken,
  expiresAtEpochMs: Date.parse(session.accessTokenExpiresAt),
  userId: session.user.id,
  identity: session.user.username,
});

/** Posts to a relay account endpoint; a 4xx carries the relay's account error code when it sent one. */
const postAccountRequest = Effect.fn("cloud.cli_token.post_account_request")(function* (
  url: string,
  body: Record<string, string>,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const response = yield* HttpClientRequest.post(url).pipe(
    HttpClientRequest.bodyJsonUnsafe(body),
    httpClient.execute,
    Effect.timeout(RELAY_ACCOUNT_REQUEST_TIMEOUT),
  );
  if (response.status >= 200 && response.status < 300) {
    return { _tag: "Ok", response } as const;
  }
  const errorBody = yield* response.json.pipe(Effect.orElseSucceed(() => null));
  const code = decodeRelayAccountErrorBody(errorBody);
  return {
    _tag: "Rejected",
    status: response.status,
    code: Option.getOrUndefined(Option.map(code, (value) => value.code)),
  } as const;
});

const readSession = (response: HttpClientResponse.HttpClientResponse) =>
  HttpClientResponse.schemaBodyJson(RelayAccountSession)(response);

/** @public */
export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const semaphore = yield* Semaphore.make(1);

  const persist = Effect.fn("cloud.cli_token.persist")(function* (token: PersistedToken) {
    const encoded = yield* encodePersistedToken(token);
    yield* secrets.set(CLOUD_CLI_SESSION_SECRET, stringToBytes(encoded));
    return token;
  });

  const read = Effect.fn("cloud.cli_token.read")(function* () {
    const encoded = yield* secrets.get(CLOUD_CLI_SESSION_SECRET);
    if (Option.isNone(encoded)) return Option.none<PersistedToken>();
    return Option.some(yield* decodePersistedToken(bytesToString(encoded.value)));
  });

  const refresh = Effect.fn("cloud.cli_token.refresh")(function* (token: PersistedToken) {
    const result = yield* postAccountRequest(`${token.relayUrl}/v1/accounts/refresh`, {
      refreshToken: token.refreshToken,
    });
    if (result._tag === "Rejected") {
      return yield* new CloudCliCredentialRefreshError({
        cause: `HTTP ${result.status}`,
        status: result.status,
        ...(result.code === undefined ? {} : { accountErrorCode: result.code }),
      });
    }
    return sessionToToken(token.relayUrl, yield* readSession(result.response));
  });

  const getExistingNoLock = Effect.fn("cloud.cli_token.get_existing_no_lock")(function* () {
    const token = yield* read();
    if (Option.isNone(token)) return token;
    const now = yield* Clock.currentTimeMillis;
    if (token.value.expiresAtEpochMs - CLOUD_CLI_REFRESH_EARLY_MS > now) {
      return token;
    }
    // The relay rotates the refresh token, so keep the lock through persistence.
    return Option.some(
      yield* refresh(token.value).pipe(Effect.flatMap(persist), Effect.uninterruptible),
    );
  });

  const getExisting = semaphore.withPermits(1)(
    getExistingNoLock().pipe(
      Effect.mapError((cause) =>
        isCloudCliCredentialRefreshError(cause)
          ? cause
          : new CloudCliCredentialRefreshError({ cause }),
      ),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    ),
  );

  const peek = semaphore.withPermits(1)(
    read().pipe(Effect.mapError((cause) => new CloudCliCredentialReadError({ cause }))),
  );

  const hasCredential = peek.pipe(Effect.map(Option.isSome));

  const login = Effect.fn("cloud.cli_token.login")(
    function* (input: CloudCliLoginInput) {
      const relayUrl = normalizeSecureRelayUrl(input.relayUrl.trim());
      if (relayUrl === null) {
        return yield* new CloudCliRelayUrlError({ relayUrl: input.relayUrl });
      }
      const body: Record<string, string> = {
        username: input.username.trim(),
        password: input.password,
        ...(input.label ? { label: input.label } : {}),
        ...(input.register?.inviteCode ? { inviteCode: input.register.inviteCode.trim() } : {}),
      };
      const token = yield* semaphore.withPermits(1)(
        Effect.gen(function* () {
          const result = yield* postAccountRequest(
            `${relayUrl}/v1/accounts/${input.register ? "register" : "login"}`,
            body,
          );
          if (result._tag === "Rejected") {
            return yield* new CloudCliAuthorizationError({
              cause: `HTTP ${result.status}`,
              ...(result.code === undefined ? {} : { accountErrorCode: result.code }),
            });
          }
          return yield* persist(sessionToToken(relayUrl, yield* readSession(result.response)));
        }),
      );
      return token;
    },
    Effect.mapError((cause) =>
      isCloudCliTokenManagerError(cause) ? cause : new CloudCliAuthorizationError({ cause }),
    ),
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

  const clear = semaphore.withPermits(1)(
    Effect.gen(function* () {
      const token = yield* read().pipe(Effect.orElseSucceed(() => Option.none<PersistedToken>()));
      if (Option.isSome(token)) {
        yield* postAccountRequest(`${token.value.relayUrl}/v1/accounts/logout`, {
          refreshToken: token.value.refreshToken,
        }).pipe(Effect.ignore);
      }
      yield* secrets
        .remove(CLOUD_CLI_SESSION_SECRET)
        .pipe(Effect.mapError((cause) => new CloudCliCredentialRemovalError({ cause })));
    }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient)),
  );

  return CloudCliTokenManager.of({ getExisting, peek, hasCredential, login, clear });
});

export const layer = Layer.effect(CloudCliTokenManager, make);
