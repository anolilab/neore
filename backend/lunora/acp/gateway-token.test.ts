/**
 * Who gets a gateway token and how much (acp/gateway-token.ts, acp/lib/gateway-token.ts): the budget rules, the mint's checks, the ledger that caps
 * the sum per organization, and the issuer's races. Against the in-memory harness with a fake gateway; the gateway's own half (scope, reserve and
 * settle) is the gateway suite, which a fake fetcher here cannot prove. Revoking is `gateway-token-revoke.test.ts`, the route
 * `gateway-token-http.test.ts`.
 */
/* eslint-disable unicorn/no-await-expression-member -- reads a field off a row just awaited */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
    action,
    fakes,
    issued,
    ledger,
    ledgerRowOf,
    mint,
    mintArgs,
    pair,
    run,
    seedSession,
    seedToken,
    secondOrganization,
    setup,
    setupAt,
    state,
    teardown,
    tokenRow,
} from "../../test/gateway-token-fixtures";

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
vi.mock("../_generated/internal", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return await fixtures.internalMock(await importOriginal());
});

const { sha256Hex } = await import("../lib/crypto");
const tokens = await import("./gateway-token");
const { budgetFor, HOST_TOKEN_CEILING_MICRODOLLARS, HOST_TOKEN_TTL_MS, newGatewayToken, PENDING_MINT_MS, SETTLE_WINDOW_MS } =
    await import("./lib/gateway-token");
const { registerModules } = await import("../../test/gateway-token-fixtures");

/** What the queue was asked to run, by the key the procedure is registered under. */
const REVOKE_JOB = "acp_gateway_token:revokeGatewayToken";
const TOKEN_SHAPE = /^gk_[\da-f]{64}$/u;
/** The shared vector: `gk_` + 64 hex digits, and the SHA-256 the gateway's suite also expects of it (`internal-keys.test.ts`). */
const VECTOR_TOKEN = `gk_${"0123456789abcdef".repeat(4)}`;
const VECTOR_HASH = "8233707e6023df6e4917bb37a0cbbc520c388ab5b27fee24f0812c8a98d6e2f3";

const revokeSession = async (deviceId: string, sessionId: string) =>
    await action(async (ctx) => await ctx.runMutation(tokens.revokeHostGatewaySession, { deviceId, sessionId }));

const told = async (tokenId: string) => await action(async (ctx) => await ctx.runMutation(tokens.markGatewayRevoked, { tokenId }));

beforeEach(async () => {
    await setup();
    await registerModules();
});

afterEach(teardown);

describe("the budget rules", () => {
    it("gives the smaller of the ceiling and what the credits leave after the budgets held, never below zero", () => {
        expect(budgetFor(1_000_000, 0)).toBe(HOST_TOKEN_CEILING_MICRODOLLARS);
        expect(budgetFor(100_000, 60_000_000)).toBe(40_000_000);
        expect(budgetFor(100_000, 100_000_000)).toBe(0);
        expect(budgetFor(10, 50_000_000)).toBe(0);
        expect(budgetFor(2.5, 0)).toBe(2500);
    });

    it("makes a token the gateway can look up: gk_ and 64 hex digits, hashed as UTF-8 text", async () => {
        const { keyHash, token } = await newGatewayToken();

        expect(token).toMatch(TOKEN_SHAPE);
        expect(keyHash).toBe(await sha256Hex(token));
        expect(await sha256Hex(VECTOR_TOKEN)).toBe(VECTOR_HASH);
    });
});

