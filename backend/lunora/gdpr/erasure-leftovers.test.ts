/* eslint-disable unicorn/no-await-expression-member */
/** Rows that name a deleted person although no walk over their own data reaches them. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { deleteUserFiles, revokeUserSessions } from "./steps/deletion-steps";
import { deleteUserThreadInvites, purgeUserDocumentHistory, stopUserInboundRuns } from "./steps/residual-deletion-steps";

const USER = "user-1";
const EMAIL = "user@example.com";
const FRIEND = "friend-1";

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const run = async <T>(callback: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(callback as never)) as T;

const drain = async (step: unknown, args: Record<string, unknown>): Promise<void> => {
    for (let round = 0; round < 20; round += 1) {
        const { hasMore } = await run(async (ctx) => (await ctx.runMutation(step, args)) as { hasMore: boolean });

        if (!hasMore) {
            return;
        }
    }

    throw new Error("still had rows after 20 rounds");
};

describe("the invites to chats", () => {
    it("go when they name the person as owner, maker, guest or address, whatever their status and although the chat is gone", async () => {
        const invite = async (fields: Record<string, unknown>) =>
            await run(
                async (ctx) =>
                    await ctx.db.insert("threadInvites", {
                        expiresAt: 1,
                        invitedBy: FRIEND,
                        invitedEmail: "someone@example.com",
                        inviteToken: `t-${String(Math.random())}`,
                        ownerId: FRIEND,
                        permission: "read",
                        status: "pending",
                        threadId: "gone",
                        ...fields,
                    }),
            );

        // More than one batch.
        for (let index = 0; index < 20; index += 1) {
            await invite({ invitedBy: USER, ownerId: USER, status: "revoked" });
        }

        await invite({ invitedBy: USER });
        await invite({ acceptedBy: USER, status: "accepted" });
        await invite({ invitedEmail: EMAIL });

        const kept = await invite({ acceptedBy: "someone-else", status: "accepted" });

        await drain(deleteUserThreadInvites, { userEmail: " User@Example.com ", userId: USER });

        expect(await run(async (ctx) => (await ctx.db.threadInvites.findMany({})).page.map((row: { _id: string }) => row._id))).toStrictEqual([kept]);
    });
});

describe("the change history", () => {
    const history = async (): Promise<Record<string, unknown>[]> => await run(async (ctx) => (await ctx.db.documentHistory.findMany({})).page);

    it("of the person's files goes with them, the entries the erasure itself writes included", async () => {
        await run(async (ctx) => {
            await ctx.db.insert("files", { key: "vault/1", mimeType: "application/pdf", name: "my-payslip.pdf", size: 1, userId: USER });
        });
        await drain(deleteUserFiles, { userId: USER });

        expect((await history()).length).toBeGreaterThan(0);

        await drain(purgeUserDocumentHistory, { userId: USER });

        expect(await history()).toStrictEqual([]);
    });

    it("never holds the address of an invited person, or what a verification is for", async () => {
        await run(async (ctx) => {
            await ctx.db.insert("invitation", {
                createdAt: 1,
                email: "invited@example.com",
                expiresAt: 1,
                inviterId: FRIEND,
                organizationId: "org-1",
                role: "member",
                status: "pending",
            });
            await ctx.db.insert("verification", {
                createdAt: 1,
                expiresAt: 1,
                identifier: "sign-in@example.com",
                updatedAt: 1,
                value: "code:sign-in@example.com",
            });
        });

        const entries = await history();

        expect(new Set(entries.map((entry) => entry["tableName"]))).toStrictEqual(new Set(["invitation", "verification"]));
        expect(JSON.stringify(entries)).not.toContain("@example.com");
    });
});

describe("what could start a run or sign in during the erasure", () => {
    it("goes in the first steps: API keys with the sessions, then routines and messenger connections", async () => {
        await run(async (ctx) => {
            for (const userId of [USER, FRIEND]) {
                await ctx.db.insert("apikey", {
                    configId: "default",
                    createdAt: 1,
                    enabled: true,
                    key: `hash-${userId}`,
                    referenceId: userId,
                    updatedAt: 1,
                });
                await ctx.db.insert("messengerConnections", { platform: "slack", platformChatId: "C1", platformUserId: "U1", userId });
                await ctx.db.insert("triggers", {
                    createdAt: 1,
                    enabled: true,
                    inputTemplate: "Say hello",
                    name: "Morning",
                    type: "schedule",
                    updatedAt: 1,
                    userId,
                });
            }

            await ctx.runMutation(revokeUserSessions, { userId: USER });
        });
        await drain(stopUserInboundRuns, { userId: USER });

        const owners = await run(async (ctx) => {
            return {
                connections: (await ctx.db.query("messengerConnections").collect()).map((row: { userId: string }) => row.userId),
                keys: (await ctx.db.apikey.findMany({})).page.map((row: { referenceId: string }) => row.referenceId),
                triggers: (await ctx.db.query("triggers").collect()).map((row: { userId: string }) => row.userId),
            };
        });

        expect(owners).toStrictEqual({ connections: [FRIEND], keys: [FRIEND], triggers: [FRIEND] });
    });
});
