import { describe, expect, it, vi } from "vite-plus/test";

import { resolveCloudPublicConfig } from "./publicConfig";

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: {},
    },
  },
}));

describe("resolveCloudPublicConfig", () => {
  it("rejects an insecure traces URL", () => {
    expect(
      resolveCloudPublicConfig({
        observability: {
          tracesUrl: "http://traces.example.test",
          tracesDataset: "mobile",
          tracesToken: "token",
        },
      }),
    ).toEqual({
      observability: {
        tracesUrl: null,
        tracesDataset: "mobile",
        tracesToken: "token",
      },
    });
  });
});