describe("who gets a token", () => {
    it("gives a web-started session in an organization its token: the gateway stores a scoped, budgeted, 8-hour row for the thread's organization", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "web-s1");

        const before = Date.now();
        const result = (await mint(device, "web-s1")) as { budget: number; expiresAt: number; outcome: string };
        const [call] = issued();

        expect(result.outcome).toBe("minted");
        expect(result.budget).toBe(HOST_TOKEN_CEILING_MICRODOLLARS);
        expect(result.expiresAt).toBeGreaterThanOrEqual(before + HOST_TOKEN_TTL_MS);
        expect(call?.body).toMatchObject({
            budget: result.budget,
            orgId: state.orgId,
            scope: "host-agent",
            // The gateway's reference for the token is its id in the ledger: its usage reports carry it back.
            tier: "pro",
            tokenRef: (await ledger())[0]?._id,
            userId: state.owner,
        });
        expect(await ledger()).toMatchObject([
            { budget: result.budget, deviceId: device.deviceId, hostSessionId: "web-s1", organizationId: state.orgId, state: "active" },
        ]);
    });

    it("gives nothing, and writes no row and calls no gateway, to a session the backend does not know (a prompt typed on the computer)", async () => {
        const device = await pair(state.owner);

        await run(
            async (ctx) =>
                await ctx.db.insert("memberCredits", { creditOverride: 5000, memberId: "m", organizationId: state.orgId, usedCredits: 0, userId: state.owner }),
        );

        expect(await mint(device, "typed-on-the-computer")).toEqual({ outcome: "refused", reason: "unknown_session" });
        expect(await ledger()).toEqual([]);
        expect(fakes.gatewayCalls).toEqual([]);
    });

    it("refuses a personal thread, a member with no credit record, a folder the session is not in and an ended session", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "personal", { organization: "none" });
        await seedSession(device, "wrong-folder");
        await seedSession(device, "ended", { status: "ended" });

        // Another member, with a session in the organization but no credit record.
        const uncharged = await pair(state.other);

        await seedSession(uncharged, "nocredit", { withCredits: false });

        expect(await mint(uncharged, "nocredit")).toEqual({ outcome: "refused", reason: "no_credit" });
        expect(await mint(device, "personal")).toEqual({ outcome: "refused", reason: "no_organization" });
        expect(await mint(device, "wrong-folder", { folderId: "other-folder" })).toEqual({ outcome: "refused", reason: "unknown_session" });
        expect(await mint(device, "ended")).toEqual({ outcome: "refused", reason: "ended" });
        expect(await ledger()).toEqual([]);
        expect(fakes.gatewayCalls).toEqual([]);
    });

    it("refuses a thread filed under an empty organization id, and a temporary chat that only names an organization it was started in, as personal", async () => {
        const device = await pair(state.owner);
        const { threadId } = await seedSession(device, "moved-out");

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { organizationId: "" }));
        await seedSession(device, "temporary", { organization: "cap-only" });

        expect(await mint(device, "moved-out")).toEqual({ outcome: "refused", reason: "no_organization" });
        expect(await mint(device, "temporary")).toEqual({ outcome: "refused", reason: "no_organization" });
        expect(fakes.gatewayCalls).toEqual([]);
    });

    it("refuses an organization that does not allow agents on a computer", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "capped");
        await run(async (ctx) =>
            ctx.db.insert("organizationPolicies", {
                document: JSON.stringify({ permissionCap: "ask", schemaVersion: 1 }),
                organizationId: state.orgId,
                revision: 1,
                schemaVersion: 1,
                updatedAt: Date.now(),
            }),
        );

        expect(await mint(device, "capped")).toEqual({ outcome: "refused", reason: "organization_cap" });
    });

    it("refuses a member who has left the organization", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "departed");
        await run(async (ctx) => {
            const member = await ctx.db.member.findFirst({ where: { organizationId: state.orgId, userId: state.owner } });

            await ctx.db.delete("member", member._id);
        });

        expect(await mint(device, "departed")).toEqual({ outcome: "refused", reason: "organization_cap" });
        expect(fakes.gatewayCalls).toEqual([]);
    });

    it("refuses a session another computer reported, and another account's device", async () => {
        const mine = await pair(state.owner);
        const theirs = await pair(state.other);

        await seedSession(mine, "owned-by-mine");

        expect(await mint(theirs, "owned-by-mine")).toEqual({ outcome: "refused", reason: "unknown_session" });
        expect(fakes.gatewayCalls).toEqual([]);
    });

    it("refuses an account that is being erased", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "erasing");
        await run(
            async (ctx) => await ctx.db.insert("gdprRequests", { createdAt: 0, requestType: "deletion", status: "processing", userId: state.owner } as never),
        );

        expect(await mint(device, "erasing")).toEqual({ outcome: "refused", reason: "erasing" });
    });

    it("refuses a suspended account, also one suspended while the mint was under way", async () => {
        const device = await pair(state.owner);
        const ban = async (banned: boolean) => await run(async (ctx) => await ctx.db.patch("user", state.owner, { banned }));

        await seedSession(device, "earlier");
        await seedSession(device, "suspended");
        // A held token, so that the mint asks the gateway between its two judgements.
        await expect(mint(device, "earlier")).resolves.toMatchObject({ outcome: "minted" });

        fakes.duringSpend = async () => await ban(true);
        await expect(mint(device, "suspended")).resolves.toEqual({ outcome: "refused", reason: "account_closed" });

        fakes.gatewayCalls.length = 0;
        await expect(mint(device, "suspended")).resolves.toEqual({ outcome: "refused", reason: "account_closed" });
        expect(fakes.gatewayCalls).toEqual([]);

        fakes.duringSpend = undefined;
        await ban(false);
        await expect(mint(device, "suspended")).resolves.toMatchObject({ outcome: "minted" });
    });

    it("claims the request's nonce once the deny checks pass, so a request that fails one keeps it and a replay of one that passed gives nothing", async () => {
        const device = await pair(state.owner);
        const uncharged = await pair(state.other);

        await seedSession(device, "replay");
        await seedSession(uncharged, "replay-uncharged", { withCredits: false });

        const args = mintArgs(device, "replay");
        const attempt = async (over: Record<string, unknown> = {}) =>
            await action(async (ctx) => await ctx.runAction(tokens.mintHostGatewayToken, { ...args, ...over }));

        // No credit record: a deny check fails before the nonce is taken, so the same request is granted once there is one.
        const unchargedArgs = mintArgs(uncharged, "replay-uncharged");
        const unchargedAttempt = async () => await action(async (ctx) => await ctx.runAction(tokens.mintHostGatewayToken, unchargedArgs));

        expect(await unchargedAttempt()).toEqual({ outcome: "refused", reason: "no_credit" });
        await run(
            async (ctx) =>
                await ctx.db.insert("memberCredits", {
                    creditOverride: 100_000,
                    memberId: "m",
                    organizationId: state.orgId,
                    usedCredits: 0,
                    userId: state.other,
                }),
        );
        expect(await unchargedAttempt()).toMatchObject({ outcome: "minted" });

        expect(await attempt()).toMatchObject({ outcome: "minted" });
        expect(await attempt({ keyHash: "another-hash" })).toEqual({ outcome: "refused", reason: "replayed" });
        expect(issued()).toHaveLength(2);
    });

    it("has used the nonce when the checks passed and the balance left nothing", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "spent-nonce", { creditOverride: 0 });

        const args = mintArgs(device, "spent-nonce");
        const attempt = async () => await action(async (ctx) => await ctx.runAction(tokens.mintHostGatewayToken, args));

        expect(await attempt()).toEqual({ outcome: "refused", reason: "no_budget" });
        await run(async (ctx) => {
            const credits = await ctx.db.memberCredits.findFirst({ where: { organizationId: state.orgId, userId: state.owner } });

            await ctx.db.patch("memberCredits", credits._id, { creditOverride: 100_000 });
        });

        // A refused request is not retried under its own nonce: the computer signs a new one for each attempt.
        expect(await attempt()).toEqual({ outcome: "refused", reason: "replayed" });
    });
});

