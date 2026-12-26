/**
 * A deleted chat takes along what its coding agent kept: the sessions (with the last plan and terminal commands), the file checkpoints of its
 * turns and the hand-off state. A chat deleted for good by any path ends in the chat's own deletion, so the rows go there, not in one caller.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { _deletePageForThreadId } from "../agent/threads";
import schema from "../schema";

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const byId = (a: string, b: string): number => a.localeCompare(b);

const TABLES = ["acpSessions", "acpCheckpoints", "acpHandoffWork"] as const;

/** A host chat with a session, `checkpoints` file checkpoints and a hand-off row, for `userId`. */
const seed = async (userId: string, name: string, checkpoints = 1): Promise<string> =>
    await harness.run(async (ctx: any) => {
        const deviceId = await ctx.db.insert("devices", { createdAt: 0, encryptedSecret: "x", name: "Laptop", platform: "linux", userId });
        const threadId = await ctx.db.insert("threads", { runner: "host", status: "active", title: name, userId });
        const sessionId = await ctx.db.insert("acpSessions", {
            agentKey: "claude",
            agentLabel: "Claude Code",
            createdAt: 1,
            deviceId,
            folderId: "f",
            folderLabel: "neore",
            hostSessionId: `host-${name}`,
            status: "idle",
            threadId,
            updatedAt: 1,
            userId,
        });

        for (let index = 0; index < checkpoints; index += 1) {
            await ctx.db.insert("acpCheckpoints", {
                capturedAt: index,
                checkpointId: `${name}-${String(index)}`,
                deviceId,
                folderId: "f",
                messageId: `m${String(index)}`,
                sessionId,
                state: "ready",
                threadId,
                turnId: `t${String(index)}`,
                userId,
            });
        }

        await ctx.db.insert("acpHandoffWork", {
            branch: "neore/branch",
            callId: `call-${name}`,
            createdAt: 1,
            handoffId: "h1",
            repoKey: "key",
            requestId: `request-${name}`,
            sessionId,
            sourceDeviceId: deviceId,
            sourceFolderId: "f",
            targetAgentKey: "claude",
            targetDeviceId: deviceId,
            targetFolderId: "f",
            threadId,
            updatedAt: 1,
            userId,
            worktreeId: "w1",
        });

        return threadId as string;
    });

const threadIdsLeft = async (): Promise<Record<(typeof TABLES)[number], string[]>> =>
    await harness.run(async (ctx: any) => {
        const left = {} as Record<(typeof TABLES)[number], string[]>;

        for (const table of TABLES) {
            const rows = await ctx.db.query(table).collect();

            left[table] = rows.map((row: { threadId: string }) => row.threadId).toSorted(byId);
        }

        return left;
    });

const deleteThread = async (threadId: string): Promise<number> => {
    let cursor: string | null | undefined;

    for (let round = 1; round <= 20; round += 1) {
        const page = await harness.run(async (ctx: any) => await ctx.runMutation(_deletePageForThreadId, { cursor: cursor ?? undefined, threadId }));

        if (page.isDone) {
            return round;
        }

        cursor = page.cursor;
    }

    throw new Error("the chat's deletion did not finish in 20 pages");
};

describe("deleting a chat that ran a coding agent", () => {
    it("deletes its sessions, checkpoints and hand-off rows", async () => {
        const doomed = await seed("owner", "doomed");

        await deleteThread(doomed);

        expect(await threadIdsLeft()).toStrictEqual({ acpCheckpoints: [], acpHandoffWork: [], acpSessions: [] });
    });

    it("leaves the same person's other chat and another person's chat alone", async () => {
        const doomed = await seed("owner", "doomed");
        const sameOwner = await seed("owner", "same-owner");
        const stranger = await seed("stranger", "stranger");

        await deleteThread(doomed);

        const left = await threadIdsLeft();
        const kept = [sameOwner, stranger].toSorted(byId);

        expect(left).toStrictEqual({ acpCheckpoints: kept, acpHandoffWork: kept, acpSessions: kept });
    });

    it("takes every checkpoint of a chat with more than one batch of them, over several pages", async () => {
        const doomed = await seed("owner", "doomed", 230);
        const other = await seed("owner", "other", 3);

        const pages = await deleteThread(doomed);

        expect(pages).toBeGreaterThan(1);

        const left = await threadIdsLeft();

        expect(left.acpCheckpoints).toStrictEqual([other, other, other]);
        expect(left.acpSessions).toStrictEqual([other]);
    });

    it("records the session as gone before it takes the row, so a redelivered open is told it is over", async () => {
        const doomed = await seed("owner", "doomed");

        await deleteThread(doomed);

        const claims = await harness.run(async (ctx: any) => await ctx.db.query("idempotencyClaims").collect());

        expect(claims.filter((claim: { scope: string }) => claim.scope === "host-session-gone")).toHaveLength(1);
    });
});
