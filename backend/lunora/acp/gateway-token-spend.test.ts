/**
 * What a held gateway token holds against its member's credits, from the gateway's own numbers for it (acp/lib/gateway-token.ts `holdOf`,
 * acp/gateway-token.ts): the arithmetic, the conservative hold where the numbers are missing, racing mints, a re-mint of a session, and the tally of
 * what each token's usage reports have already deducted. The mint's other checks are `gateway-token.test.ts`.
 *
 * Amounts are microdollars; a credit is 1,000 of them. A member with 100,000 credits has 100,000,000, and one session's token is given at most 60,000,000.
 */
/* eslint-disable unicorn/no-await-expression-member -- reads a field off a response or row just awaited */
import { MAX_SPEND_HASHES } from "@neore/ai/gateway";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
    action,
    fakes,
    httpContext,
    issued,
    ledger,
    ledgerRowOf,
    mint,
    pair,
    registerModules,
    run,
    seedSession,
    seedToken,
    setup,
    state,
    teardown,
} from "../../test/gateway-token-fixtures";
import type { Paired } from "../../test/gateway-token-fixtures";

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return fixtures.authHelpersMock(await importOriginal());
});
vi.mock("../lib/job-queue", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return fixtures.jobQueueMock(await importOriginal());
});
vi.mock("../lib/services", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return fixtures.servicesMock(await importOriginal());
});
vi.mock("../lib/cross-shard", async () => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return fixtures.crossShardMock();
});
// The signature of the gateway's report is proved in `chat/lib/gateway-usage.test.ts`; here the report is taken as signed.
vi.mock("../lib/sign-request", () => {
    return {
        readSignedBody: async (request: Request) => {
            return { body: new Uint8Array(await request.arrayBuffer()), status: "ok" };
        },
        verifySignedRequest: async () => true,
    };
});
vi.mock("../_generated/internal", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return await fixtures.internalMock(await importOriginal());
});

const { deductCreditsFromGateway } = await import("../auth/billing");
const { gatewayUsageReportHttpAction } = await import("../chat/lib/gateway-usage");
const tokens = await import("./gateway-token");
const { gatewayTokenLogger, holdOf } = await import("./lib/gateway-token");

const M = 1_000_000;

/** A ledger row as `holdOf` reads it, a live token of 60M. */
const row = (over: Record<string, unknown> = {}) =>
    ({ budget: 60 * M, expiresAt: Date.now() + 3_600_000, heldUntil: Date.now() + 7_200_000, state: "active", ...over }) as Parameters<typeof holdOf>[0];

/** The row a mint's reading is for, and what the recording mutation is given of it. */
const reading = (keyHash: string, numbers: { isActive?: boolean; open?: number; settled?: number } = {}) => {
    return { isActive: numbers.isActive ?? true, keyHash, openReservations: numbers.open ?? 0, settledSpend: numbers.settled ?? 0 };
};

const spend = (settledSpend: number, openReservations = 0, isActive = true) => {
    return { isActive, keyHash: "hash", openReservations, settledSpend, status: "known" as const };
};

/** Mints a token for a session of the member and tells the fake gateway what it has spent and what the backend has already deducted for it. */
const mintedWith = async (device: Paired, sessionId: string, numbers: { isActive?: boolean; open?: number; reported?: number; settled?: number }) => {
    const minted = await mint(device, sessionId);
    const ledgerRow = (await ledgerRowOf(sessionId)) as Record<string, any>;

    fakes.spend[ledgerRow.keyHash] = { isActive: numbers.isActive ?? true, openReservations: numbers.open ?? 0, settledSpend: numbers.settled ?? 0 };

    await run(async (ctx) => await ctx.db.patch("acpGatewayTokens", ledgerRow._id, { reportedCredits: (numbers.reported ?? 0) / 1000 }));

    return { keyHash: ledgerRow.keyHash as string, minted, tokenId: ledgerRow._id as string };
};

/** What the member has used, in credits: what the deductions of their calls have added. */
const used = async (credits: number) =>
    await run(async (ctx) => {
        const record = await ctx.db.memberCredits.findFirst({ where: { organizationId: state.orgId, userId: state.owner } });

        await ctx.db.patch("memberCredits", record._id, { usedCredits: credits });
    });

