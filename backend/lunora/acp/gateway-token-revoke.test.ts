/**
 * What ends a host session's gateway token (acp/gateway-token.ts, acp/gateway-token-eligibility.ts, acp/lib/gateway-token.ts): the revoke job and its
 * retries, the session, its thread and its computer, a member who is no longer allowed to run agents for the organization, and a queue that is down.
 * Against the in-memory harness with a fake gateway; minting is `gateway-token.test.ts`.
 */
/* eslint-disable unicorn/no-await-expression-member -- reads a field off a row just awaited */
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
    action,
    as,
    fakes,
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
import { patchRow } from "../lib/patch";
import { runInShard } from "../lib/shard-context";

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

const devices = await import("../devices/functions");
const tokens = await import("./gateway-token");
const eligibility = await import("./gateway-token-eligibility");
const { applyHostEvents } = await import("./ingest");
const { deleteSessionsOfThread } = await import("./functions");
const { deleteSessionRow, endSessionRow } = await import("./lib/sessions");
const { endSignInsOfSuspendedAccount } = await import("../auth/account-access");
const { REDRIVE_AFTER_MS, redriveOwedRevokes, revokeTokensOfUser, SETTLE_WINDOW_MS } = await import("./lib/gateway-token");

/** What the queue was asked to run, by the key the procedure is registered under. */
const REVOKE_JOB = "acp_gateway_token:revokeGatewayToken";
const CHECK_JOB = "acp_gateway_token_eligibility:revokeIneligibleHostTokens";
const FAN_OUT_JOB = "acp_gateway_token_eligibility:fanOutOrganizationHostTokens";

const revokeJob = async (tokenId: string) => await action(async (ctx) => await ctx.runAction(tokens.revokeGatewayToken, { tokenId }));

/** A minted, live token for `sessionId` on `device`, with the jobs it queued forgotten. */
const liveToken = async (device: { deviceId: string; secret: string; userId: string }, sessionId: string, seed: Parameters<typeof seedSession>[2] = {}) => {
    const { sessionRow } = await seedSession(device, sessionId, seed);

    await mint(device, sessionId);
    fakes.jobs.length = 0;

    return sessionRow;
};

const runCheck = async (userId: string, organizationId = state.orgId) =>
    await action(async (ctx) => await ctx.runMutation(eligibility.revokeIneligibleHostTokens, { organizationId, userId }));

beforeEach(async () => {
    await setup();
    await registerModules();
});

afterEach(teardown);

/** The job a suspension queues, and the sweep of the person's shard. */
const revokeOfClosed = async (userId: string) =>
    await runInShard(userId, async () => await run(async (ctx) => await ctx.runMutation(eligibility.revokeTokensOfClosedAccount, {})));

