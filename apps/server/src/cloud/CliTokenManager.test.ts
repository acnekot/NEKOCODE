import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CliTokenManager from "./CliTokenManager.ts";

const RELAY_URL = "https://relay.example.test";

interface RecordedRequest {
  readonly url: string;
  readonly body: unknown;
}

interface Reply {
  readonly status: number;
  readonly body: unknown;
}

const sessionBody = (suffix: string, expiresAt = "2999-01-01T00:00:00.000Z") => ({
  accessToken: `access-${suffix}`,
  accessTokenExpiresAt: expiresAt,
  refreshToken: `refresh-${suffix}`,
  user: {
    id: "user-1",
    username: "neko",
    role: "admin",
    disabled: false,
    createdAt: "2026-01-01T00:00:00.000Z",
  },
});

function fakeRelay(replies: Record<string, Reply>) {
  const requests: Array<RecordedRequest> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const text =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      requests.push({ url: request.url, body: text ? JSON.parse(text) : null });
      const path = new URL(request.url).pathname;
      const reply = replies[path] ?? { status: 404, body: {} };
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(reply.body), {
          status: reply.status,
          headers: { "content-type": "application/json" },
        }),
      );
    }),
  );
  return { requests, client };
}

function memorySecrets(initial: Record<string, string> = {}) {
  const values = new Map<string, Uint8Array<ArrayBuffer>>(
    Object.entries(initial).map(([key, value]) => [key, new TextEncoder().encode(value)] as const),
  );
  const layer = Layer.mock(ServerSecretStore.ServerSecretStore)({
    get: (name: string) => Effect.succeed(Option.fromNullishOr(values.get(name))),
    set: (name: string, value: Uint8Array) =>
      Effect.sync(() => void values.set(name, new Uint8Array(value))),
    remove: (name: string) => Effect.sync(() => void values.delete(name)),
  });
  return { values, layer };
}

const provideManager = (
  client: HttpClient.HttpClient,
  secrets: Layer.Layer<ServerSecretStore.ServerSecretStore>,
) =>
  Effect.provide(
    CliTokenManager.layer.pipe(
      Layer.provide(Layer.mergeAll(Layer.succeed(HttpClient.HttpClient, client), secrets)),
    ),
  );

it.effect("signs in with a username and password and keeps the relay with the session", () => {
  const relay = fakeRelay({ "/v1/accounts/login": { status: 200, body: sessionBody("1") } });
  const secrets = memorySecrets();
  return Effect.gen(function* () {
    const tokens = yield* CliTokenManager.CloudCliTokenManager;
    const token = yield* tokens.login({
      relayUrl: `${RELAY_URL}/`,
      username: " neko ",
      password: "correct horse",
    });
    assert.equal(token.relayUrl, RELAY_URL);
    assert.equal(token.identity, "neko");
    assert.deepEqual(relay.requests[0]?.body, { username: "neko", password: "correct horse" });
    const stored = yield* tokens.getExisting;
    assert.equal(Option.getOrUndefined(stored)?.accessToken, "access-1");
  }).pipe(provideManager(relay.client, secrets.layer));
});

it.effect("reports the relay's reason when a sign-in is refused", () => {
  const relay = fakeRelay({
    "/v1/accounts/login": {
      status: 400,
      body: { _tag: "RelayAccountError", code: "invalid_credentials" },
    },
  });
  return Effect.gen(function* () {
    const tokens = yield* CliTokenManager.CloudCliTokenManager;
    const error = yield* tokens
      .login({ relayUrl: RELAY_URL, username: "neko", password: "wrong" })
      .pipe(Effect.flip);
    assert.equal(error._tag, "CloudCliAuthorizationError");
    assert.equal(error.message, "Wrong username or password.");
    assert.isFalse(yield* tokens.hasCredential);
  }).pipe(provideManager(relay.client, memorySecrets().layer));
});

it.effect("rejects an insecure relay address before contacting it", () => {
  const relay = fakeRelay({});
  return Effect.gen(function* () {
    const tokens = yield* CliTokenManager.CloudCliTokenManager;
    const error = yield* tokens
      .login({ relayUrl: "http://relay.example.test", username: "neko", password: "x" })
      .pipe(Effect.flip);
    assert.equal(error._tag, "CloudCliRelayUrlError");
    assert.equal(relay.requests.length, 0);
  }).pipe(provideManager(relay.client, memorySecrets().layer));
});

it.effect("refreshes an expiring session and stores the rotated refresh token", () => {
  const relay = fakeRelay({ "/v1/accounts/refresh": { status: 200, body: sessionBody("2") } });
  const secrets = memorySecrets({
    "relay-account-cli-session": JSON.stringify({
      relayUrl: RELAY_URL,
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAtEpochMs: 0,
      userId: "user-1",
      identity: "neko",
    }),
  });
  return Effect.gen(function* () {
    const tokens = yield* CliTokenManager.CloudCliTokenManager;
    const token = yield* tokens.getExisting;
    assert.equal(Option.getOrUndefined(token)?.accessToken, "access-2");
    assert.deepEqual(relay.requests[0]?.body, { refreshToken: "refresh-1" });
    const stored = yield* tokens.peek;
    assert.equal(Option.getOrUndefined(stored)?.refreshToken, "refresh-2");
  }).pipe(provideManager(relay.client, secrets.layer));
});

it.effect("asks for a new sign-in when the relay revoked the session", () => {
  const relay = fakeRelay({
    "/v1/accounts/refresh": {
      status: 400,
      body: { _tag: "RelayAccountError", code: "refresh_invalid" },
    },
  });
  const secrets = memorySecrets({
    "relay-account-cli-session": JSON.stringify({
      relayUrl: RELAY_URL,
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAtEpochMs: 0,
      userId: "user-1",
      identity: "neko",
    }),
  });
  return Effect.gen(function* () {
    const tokens = yield* CliTokenManager.CloudCliTokenManager;
    const error = yield* tokens.getExisting.pipe(Effect.flip);
    assert.isTrue(CliTokenManager.isCloudCliCredentialRefreshError(error));
    assert.isTrue(CliTokenManager.isCloudCliCredentialRefreshError(error) && error.requiresLogin);
  }).pipe(provideManager(relay.client, secrets.layer));
});

it.effect("signing out revokes the session on the relay and forgets it locally", () => {
  const relay = fakeRelay({ "/v1/accounts/logout": { status: 200, body: { ok: true } } });
  const secrets = memorySecrets({
    "relay-account-cli-session": JSON.stringify({
      relayUrl: RELAY_URL,
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAtEpochMs: 0,
      userId: "user-1",
      identity: "neko",
    }),
  });
  return Effect.gen(function* () {
    const tokens = yield* CliTokenManager.CloudCliTokenManager;
    yield* tokens.clear;
    assert.equal(relay.requests[0]?.url, `${RELAY_URL}/v1/accounts/logout`);
    assert.isFalse(yield* tokens.hasCredential);
  }).pipe(provideManager(relay.client, secrets.layer));
});
