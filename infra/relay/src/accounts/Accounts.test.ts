import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { hashPassword, normalizeUsername, verifyPassword } from "./Accounts.ts";

describe("account passwords", () => {
  it.effect("verifies only the password that was hashed", () =>
    Effect.gen(function* () {
      const stored = yield* hashPassword("correct-horse");
      expect(stored.startsWith("scrypt$")).toBe(true);
      expect(yield* verifyPassword("correct-horse", stored)).toBe(true);
      expect(yield* verifyPassword("correct-horsf", stored)).toBe(false);
    }),
  );

  it.effect("salts each hash", () =>
    Effect.gen(function* () {
      expect(yield* hashPassword("same")).not.toBe(yield* hashPassword("same"));
    }),
  );

  it.effect("rejects a malformed stored hash instead of throwing", () =>
    Effect.gen(function* () {
      expect(yield* verifyPassword("anything", "not-a-hash")).toBe(false);
    }),
  );

  it("treats usernames case-insensitively", () => {
    expect(normalizeUsername("  Neko ")).toBe("neko");
  });
});