beforeEach(async () => {
    await setup();
    await registerModules({ auth_billing: await import("../auth/billing") });
});

afterEach(teardown);

describe("what one token holds", () => {
    const now = Date.now();

    it("holds what it can still spend plus what it has settled and not yet reported: its budget less the smaller of the two", () => {
        // Nothing settled: the whole budget.
        expect(holdOf(row(), spend(0), now, now)).toBe(60 * M);
        // 40M settled and all of it reported: only the 20M it can still cost.
        expect(holdOf(row({ reportedCredits: 40_000 }), spend(40 * M), now, now)).toBe(20 * M);
        // 40M settled, none reported: the 40M is not in the member's used credits yet, so it is held with the 20M left.
        expect(holdOf(row(), spend(40 * M), now, now)).toBe(60 * M);
        // 40M settled, 25M reported: 15M still to arrive, 20M left to spend.
        expect(holdOf(row({ reportedCredits: 25_000 }), spend(40 * M), now, now)).toBe(35 * M);
        // The open holds are inside what it can still cost: they are not counted twice.
        expect(holdOf(row({ reportedCredits: 10_000 }), spend(10 * M, 30 * M), now, now)).toBe(50 * M);
        // Reports of the time when each call was rounded up to a credit can add up to more than what was settled: the cost left to spend is still `budget - settled`.
        expect(holdOf(row({ reportedCredits: 40_001 }), spend(40 * M), now, now)).toBe(20 * M);
    });

    it("holds only what is in flight and unreported once it can start no more calls", () => {
        // Refused at the gateway, expired, or revoked and acknowledged.
        expect(holdOf(row({ reportedCredits: 10_000 }), spend(10 * M, 5 * M, false), now, now)).toBe(5 * M);
        expect(holdOf(row({ reportedCredits: 4000 }), spend(10 * M, 5 * M, false), now, now)).toBe(11 * M);
        expect(holdOf(row({ expiresAt: now - 1 }), spend(10 * M, 5 * M), now, now)).toBe(15 * M);
        expect(holdOf(row({ state: "revoked" }), spend(10 * M, 0, false), now, now)).toBe(10 * M);
        // A revoke the gateway has not acknowledged can still be spent from: the gateway's own word is that it is active.
        expect(holdOf(row({ revokePendingSince: now - 1, state: "revoked" }), spend(10 * M), now, now)).toBe(60 * M);
    });

    it("believes only what the reading proved: a token it found alive holds as one that can still spend, whatever happened to its row since", () => {
        // Refused after the reading (the row is revoked and acknowledged now), the reading having found it active with nothing spent: it may have started calls since.
        expect(holdOf(row({ state: "revoked" }), spend(0), now, now - 5000)).toBe(60 * M);
        // Expired after the reading: the same.
        expect(holdOf(row({ expiresAt: now - 1000 }), spend(0), now, now - 5000)).toBe(60 * M);
        // Expired before the reading began: it was dead, and only what is in flight and unreported is held.
        expect(holdOf(row({ expiresAt: now - 1000 }), spend(0, 7 * M), now, now)).toBe(7 * M);
    });

    it("never holds more than the token's own budget, and nothing once it has lapsed or was never given out", () => {
        expect(holdOf(row({ budget: 10 * M }), spend(9 * M, 9 * M, false), now, now)).toBe(10 * M);
        expect(holdOf(row({ heldUntil: now }), spend(0), now, now)).toBe(0);
        expect(holdOf(row({ heldUntil: now - 1 }), undefined, now, now)).toBe(0);
    });

    it("holds the whole budget where the gateway gave no numbers", () => {
        expect(holdOf(row({ reportedCredits: 40_000 }), undefined, now, now)).toBe(60 * M);
        expect(holdOf(row({ revokePendingSince: undefined, state: "revoked" }), undefined, now, now)).toBe(60 * M);
    });
});