describe("a suspended account", () => {
    it("keeps its tokens revoked when its sign-ins cannot be ended, since the two are no longer one transaction", async () => {
        const laptop = await pair(state.owner);
        const endSignIns = async () => await run(async (ctx) => await ctx.runMutation(endSignInsOfSuspendedAccount, { userId: state.owner }));

        await liveToken(laptop, "s1");
        await run(async (ctx) => await ctx.db.patch("user", state.owner, { banned: true }));

        // The job that deletes sessions has no part in the revoke: what it did there would go with a delete that fails.
        await endSignIns();
        await expect(ledgerRowOf("s1")).resolves.toMatchObject({ state: "active" });

        await revokeOfClosed(state.owner);
        await run(
            async (ctx) => await ctx.db.insert("session", { createdAt: 1, expiresAt: 9_999_999_999_999, token: "t1", updatedAt: 1, userId: state.owner }),
        );

        const { prepare } = DatabaseSync.prototype;

        vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function failingPrepare(this: DatabaseSync, sql: string) {
            if (sql.startsWith('DELETE FROM "session"')) {
                throw new Error("D1 is down");
            }

            return prepare.call(this, sql);
        });

        await expect(endSignIns()).rejects.toThrow("D1 is down");
        await expect(ledgerRowOf("s1")).resolves.toMatchObject({ revokePendingSince: expect.any(Number), state: "revoked" });
    });

    it("leaves an expired token as it is", async () => {
        const row = await seedToken(await pair(state.owner), { expiresAt: Date.now() - 1000 });

        await run(async (ctx) => await ctx.db.patch("user", state.owner, { banned: true }));
        await run(async (ctx) => await revokeTokensOfUser(ctx, state.owner, Date.now()));

        await expect(ledger()).resolves.toMatchObject([{ _id: row._id, state: "active" }]);
        expect(fakes.jobs).toEqual([]);
    });

    it("has the tokens of all its computers refused at the gateway, and only while it is suspended", async () => {
        const laptop = await pair(state.owner);
        const desktop = await pair(state.owner);
        const elsewhere = await pair(state.other);
        const suspend = async () => await revokeOfClosed(state.owner);
        const isLive = async (sessionId: string) => {
            const row = (await ledgerRowOf(sessionId)) as { keyHash: string; state: string };

            return { atGateway: fakes.spend[row.keyHash]?.isActive ?? true, state: row.state };
        };

        await liveToken(laptop, "s1");
        await liveToken(desktop, "s2");
        await liveToken(elsewhere, "s3");

        await suspend();
        expect(fakes.jobs).toEqual([]);

        await run(async (ctx) => await ctx.db.patch("user", state.owner, { banned: true }));
        await suspend();

        for (const sessionId of ["s1", "s2"]) {
            const row = (await ledgerRowOf(sessionId)) as { _id: string };

            await revokeJob(row._id);
            await expect(isLive(sessionId)).resolves.toEqual({ atGateway: false, state: "revoked" });
        }

        expect(fakes.jobs).toHaveLength(2);
        await expect(isLive("s3")).resolves.toEqual({ atGateway: true, state: "active" });
    });
});

describe("a gateway that refuses a revoke for longer than the queue tries", () => {
    /** The shard's next wake, taken as the root's dispatch takes it. */
    const takeWake = async (): Promise<number | undefined> =>
        await run(async (ctx) => {
            const row = await ctx.db.shardActivity.findFirst({ where: { shardKey: state.owner } });

            if (row) {
                await patchRow(ctx.db, "shardActivity", row, { nextDueAt: undefined });
            }

            return row?.nextDueAt;
        });
    const sweep = async () => await runInShard(state.owner, async () => await action(async (ctx) => await ctx.runMutation(tokens.sweepGatewayRevokes, {})));

    beforeEach(() => {
        vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    });

    it("is asked again every few minutes until it accepts, and then the shard is left asleep", async () => {
        const device = await pair(state.owner);

        await liveToken(device, "s1");
        await takeWake();
        await action(async (ctx) => await ctx.runMutation(tokens.revokeHostGatewaySession, { deviceId: device.deviceId, sessionId: "s1" }));

        const { _id: tokenId } = (await ledgerRowOf("s1")) as { _id: string };

        fakes.revokeStatus = 503;

        for (let round = 0; round < 3; round += 1) {
            expect(fakes.jobs).toEqual([{ args: { tokenId }, ref: REVOKE_JOB }]);
            fakes.jobs.length = 0;

            for (let delivery = 0; delivery < 3; delivery += 1) {
                await expect(revokeJob(tokenId)).rejects.toThrow("The gateway refused a token revoke");
            }

            const wake = await takeWake();

            expect(wake).toBe(Date.now() + REDRIVE_AFTER_MS);
            vi.setSystemTime(wake!);
            await sweep();
        }

        fakes.revokeStatus = 200;
        fakes.jobs.length = 0;
        await revokeJob(tokenId);
        vi.setSystemTime((await takeWake())!);

        await expect(sweep()).resolves.toEqual({ queued: 0 });
        expect(fakes.jobs).toEqual([]);
        await expect(takeWake()).resolves.toBeUndefined();
    });

    it("is not asked any more once the token has expired", async () => {
        const row = await seedToken(await pair(state.owner), { revokePendingSince: Date.now(), state: "revoked" });

        await takeWake();
        vi.setSystemTime(row.expiresAt + 1);

        await expect(sweep()).resolves.toEqual({ queued: 0 });
        await expect(takeWake()).resolves.toBeUndefined();
    });
});

