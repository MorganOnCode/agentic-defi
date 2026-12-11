// The console's Midnight readings (review findings nonzero-dust-reading and
// show-observed-midnight-registration): a first, tiny DUST credit is never
// shown as zero, and Midnight's registration is read as registered, not
// registered, or unavailable, never inferred from a failure. The indexer
// rows have the shape of Midnight's cNIGHT-to-DUST dApp query.
import { describe, expect, it } from "vitest";

import { formatDust, readMidnightRegistration } from "./midnight";

// agent-1's link on preprod (DustLink.rewardAddress).
const REWARD = "stake_test17plfqw270q3hnghgmzmt7dy06hczpdzgasvsd4l8q2jjzssmv806m";

const answer = (status: number, body: unknown): typeof fetch =>
  (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as typeof fetch;

describe("Midnight readings", () => {
  it("shows DUST to six places, and a positive amount below that in Specks", () => {
    expect(formatDust(1_500_000_000_000_000n)).toBe("1.5 DUST");
    expect(formatDust(0n)).toBe("0 DUST");
    expect(formatDust(42n)).toBe("42 Specks (under 0.000001 DUST)");
  });

  it("reads a registration, its absence, and an unreachable indexer as three different facts", async () => {
    const row = {
      cardanoRewardAddress: REWARD,
      dustAddress: "mn_dust_preprod1wdtdn034ge2d94mt6ra2cw37h878dmewtyn9w2z5dsvdv503f2gqu97aq7j",
      registered: true,
      nightBalance: "5000000",
      generationRate: "8267",
      currentCapacity: "41335000000",
    };
    expect(await readMidnightRegistration(REWARD, answer(200, { data: { dustGenerationStatus: [row] } }))).toEqual({
      state: "registered",
      dustAddress: row.dustAddress,
      nightBalance: 5_000_000n,
      generationRate: 8267n,
      currentCapacity: 41_335_000_000n,
    });
    expect(await readMidnightRegistration(REWARD, answer(200, { data: { dustGenerationStatus: [{ ...row, registered: false, dustAddress: null }] } }))).toEqual({
      state: "not-registered",
    });
    const down = await readMidnightRegistration(REWARD, answer(503, { error: "no Midnight preprod indexer is set up" }));
    expect(down).toEqual({ state: "unavailable", reason: "no Midnight preprod indexer is set up" });
    const denied = await readMidnightRegistration(REWARD, answer(403, { errors: [{ message: "Invalid project token" }] }));
    expect(denied.state).toBe("unavailable");
  });
});