describe("the balance a new token is given", () => {
    it("is not reduced twice by spend that was already deducted: a token that spent 40M of its 60M leaves 40M of 100M for another session", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "a", { creditOverride: 100_000 });
        await seedSession(device, "b");
        await mintedWith(device, "a", { reported: 40 * M, settled: 40 * M });
        await used(40_000);

        // 60M of credits are left; the first token can cost 20M more.
        expect(await mint(device, "b")).toMatchObject({ budget: 40 * M, outcome: "minted" });
    });

    it("does not count spend away before it is reported: settled 40M of 60M and none deducted yet leaves 40M of 100M, not 60M", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "a", { creditOverride: 100_000 });
        await seedSession(device, "b");
        await mintedWith(device, "a", { settled: 40 * M });

        expect(await mint(device, "b")).toMatchObject({ budget: 40 * M, outcome: "minted" });
    });

    it("keeps the holds open on a token that can still spend inside what it can cost, and not on top of it", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "a", { creditOverride: 100_000 });
        await seedSession(device, "b");
        await mintedWith(device, "a", { open: 20 * M, reported: 10 * M, settled: 10 * M });
        await used(10_000);

        // 90M of credits are left, 50M is held (60M less the 10M settled and reported).
        expect(await mint(device, "b")).toMatchObject({ budget: 40 * M, outcome: "minted" });
    });

    it("holds open reservations of a token that can start no more calls, until they settle", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "a", { creditOverride: 70_000 });
        await seedSession(device, "b");

        const { tokenId } = await mintedWith(device, "a", { isActive: false, open: 20 * M, reported: 10 * M, settled: 10 * M });

        await used(10_000);
        await run(async (ctx) => await ctx.db.patch("acpGatewayTokens", tokenId, { state: "revoked" }));

        // 60M of credits are left and 20M are in flight.
        expect(await mint(device, "b")).toMatchObject({ budget: 40 * M, outcome: "minted" });
    });

    it("keeps the whole budget held when the gateway cannot be read, whatever was reported", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "a", { creditOverride: 100_000 });
        await seedSession(device, "b");
        await mintedWith(device, "a", { reported: 40 * M, settled: 40 * M });
        await used(40_000);

        fakes.spendStatus = 503;

        // 60M left, all of it held by the first token.
        expect(await mint(device, "b")).toEqual({ outcome: "refused", reason: "no_budget" });
    });

    it("keeps the whole budget held for a hash the gateway does not know", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "a", { creditOverride: 100_000 });
        await seedSession(device, "b");

        const { keyHash } = await mintedWith(device, "a", { reported: 40 * M, settled: 40 * M });

        await used(40_000);
        delete fakes.spend[keyHash];

        expect(await mint(device, "b")).toEqual({ outcome: "refused", reason: "no_budget" });
    });

    it("keeps the whole budget held for a token a rival wrote after the reading, which has no numbers", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "a", { creditOverride: 100_000 });
        await seedSession(device, "b");
        await mintedWith(device, "a", { reported: 40 * M, settled: 40 * M });
        await used(40_000);

        // 60M of credits are left, 20M held by the first token. A second token of 30M is written while the gateway is being read: 10M is all that is left.
        fakes.duringSpend = async () => {
            await seedToken(device, { budget: 30 * M, hostSessionId: "rival" });
        };

        expect(await mint(device, "b")).toMatchObject({ budget: 10 * M, outcome: "minted" });
    });

    it("asks the gateway about the held tokens only, in batches of the shared limit, and sends nothing but hashes", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "many", { creditOverride: 1_000_000 });

        for (let index = 0; index < 45; index += 1) {
            await seedToken(device, { budget: 1 });
        }

        fakes.gatewayCalls.length = 0;
        await mint(device, "many");

        const reads = fakes.gatewayCalls.filter((call) => call.path === "/internal/keys/spend");

        expect(reads.map((call) => (call.body.keyHashes as string[]).length)).toEqual([MAX_SPEND_HASHES, MAX_SPEND_HASHES, 45 - 2 * MAX_SPEND_HASHES]);
        expect(reads.every((call) => Object.keys(call.body).join(",") === "keyHashes")).toBe(true);
    });

    it("asks about every row a member may hold, not a part of them", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "all", { creditOverride: 1_000_000 });

        for (let index = 0; index < 150; index += 1) {
            await seedToken(device, { budget: 1 });
        }

        fakes.gatewayCalls.length = 0;
        await mint(device, "all");

        const asked = fakes.gatewayCalls.filter((call) => call.path === "/internal/keys/spend").flatMap((call) => call.body.keyHashes as string[]);

        expect(asked).toHaveLength(150);
    });

    it("logs a gateway it could not reach, and holds those tokens' whole budget", async () => {
        const device = await pair(state.owner);
        const warn = vi.spyOn(gatewayTokenLogger, "warn").mockImplementation(() => {});

        await seedSession(device, "unreachable", { creditOverride: 100_000 });
        await seedToken(device, { budget: 50 * M });
        fakes.spendUnreachable = true;

        expect(await mint(device, "unreachable")).toMatchObject({ budget: 50 * M, outcome: "minted" });
        expect(warn).toHaveBeenCalledOnce();
        warn.mockRestore();
    });

    it("logs a read that failed, and holds those tokens' whole budget", async () => {
        const device = await pair(state.owner);
        const warn = vi.spyOn(gatewayTokenLogger, "warn").mockImplementation(() => {});

        await seedSession(device, "failing", { creditOverride: 100_000 });
        await seedToken(device, { budget: 50 * M });
        fakes.spendStatus = 503;

        expect(await mint(device, "failing")).toMatchObject({ budget: 50 * M, outcome: "minted" });
        expect(warn.mock.calls.flat().join(" ")).toContain("spend read failed");
        warn.mockRestore();
    });
});