describe("the revoke job", () => {
    const revokedRow = async (device: Awaited<ReturnType<typeof pair>>, sessionId: string) => {
        await liveToken(device, sessionId);
        fakes.gatewayCalls.length = 0;
        fakes.cancelledBodies = 0;
        await action(async (ctx) => await ctx.runMutation(tokens.revokeHostGatewaySession, { deviceId: device.deviceId, sessionId }));

        return (await ledgerRowOf(sessionId)) as Record<string, any>;
    };

    it("tells the gateway to refuse the token by its hash, and marks the row told", async () => {
        const device = await pair(state.owner);
        const row = await revokedRow(device, "r1");

        await revokeJob(row._id);

        expect(fakes.gatewayCalls).toEqual([{ body: { keyHash: row.keyHash }, path: "/internal/keys/revoke" }]);
        expect(fakes.cancelledBodies).toBe(1);

        const told = (await ledgerRowOf("r1")) as Record<string, any>;

        expect(told.revokePendingSince).toBeUndefined();
        // Told now: the budget counts for the settle window more, never past what it already held.
        expect(told.heldUntil).toBeLessThanOrEqual(Date.now() + SETTLE_WINDOW_MS);

        // A redelivery finds nothing owed.
        await revokeJob(row._id);

        expect(fakes.gatewayCalls).toHaveLength(1);
    });

    it("throws when the gateway fails, leaving the row owed and its budget held, so the queue retries it", async () => {
        const device = await pair(state.owner);
        const row = await revokedRow(device, "r2");

        fakes.revokeStatus = 503;

        await expect(revokeJob(row._id)).rejects.toThrow("refused a token revoke");
        expect(fakes.cancelledBodies).toBe(1);
        expect(await ledgerRowOf("r2")).toMatchObject({ heldUntil: row.heldUntil, revokePendingSince: row.revokePendingSince });

        fakes.revokeStatus = 200;
        await revokeJob(row._id);

        expect((await ledgerRowOf("r2"))?.revokePendingSince).toBeUndefined();
    });

    it("does not call the gateway for a token that is still live", async () => {
        const device = await pair(state.owner);

        await liveToken(device, "live");
        fakes.gatewayCalls.length = 0;
        await revokeJob((await ledger())[0]?._id);

        expect(fakes.gatewayCalls).toEqual([]);
    });
});

describe("a revoke the queue gave up on", () => {
    it("is queued again by the shard sweep once it is old enough, and only while the gateway still owes it and the token has not expired", async () => {
        const device = await pair(state.owner);
        const now = Date.now();
        const owed = (over: Record<string, unknown>) => seedToken(device, { revokePendingSince: now - REDRIVE_AFTER_MS - 1000, state: "revoked", ...over });

        const old = await owed({});

        await owed({ revokePendingSince: now - 1000 });
        await owed({ revokePendingSince: undefined });
        await owed({ expiresAt: now - 1000 });
        await seedToken(device, { revokePendingSince: undefined });

        const queued = await run(async (ctx) => await redriveOwedRevokes(ctx, now));

        expect(queued).toEqual({ nextWakeAt: now - 1000 + REDRIVE_AFTER_MS, queued: 1 });
        expect(fakes.jobs).toEqual([{ args: { tokenId: old._id }, ref: REVOKE_JOB }]);

        // That job has its own time now: a sweep right after it sends no second one.
        expect(await action(async (ctx) => await ctx.runMutation(tokens.sweepGatewayRevokes, {}))).toMatchObject({ queued: 0 });
    });

    it("gets the gateway told when the job runs again, and then is not owed any more", async () => {
        const device = await pair(state.owner);
        const row = await seedToken(device, { revokePendingSince: Date.now() - REDRIVE_AFTER_MS - 1000, state: "revoked" });

        await action(async (ctx) => await ctx.runMutation(tokens.sweepGatewayRevokes, {}));
        await revokeJob(row._id);
        fakes.jobs.length = 0;

        expect(await action(async (ctx) => await ctx.runMutation(tokens.sweepGatewayRevokes, {}))).toEqual({ queued: 0 });
    });
});

