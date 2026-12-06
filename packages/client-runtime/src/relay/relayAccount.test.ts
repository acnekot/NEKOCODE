// @effect-diagnostics globalDate:off - Fixture timestamps for a Promise-based store.
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createRelayAccountStore, type RelayAccountStorage } from "./relayAccount.ts";

const RELAY = "https://relay.example.test";
const user = { id: "u1", username: "neko", role: "admin", disabled: false, createdAt: "x" };

function session(accessToken: string, expiresAt: number) {
  return {
    accessToken,
    accessTokenExpiresAt: new Date(expiresAt).toISOString(),
    refreshToken: `refresh-${accessToken}`,
    user,
  };
}

function memoryStorage(
  initial: string | null = null,
): RelayAccountStorage & { value: string | null } {
  const storage = {
    value: initial,
    load: async () => storage.value,
    save: async (value: string) => {
      storage.value = value;
    },
    clear: async () => {
      storage.value = null;
    },
  };
  return storage;
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createRelayAccountStore", () => {
  it("signs in, reports the account, and signs out", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url.endsWith("/login") ? json(200, session("a1", 10 * 60_000)) : json(200, { ok: true }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const storage = memoryStorage();
    const store = createRelayAccountStore({ storage, now: () => 0 });
    const seen: Array<string | null | undefined> = [];
    store.addListener(({ user }) => seen.push(user === undefined ? undefined : (user?.id ?? null)));

    await store.load();
    await store.login({ relayUrl: `${RELAY}/`, username: "neko", password: "pw" });

    expect(store.getSnapshot()).toMatchObject({ status: "signedIn", relayUrl: RELAY });
    expect(await store.getAccessToken()).toBe("a1");
    expect(JSON.parse(storage.value ?? "null").relayUrl).toBe(RELAY);

    await store.signOut();
    expect(store.getSnapshot()).toMatchObject({ status: "signedOut", relayUrl: RELAY, user: null });
    expect(fetchMock).toHaveBeenLastCalledWith(`${RELAY}/v1/accounts/logout`, expect.anything());
    expect(seen).toEqual([null, "u1", null]);
  });

  it("refreshes a nearly expired token once for concurrent callers", async () => {
    const fetchMock = vi.fn(async () => json(200, session("a2", 20 * 60_000)));
    vi.stubGlobal("fetch", fetchMock);
    const store = createRelayAccountStore({
      storage: memoryStorage(JSON.stringify({ relayUrl: RELAY, session: session("a1", 30_000) })),
      now: () => 0,
    });
    await store.load();

    const tokens = await Promise.all([store.getAccessToken(), store.getAccessToken()]);

    expect(tokens).toEqual(["a2", "a2"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("signs out when the relay rejects the refresh token", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json(400, { _tag: "RelayAccountError", code: "refresh_invalid" })),
    );
    const store = createRelayAccountStore({
      storage: memoryStorage(JSON.stringify({ relayUrl: RELAY, session: session("a1", 0) })),
      now: () => 0,
    });
    await store.load();

    expect(await store.getAccessToken()).toBeNull();
    expect(store.getSnapshot().status).toBe("signedOut");
  });

  it("keeps the session when the refresh fails for a transient reason", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json(503, {})),
    );
    const store = createRelayAccountStore({
      storage: memoryStorage(JSON.stringify({ relayUrl: RELAY, session: session("a1", 0) })),
      now: () => 0,
    });
    await store.load();

    await expect(store.getAccessToken()).rejects.toMatchObject({ code: "unexpected" });
    expect(store.getSnapshot().status).toBe("signedIn");
  });

  it("rejects a non-HTTPS relay before sending credentials", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const store = createRelayAccountStore({ storage: memoryStorage() });

    await expect(
      store.login({ relayUrl: "http://relay.example.test", username: "a", password: "b" }),
    ).rejects.toMatchObject({ code: "invalid_relay_url" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