describe("a reading that is older than the row it was read for", () => {
    const record = async (device: Paired, sessionId: string, readAt: number, numbers: ReturnType<typeof reading>[]) =>
        await action(
            async (ctx) =>
                await ctx.runMutation(tokens.recordHostGatewayMint, {
                    deviceId: device.deviceId,
                    folderId: "f1",
                    keyHash: "new-hash",
                    readAt,
                    sessionId,
                    spend: numbers,
                }),
        );

    it("holds a token that was refused after the reading as one that can still spend: its calls in flight will cost what they cost", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "a", { creditOverride: 70_000 });
        await seedSession(device, "b");

        const { keyHash, tokenId } = await mintedWith(device, "a", {});
        const readAt = Date.now() - 10_000;

        // The reading found it active with nothing spent. Then its session ended, the job refused it at the gateway and the gateway was told.
        await action(async (ctx) => await ctx.runMutation(tokens.revokeHostGatewaySession, { deviceId: device.deviceId, sessionId: "a" }));
        await action(async (ctx) => await ctx.runMutation(tokens.markGatewayRevoked, { tokenId }));

        // 70M of credits and the first token's 60M still held: 10M, not the 60M a refused token would leave.
        expect(await record(device, "b", readAt, [reading(keyHash)])).toMatchObject({ budget: 10 * M, outcome: "recorded" });
    });

    it("holds a token that expired after the reading as one that can still spend", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "a", { creditOverride: 70_000 });
        await seedSession(device, "b");

        const { keyHash, tokenId } = await mintedWith(device, "a", {});
        const readAt = Date.now() - 10_000;

        await run(async (ctx) => await ctx.db.patch("acpGatewayTokens", tokenId, { expiresAt: Date.now() - 1000 }));

        expect(await record(device, "b", readAt, [reading(keyHash)])).toMatchObject({ budget: 10 * M, outcome: "recorded" });
    });

    it("holds only what is in flight when the reading itself found the token dead", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "a", { creditOverride: 70_000 });
        await seedSession(device, "b");

        const { keyHash } = await mintedWith(device, "a", {});

        expect(await record(device, "b", Date.now(), [reading(keyHash, { isActive: false, open: 5 * M })])).toMatchObject({
            budget: 60 * M,
            outcome: "recorded",
        });
    });

    it("does not believe a reading from the future", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "a", { creditOverride: 70_000 });
        await seedSession(device, "b");

        const { keyHash, tokenId } = await mintedWith(device, "a", {});

        await run(async (ctx) => await ctx.db.patch("acpGatewayTokens", tokenId, { expiresAt: Date.now() - 1000 }));

        // A reading stamped after now would call a token that expired a second ago dead; it is held to now at most, and expiry was before it.
        expect(await record(device, "b", Date.now() + 3_600_000, [reading(keyHash)])).toMatchObject({ budget: 60 * M, outcome: "recorded" });
    });
});