describe("a queue that is down", () => {
    it("does not stop an unpair or a session end: the rows are revoked and the sweep queues the gateway's refusal later", async () => {
        const desktop = await pair(state.owner);
        const sessionRow = await liveToken(desktop, "on-desktop");
        const other = await pair(state.owner);

        await liveToken(other, "on-other");
        fakes.rejectQueue = true;

        await run(async (ctx) => await endSessionRow(ctx, await ctx.db.get("acpSessions", sessionRow), Date.now()));
        await as(state.owner).mutation(devices.revokeDevice as never, { deviceId: other.deviceId } as never);

        expect((await ledger()).map((row) => row.state)).toEqual(["revoked", "revoked"]);
        expect(await run(async (ctx) => await ctx.db.devices.findFirst({ where: { _id: other.deviceId } }))).toBeNull();
        expect(fakes.jobs).toEqual([]);

        // The queue is back, and the revokes are old enough to be queued again.
        fakes.rejectQueue = false;
        await run(async (ctx) => {
            const rows = (await ctx.db.query("acpGatewayTokens").collect()) as { _id: string }[];

            for (const row of rows) {
                await ctx.db.patch("acpGatewayTokens", row._id, { revokePendingSince: Date.now() - REDRIVE_AFTER_MS - 1000 });
            }
        });
        await action(async (ctx) => await ctx.runMutation(tokens.sweepGatewayRevokes, {}));

        expect(fakes.jobs.filter((job) => job.ref === REVOKE_JOB)).toHaveLength(2);
    });
});

describe("what ends a token", () => {
    it("ends with its session, whichever path ends the session", async () => {
        const device = await pair(state.owner);
        const sessionRow = await liveToken(device, "ends");

        await run(async (ctx) => await endSessionRow(ctx, await ctx.db.get("acpSessions", sessionRow), Date.now()));

        expect((await ledger())[0]?.state).toBe("revoked");
        expect(fakes.jobs).toHaveLength(1);
    });

    it("ends with a session that a hard-deleted thread leaves behind, and with a session removed for good", async () => {
        const device = await pair(state.owner);
        const { sessionRow } = await seedSession(device, "removed");

        await mint(device, "removed");
        fakes.jobs.length = 0;
        await run(async (ctx) => await deleteSessionRow(ctx, await ctx.db.get("acpSessions", sessionRow), Date.now()));

        expect((await ledger())[0]?.state).toBe("revoked");
        expect(await run(async (ctx) => await ctx.db.get("acpSessions", sessionRow))).toBeNull();
        expect(fakes.jobs).toHaveLength(1);
    });

    it("ends with its thread when the thread is deleted for good", async () => {
        const device = await pair(state.owner);
        const { threadId } = await seedSession(device, "deleted");

        await mint(device, "deleted");
        fakes.jobs.length = 0;
        await action(async (ctx) => await ctx.runMutation(deleteSessionsOfThread, { threadId }));

        expect((await ledger())[0]?.state).toBe("revoked");
        expect(fakes.jobs).toHaveLength(1);
    });

    it("ends when the session is reopened after its thread was deleted in the app", async () => {
        const device = await pair(state.owner);
        const { threadId } = await seedSession(device, "reopened");

        await mint(device, "reopened");
        fakes.jobs.length = 0;
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { deleted: true }));

        const open = { agentKey: "neore", agentLabel: "Neore", folderId: "f1", folderLabel: "neore", kind: "session_open" };

        await action(async (ctx) => await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [open], sessionId: "reopened" }));

        expect((await ledger())[0]?.state).toBe("revoked");
        expect(fakes.jobs).toHaveLength(1);
    });

    it("ends when an import finds the stale session of a thread that is gone", async () => {
        const device = await pair(state.owner);
        const { sessionRow, threadId } = await seedSession(device, "stale-import");

        await mint(device, "stale-import");
        fakes.jobs.length = 0;
        await run(async (ctx) => {
            await ctx.db.patch("acpSessions", sessionRow, { nativeSessionId: "native-1" });
            await ctx.db.delete("threads", threadId);
        });

        const open = { agentKey: "neore", agentLabel: "Neore", folderId: "f1", folderLabel: "neore", kind: "import_open", nativeSessionId: "native-1" };

        await action(async (ctx) => await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [open], sessionId: "import-new" }));

        expect((await ledger())[0]?.state).toBe("revoked");
        expect(await run(async (ctx) => await ctx.db.get("acpSessions", sessionRow))).toBeNull();
    });

    it("ends when the computer is unpaired from the web, and so does a server held by it", async () => {
        const desktop = await pair(state.owner);
        const server = await pair(state.owner);

        await run(async (ctx) => await ctx.db.patch("devices", server.deviceId, { viaDeviceId: desktop.deviceId }));
        await liveToken(desktop, "on-desktop");
        await liveToken(server, "on-server");

        await as(state.owner).mutation(devices.revokeDevice as never, { deviceId: desktop.deviceId } as never);

        expect((await ledger()).map((row) => row.state)).toEqual(["revoked", "revoked"]);
        expect(fakes.jobs).toHaveLength(2);
    });

    it("ends when only a server is removed, and leaves the computer's own tokens", async () => {
        const desktop = await pair(state.owner);
        const server = await pair(state.owner);

        await run(async (ctx) => await ctx.db.patch("devices", server.deviceId, { viaDeviceId: desktop.deviceId }));
        await liveToken(desktop, "stays");
        await liveToken(server, "goes");

        await as(state.owner).mutation(devices.revokeDevice as never, { deviceId: server.deviceId } as never);

        const states = Object.fromEntries((await ledger()).map((row) => [row.hostSessionId, row.state]));

        expect(states).toEqual({ goes: "revoked", stays: "active" });
    });

    it("ends with the computer even when no session row names it any more", async () => {
        const device = await pair(state.owner);

        await seedToken(device, { hostSessionId: "no-session-row" });
        await as(state.owner).mutation(devices.revokeDevice as never, { deviceId: device.deviceId } as never);

        expect((await ledger())[0]?.state).toBe("revoked");
        expect(fakes.jobs).toHaveLength(1);
    });
});

