import { afterEach, describe, expect, it } from "vitest";

import { loadEnv } from "./node.js";

// The demo script checks its connection once, then pins it so a later process
// (a freeze, an unfreeze, a close) cannot act on another chain after the .env
// changes mid-run, such as a stopped devnet clearing INDEXER_URL.

const keys = ["CARDANO_NETWORK", "INDEXER_URL", "YACI_ADMIN_URL", "DEMETER_API_KEY", "BLOCKFROST_PROJECT_ID", "KOIOS_API_KEY", "CARDANO_INIT_EXPECT_CONNECTION"];
const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of keys) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function connect(vars: Record<string, string>) {
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, vars);
  return loadEnv([]);
}

describe("a pinned connection", () => {
  const devnet = "preprod via local devnet at http://localhost:8080/api/v1/";

  it("lets a process on the checked connection go on", () => {
    const env = connect({ CARDANO_NETWORK: "preprod", INDEXER_URL: "http://localhost:8080/api/v1/", CARDANO_INIT_EXPECT_CONNECTION: devnet });
    expect(env.provider).toEqual({ kind: "yaci", url: "http://localhost:8080/api/v1/", adminUrl: undefined });
  });

  it("stops a process whose devnet endpoint was cleared, before it reaches the public network", () => {
    expect(() => connect({ CARDANO_NETWORK: "preprod", INDEXER_URL: "", CARDANO_INIT_EXPECT_CONNECTION: devnet })).toThrow(
      "This run was checked on preprod via local devnet at http://localhost:8080/api/v1/, but the connection is now preprod via Koios public API; stopping",
    );
  });

  it("stops a process whose network name changed", () => {
    expect(() => connect({ CARDANO_NETWORK: "mainnet", CARDANO_INIT_EXPECT_CONNECTION: "preprod via Koios public API" })).toThrow(/now mainnet via Koios public API/);
  });
});