describe("racing mints", () => {
    it("never grant more than the balance leaves, even from the numbers one read gave both", async () => {
        const device = await pair(state.owner);

        // 130M of credits; the existing token holds its 60M in full (nothing settled, nothing reported).
        await seedSession(device, "existing", { creditOverride: 130_000 });
        await seedSession(device, "r1");
        await seedSession(device, "r2");
        await seedSession(device, "r3");
        await mintedWith(device, "existing", {});

        const results = (await Promise.all(["r1", "r2", "r3"].map(async (id) => await mint(device, id)))) as {
            budget?: number;
            outcome: string;
            reason?: string;
        }[];
        const given = results.flatMap((result) => (result.outcome === "minted" ? [result.budget as number] : []));

        // 70M is left: the first to record gets 60M, the next finds that token's row (no numbers, so held in full) and gets 10M, the third nothing.
        expect(given.toSorted((a, b) => b - a)).toEqual([60 * M, 10 * M]);
        expect(results.filter((result) => result.outcome !== "minted").map((result) => result.reason)).toEqual(["no_budget"]);
        expect((await ledger()).reduce((sum, ledgerRow) => sum + (ledgerRow.state === "revoked" ? 0 : ledgerRow.budget), 0)).toBeLessThanOrEqual(130 * M);
    });
});

describe("a session that asks again", () => {
    it("is given its token at once when the old one's spend leaves room: the old one is refused at the gateway first, and holds only what is in flight", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "again", { creditOverride: 30_000 });

        // 30M of credits, a token of 30M that spent 5M, all of it reported.
        const { keyHash } = await mintedWith(device, "again", { reported: 5 * M, settled: 5 * M });

        await used(5000);
        fakes.gatewayCalls.length = 0;

        expect(await mint(device, "again")).toMatchObject({ budget: 25 * M, outcome: "minted" });
        // The desktop's earlier token was refused before the numbers were read, by its hash.
        expect(fakes.gatewayCalls.map((call) => call.path).slice(0, 2)).toEqual(["/internal/keys/revoke", "/internal/keys/spend"]);
        expect(fakes.gatewayCalls[0]?.body).toEqual({ keyHash });
        expect((await ledger()).map((ledgerRow) => ledgerRow.state).toSorted((a, b) => a.localeCompare(b))).toEqual(["active", "revoked"]);
    });

    it("still waits when the old token has calls in flight that could cost more than the balance leaves", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "waits", { creditOverride: 30_000 });
        await mintedWith(device, "waits", { open: 25 * M, reported: 5 * M, settled: 5 * M });
        await used(5000);

        // 25M of credits are left and 25M are open at the gateway: the new token waits for them to settle. The old token was refused all the same.
        expect(await mint(device, "waits")).toEqual({ outcome: "refused", reason: "no_budget" });
        expect((await ledger()).map((ledgerRow) => ledgerRow.state)).toEqual(["revoked"]);
        expect(fakes.jobs).toHaveLength(1);
    });

    it("still waits when the gateway cannot refuse the old token, because it can then still be spent", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "down", { creditOverride: 30_000 });
        await mintedWith(device, "down", { reported: 5 * M, settled: 5 * M });
        await used(5000);

        fakes.revokeStatus = 503;

        expect(await mint(device, "down")).toEqual({ outcome: "refused", reason: "no_budget" });
    });

    it("does not touch the session's token, or call the gateway for it, when the request is refused before the checks pass", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "kept", { creditOverride: 30_000 });
        await mintedWith(device, "kept", {});
        fakes.gatewayCalls.length = 0;

        expect(await mint(device, "kept", { folderId: "elsewhere" })).toEqual({ outcome: "refused", reason: "unknown_session" });
        expect(fakes.gatewayCalls).toEqual([]);
        expect((await ledger())[0]?.state).toBe("active");
    });
});