describe("a session is its computer and its id", () => {
    it("is not ended, minted over or revoked by another computer of the same account that names the same session id", async () => {
        const mine = await pair(state.owner);
        const sibling = await pair(state.owner);

        await liveToken(mine, "shared-name");
        await liveToken(sibling, "shared-name");
        // The session on the other computer opened after this one's mint, and its own mint left this one's token as it was.

        const stateOf = async (device: { deviceId: string }, hostSessionId: string) =>
            (await ledger()).find((row) => row.deviceId === device.deviceId && row.hostSessionId === hostSessionId)?.state;

        // A mint on one computer left the other's alone.
        expect([await stateOf(mine, "shared-name"), await stateOf(sibling, "shared-name")]).toEqual(["active", "active"]);

        await action(async (ctx) => await ctx.runMutation(tokens.revokeHostGatewaySession, { deviceId: mine.deviceId, sessionId: "shared-name" }));

        expect([await stateOf(mine, "shared-name"), await stateOf(sibling, "shared-name")]).toEqual(["revoked", "active"]);

        const siblingSession = await run(async (ctx) => await ctx.db.acpSessions.findFirst({ where: { deviceId: sibling.deviceId } }));

        // Nor does the end of the session on the other computer.
        await run(async (ctx) => await endSessionRow(ctx, siblingSession, Date.now()));

        expect([await stateOf(mine, "shared-name"), await stateOf(sibling, "shared-name")]).toEqual(["revoked", "revoked"]);
    });
});