describe("a token minted by an action that has run for a while", () => {
    // `ctx.now` of a mutation an action calls is the action's start, years back here; the wall clock is ten minutes on. A stamp or an age
    // check in such a mutation reads the wall clock.
    const STARTED = 1_700_000_000_000;
    const LATER = STARTED + 10 * 60_000;

    it("stamps a minted token and its revoke with the clock, not with the time the action started", async () => {
        teardown();
        await setupAt(STARTED);
        await registerModules();
        vi.useFakeTimers({ now: LATER, toFake: ["Date"] });

        const device = await pair(state.owner);

        await seedSession(device, "later", { creditOverride: 30_000 });
        await mint(device, "later");

        expect(await ledgerRowOf("later")).toMatchObject({ createdAt: LATER, expiresAt: LATER + HOST_TOKEN_TTL_MS });

        await revokeSession(device.deviceId, "later");

        expect(await ledgerRowOf("later")).toMatchObject({ revokedAt: LATER, state: "revoked" });
    });
});

describe("the ledger caps the sum, per organization", () => {
    it("gives concurrent mints of one member budgets that sum to no more than the balance", async () => {
        const device = await pair(state.owner);
        // 100,000 credits are 100,000,000 microdollars; the ceiling is 60,000,000.
        const sessions = ["c1", "c2", "c3", "c4", "c5"];

        for (const id of sessions) {
            await seedSession(device, id, { creditOverride: 100_000 });
        }

        const results = (await Promise.all(sessions.map(async (id) => await mint(device, id)))) as { budget?: number; outcome: string; reason?: string }[];
        const given = results.flatMap((result) => (result.outcome === "minted" ? [result.budget as number] : []));

        expect(given.reduce((sum, budget) => sum + budget, 0)).toBeLessThanOrEqual(100_000_000);
        // 60M and 40M are granted, in whichever order; the rest find nothing left.
        expect(given.toSorted((a, b) => b - a)).toEqual([60_000_000, 40_000_000]);
        expect(results.filter((result) => result.outcome !== "minted").map((result) => result.reason)).toEqual(["no_budget", "no_budget", "no_budget"]);
    });

    it("holds a token that has settled nothing in full, whatever the member has used in calls that are not its own", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "a", { creditOverride: 100_000 });
        await seedSession(device, "b");

        expect(await mint(device, "a")).toMatchObject({ budget: 60_000_000, outcome: "minted" });
        // 40,000 credits of the 100,000 are used by other calls: the credits left are 60,000, and the token, with nothing settled, can still cost 60,000,000.
        await run(async (ctx) => {
            const credits = await ctx.db.memberCredits.findFirst({ where: { organizationId: state.orgId, userId: state.owner } });

            await ctx.db.patch("memberCredits", credits._id, { usedCredits: 40_000 });
        });

        expect(await mint(device, "b")).toEqual({ outcome: "refused", reason: "no_budget" });
    });

    it("counts only the member's tokens in the organization the new one is for", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "in-a", { creditOverride: 100_000 });
        await secondOrganization(device, "in-b", 50_000);

        expect(await mint(device, "in-a")).toMatchObject({ budget: 60_000_000, outcome: "minted" });
        // Organization B has 50,000 credits of its own and none of A's token against them.
        expect(await mint(device, "in-b")).toMatchObject({ budget: 50_000_000, outcome: "minted" });
    });

    it("holds a revoked token's budget, where the gateway gave no numbers, until it has refused it and its last call could have settled", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });

        const device = await pair(state.owner);

        await seedSession(device, "first", { creditOverride: 30_000 });
        await seedSession(device, "second");

        expect(await mint(device, "first")).toMatchObject({ budget: 30_000_000, outcome: "minted" });
        delete fakes.spend[(await ledgerRowOf("first"))?.keyHash];
        await revokeSession(device.deviceId, "first");

        // Revoked, but the gateway has not been told: the token can still be spent, so its budget is not handed out again.
        expect(await mint(device, "second")).toEqual({ outcome: "refused", reason: "no_budget" });

        const row = await ledgerRowOf("first");

        await told(row?._id);

        // Told: its last call may still be running and report its cost.
        vi.setSystemTime(Date.now() + SETTLE_WINDOW_MS - 1000);
        expect(await mint(device, "second")).toEqual({ outcome: "refused", reason: "no_budget" });

        vi.setSystemTime(Date.now() + 2000);
        expect(await mint(device, "second")).toMatchObject({ budget: 30_000_000, outcome: "minted" });
    });

    it("holds the budget, where the gateway gave no numbers, to the token's own expiry while the gateway has not acknowledged the revoke", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });

        const device = await pair(state.owner);

        await seedSession(device, "owed", { creditOverride: 30_000 });
        await seedSession(device, "next");
        await mint(device, "owed");
        delete fakes.spend[(await ledgerRowOf("owed"))?.keyHash];
        await revokeSession(device.deviceId, "owed");

        vi.setSystemTime(Date.now() + HOST_TOKEN_TTL_MS - 1000);
        expect(await mint(device, "next")).toEqual({ outcome: "refused", reason: "no_budget" });

        // Expired, but a call it started a moment before may still report its cost.
        vi.setSystemTime(Date.now() + SETTLE_WINDOW_MS);
        expect(await mint(device, "next")).toEqual({ outcome: "refused", reason: "no_budget" });

        vi.setSystemTime(Date.now() + 2000);
        expect(await mint(device, "next")).toMatchObject({ budget: 30_000_000, outcome: "minted" });
    });

    it("gives a session that asks again its budget: the earlier token is refused first, so it holds nothing it has not spent", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "again", { creditOverride: 200_000 });

        expect(await mint(device, "again")).toMatchObject({ budget: 60_000_000, outcome: "minted" });
        expect(await mint(device, "again")).toMatchObject({ budget: 60_000_000, outcome: "minted" });

        const rows = await ledger();

        expect(rows.map((row) => row.state).toSorted((a, b) => a.localeCompare(b))).toEqual(["active", "revoked"]);
        // The earlier token is revoked at the gateway by its own hash, which names that token alone and not the new one.
        expect(fakes.jobs).toEqual([{ args: { tokenId: rows.find((row) => row.state === "revoked")?._id }, ref: REVOKE_JOB }]);
    });

    it("refuses a re-mint that the balance cannot cover twice where the gateway gave no numbers for the earlier token, and leaves that token revoked", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "tight", { creditOverride: 30_000 });

        expect(await mint(device, "tight")).toMatchObject({ budget: 30_000_000, outcome: "minted" });
        delete fakes.spend[(await ledgerRowOf("tight"))?.keyHash];
        fakes.gatewayCalls.length = 0;

        expect(await mint(device, "tight")).toEqual({ outcome: "refused", reason: "no_budget" });
        // The request passed its checks, so the earlier token was refused at the gateway and revoked in the ledger, which a refused mint does not undo.
        expect(fakes.gatewayCalls.map((call) => call.path)).toContain("/internal/keys/revoke");
        expect((await ledger()).map((row) => row.state)).toEqual(["revoked"]);
    });

    it("holds a pending mint's budget only while it can still be running", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "pending-a", { creditOverride: 100_000 });
        await seedSession(device, "pending-b");

        const now = Date.now();

        // Pending 70,000,000 of the 100,000,000: 30,000,000 is left while its mint could still be running, and a lapsed one holds nothing.
        await seedToken(device, { budget: 70_000_000, heldUntil: now + PENDING_MINT_MS, hostSessionId: "p-fresh", state: "pending" });

        expect(await mint(device, "pending-a")).toMatchObject({ budget: 30_000_000, outcome: "minted" });

        await run(async (ctx) => {
            const rows = (await ctx.db.query("acpGatewayTokens").collect()) as { _id: string }[];

            for (const row of rows) {
                await ctx.db.delete("acpGatewayTokens", row._id);
            }
        });
        await seedToken(device, {
            budget: 70_000_000,
            createdAt: now - PENDING_MINT_MS - 1000,
            heldUntil: now - 1000,
            hostSessionId: "p-lapsed",
            state: "pending",
        });

        expect(await mint(device, "pending-b")).toMatchObject({ budget: 60_000_000, outcome: "minted" });
    });

    it("counts a live token even when more than the read limit of rows that no longer hold budget sit before it", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "past-limit", { creditOverride: 100_000 });

        for (let index = 0; index < 60; index += 1) {
            // Ended a minute ago, so inside the retention window: not pruned, no longer held.
            await seedToken(device, { expiresAt: Date.now() - 120_000, heldUntil: Date.now() - 60_000, state: "revoked" });
        }

        await seedToken(device, { budget: 50_000_000, hostSessionId: "elsewhere" });

        // 100,000,000 microdollars of credits, 50,000,000 held by the live token.
        expect(await mint(device, "past-limit")).toMatchObject({ budget: 50_000_000, outcome: "minted" });
    });

    it("holds back a member whose held rows have reached the limit, so the budget sum is always read in full", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "many", { creditOverride: 1_000_000 });

        const threadId = (await run(async (ctx) => await ctx.db.threads.findFirst({ where: { userId: state.owner } })))._id;

        await run(async (ctx) => {
            for (let index = 0; index < 201; index += 1) {
                await ctx.db.insert("acpGatewayTokens", tokenRow({ deviceId: device.deviceId, threadId }));
            }
        });

        expect(await mint(device, "many")).toEqual({ outcome: "refused", reason: "too_many" });
    });

    it("deletes rows that expired a day ago when the member next mints, so the ledger does not grow without bound", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "old", { creditOverride: 1000 });
        await seedToken(device, { expiresAt: Date.now() - 2 * 24 * 60 * 60 * 1000, hostSessionId: "ancient", keyHash: "ancient", state: "revoked" });
        await mint(device, "old");

        expect((await ledger()).map((row) => row.keyHash)).not.toContain("ancient");
    });
});