describe("what each token has been deducted", () => {
    const deduct = async (over: Record<string, unknown>) =>
        await action(
            async (ctx) =>
                await ctx.runMutation(deductCreditsFromGateway, {
                    costMicrodollars: 2500,
                    modelId: "m",
                    orgId: state.orgId,
                    requestId: `req-${String(state.nonce)}`,
                    userId: state.owner,
                    ...over,
                }),
        );

    it("is tallied from the usage report that names the token, once, in the credits the member was charged", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "tally");

        const { tokenId } = await mintedWith(device, "tally", {});

        await deduct({ requestId: "r-1", tokenRef: tokenId });
        // A retry of the same report is the same call.
        await deduct({ requestId: "r-1", tokenRef: tokenId });
        await deduct({ costMicrodollars: 1000, requestId: "r-2", tokenRef: tokenId });

        // 2,500 microdollars cost 2.5 credits, 1,000 cost 1: and the member's own balance fell by the same.
        expect((await ledger())[0]?.reportedCredits).toBe(3.5);
        expect(
            (await run(async (ctx) => await ctx.db.memberCredits.findFirst({ where: { organizationId: state.orgId, userId: state.owner } }))).usedCredits,
        ).toBe(3.5);
    });

    it("is not tallied for a call that names no token, another member's token, or one in another organization", async () => {
        const device = await pair(state.owner);
        const other = await pair(state.other);

        await seedSession(device, "mine");
        await seedSession(other, "theirs");

        const { tokenId } = await mintedWith(device, "mine", {});
        const elsewhere = await run(async (ctx) => await ctx.db.insert("organization", { baseTier: "pro", createdAt: 0, name: "Else", slug: "else" }));

        await run(
            async (ctx) =>
                await ctx.db.insert("memberCredits", { creditOverride: 1000, memberId: "m", organizationId: elsewhere, usedCredits: 0, userId: state.owner }),
        );

        await deduct({ requestId: "r-none" });
        await deduct({ requestId: "r-forged", tokenRef: tokenId, userId: state.other });
        await deduct({ orgId: elsewhere, requestId: "r-org", tokenRef: tokenId });
        await deduct({ requestId: "r-garbage", tokenRef: "not-an-id" });

        expect((await ledger()).find((ledgerRow) => ledgerRow._id === tokenId)?.reportedCredits).toBe(0);
    });
});

describe("a usage report that names its token", () => {
    const report = (over: Record<string, unknown>) =>
        new Request("https://backend.test/gateway/usage-report", {
            body: JSON.stringify({ costMicrodollars: 2500, modelId: "m", orgId: state.orgId, requestId: "r-http", userId: state.owner, ...over }),
            method: "POST",
        });

    it("raises that token's tally when it comes in at the HTTP route, and only a string reference is carried", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "reported");

        const { tokenId } = await mintedWith(device, "reported", {});

        // 2,500 microdollars are 2.5 credits.
        expect((await gatewayUsageReportHttpAction(httpContext(), report({ tokenRef: tokenId }))).status).toBe(200);
        expect((await ledger())[0]?.reportedCredits).toBe(2.5);

        // A reference that is not a string is dropped, never forwarded.
        expect((await gatewayUsageReportHttpAction(httpContext(), report({ requestId: "r-bad", tokenRef: { id: tokenId } }))).status).toBe(200);
        expect((await ledger())[0]?.reportedCredits).toBe(2.5);
    });
});

describe("the issuer", () => {
    it("is given the token's ledger id as its reference", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "ref");
        await mint(device, "ref");

        expect(issued()[0]?.body.tokenRef).toBe((await ledger())[0]?._id);
    });

    it("is never asked while a request is refused: no gateway call runs before the nonce is claimed", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "replayed", { creditOverride: 100_000 });

        const args = { deviceId: device.deviceId, folderId: "f1", keyHash: "h-1", mintId: "fixed", sessionId: "replayed" };

        await action(async (ctx) => await ctx.runAction(tokens.mintHostGatewayToken, args));
        fakes.gatewayCalls.length = 0;

        expect(await action(async (ctx) => await ctx.runAction(tokens.mintHostGatewayToken, { ...args, keyHash: "h-2" }))).toEqual({
            outcome: "refused",
            reason: "replayed",
        });
        expect(fakes.gatewayCalls).toEqual([]);
    });
});