describe("a member who may no longer run agents for the organization", () => {
    it("keeps the tokens of a member who is still allowed", async () => {
        const device = await pair(state.owner);

        await liveToken(device, "allowed");

        expect(await runCheck(state.owner)).toEqual({ revoked: 0 });
        expect((await ledger())[0]?.state).toBe("active");
    });

    it("ends the tokens of a member who left or was removed, whatever their budget left", async () => {
        const device = await pair(state.owner);

        await liveToken(device, "removed-member");
        await run(async (ctx) => {
            const member = await ctx.db.member.findFirst({ where: { organizationId: state.orgId, userId: state.owner } });

            await ctx.db.delete("member", member._id);
        });

        expect(await runCheck(state.owner)).toEqual({ revoked: 1 });
        expect((await ledger())[0]?.state).toBe("revoked");
        expect(fakes.jobs).toEqual([{ args: { tokenId: (await ledger())[0]?._id }, ref: REVOKE_JOB }]);
    });

    it("ends the tokens of a member the organization's sign-in rule shuts out, and keeps those of one with a second factor", async () => {
        const device = await pair(state.owner);

        await liveToken(device, "rule");
        await run(async (ctx) => {
            await ctx.db.insert("organizationSecurity", { organizationId: state.orgId, revision: 1, signInRule: "strong", updatedAt: 1 });
        });

        await run(async (ctx) => await ctx.db.patch("user", state.owner, { twoFactorEnabled: true }));
        await expect(runCheck(state.owner)).resolves.toStrictEqual({ revoked: 0 });

        await run(async (ctx) => await ctx.db.patch("user", state.owner, { twoFactorEnabled: false }));
        await expect(runCheck(state.owner)).resolves.toStrictEqual({ revoked: 1 });
    });

    it("ends the tokens of every member of a deleted organization, whether or not the member rows are still there", async () => {
        const device = await pair(state.owner);

        await liveToken(device, "org-deleted");
        // The organization is gone but the member row has not been cleaned up: it is the organization's existence that is judged.
        await run(async (ctx) => await ctx.db.delete("organization", state.orgId));

        expect(await runCheck(state.owner)).toEqual({ revoked: 1 });
        expect((await ledger())[0]?.state).toBe("revoked");
    });

    it("ends the tokens of a member whose organization lowered its cap from auto, and no one else's tokens in another organization", async () => {
        const device = await pair(state.owner);

        await liveToken(device, "cap-lowered");

        const elsewhere = await run(async (ctx) => await ctx.db.insert("organization", { baseTier: "pro", createdAt: 0, name: "Else", slug: "else" }));

        await seedToken(device, { organizationId: elsewhere });
        await run(async (ctx) =>
            ctx.db.insert("organizationPolicies", {
                document: JSON.stringify({ permissionCap: "ask", schemaVersion: 1 }),
                organizationId: state.orgId,
                revision: 1,
                schemaVersion: 1,
                updatedAt: Date.now(),
            }),
        );

        expect(await runCheck(state.owner)).toEqual({ revoked: 1 });

        const byOrganization = Object.fromEntries((await ledger()).map((row) => [row.organizationId, row.state]));

        expect(byOrganization).toEqual({ [elsewhere]: "active", [state.orgId]: "revoked" });
    });

    it("queues a check for every member with a credit record, a page at a time and each once", async () => {
        const device = await pair(state.owner);

        await liveToken(device, "fan-out");
        await run(async (ctx) => {
            for (let index = 0; index < 119; index += 1) {
                await ctx.db.insert("memberCredits", {
                    creditOverride: 1,
                    memberId: `m${String(index)}`,
                    organizationId: state.orgId,
                    usedCredits: 0,
                    userId: `user-${String(index)}`,
                });
            }
        });

        let cursor: string | undefined;
        let pages = 0;

        do {
            pages += 1;

            const before = fakes.jobs.length;

            await action(
                async (ctx) => await ctx.runMutation(eligibility.fanOutOrganizationHostTokens, { organizationId: state.orgId, ...(cursor && { cursor }) }),
            );

            cursor = (fakes.jobs.slice(before).find((job) => job.ref === FAN_OUT_JOB)?.args as { cursor?: string } | undefined)?.cursor;
        } while (cursor !== undefined);

        const checked = fakes.jobs.filter((job) => job.ref === CHECK_JOB).map((job) => (job.args as { userId: string }).userId);

        // 120 credit records, more than a page of them: every one is queued, once.
        expect(pages).toBeGreaterThan(2);
        expect(checked).toHaveLength(120);
        expect(new Set(checked).size).toBe(120);
        expect(checked).toContain(state.owner);
    });

    it("names the member a membership route returned, and never fails the route when the queue is down", async () => {
        expect(eligibility.memberOfChange({ member: { organizationId: "o", userId: "u1" } })).toBe("u1");
        expect(eligibility.memberOfChange({ organizationId: "o", userId: "u2" })).toBe("u2");
        expect(eligibility.memberOfChange({ member: {} })).toBeUndefined();
        expect(eligibility.memberOfChange(null)).toBeUndefined();

        fakes.rejectQueue = true;

        await expect(eligibility.queueMemberHostTokenCheck(state.orgId, state.owner)).resolves.toBeUndefined();
        await expect(eligibility.queueOrganizationHostTokenCheck(state.orgId)).resolves.toBeUndefined();
    });
});