describe("the issuer fails or races a revoke", () => {
    it("gives nothing when the gateway does not store the token, frees its budget at once and has the gateway refuse the hash in case it did", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "flaky", { creditOverride: 30_000 });

        fakes.issueStatus = 500;

        expect(await mint(device, "flaky")).toEqual({ outcome: "failed" });
        expect((await ledger())[0]?.state).toBe("revoked");
        expect(fakes.jobs).toHaveLength(1);
        // The failed answer's body was given back, not left unread.
        expect(fakes.cancelledBodies).toBe(1);

        fakes.issueStatus = 201;

        // Nobody was given the abandoned token, so it holds no budget: the next mint of the member is given all of it.
        expect(await mint(device, "flaky")).toMatchObject({ budget: 30_000_000, outcome: "minted" });
    });

    it("gives nothing, and has the gateway refuse the hash after it stored it, when the session ends while the issuer is running", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "raced");

        // The session's revoke arrives while the issuer runs, and its job reaches the gateway before the gateway holds the row: it is told, and done.
        fakes.duringIssue = async () => {
            await revokeSession(device.deviceId, "raced");

            const [row] = await ledger();

            await action(async (ctx) => await ctx.runAction(tokens.revokeGatewayToken, { tokenId: row?._id }));
        };

        expect(await mint(device, "raced")).toEqual({ outcome: "refused", reason: "ended" });

        const [row] = await ledger();

        expect(row?.state).toBe("revoked");
        // The confirmation owes the gateway another refusal, now that the token is stored there.
        expect(await action(async (ctx) => await ctx.runQuery(tokens.gatewayRevokeOwed, { tokenId: row?._id }))).toEqual({ keyHash: row?.keyHash });
        expect(fakes.jobs.filter((job) => job.ref === REVOKE_JOB)).toHaveLength(2);

        await action(async (ctx) => await ctx.runAction(tokens.revokeGatewayToken, { tokenId: row?._id }));

        // Issue, the first refusal (before the row was stored), the second (after it).
        expect(fakes.gatewayCalls.map((call) => call.path)).toEqual(["/internal/keys", "/internal/keys/revoke", "/internal/keys/revoke"]);
        expect(fakes.gatewayCalls.at(-1)?.body).toEqual({ keyHash: row?.keyHash });
        // A token that was never given holds no budget.
        expect(row?.heldUntil).toBeLessThanOrEqual(Date.now());
    });
});
