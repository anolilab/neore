/* eslint-disable unicorn/no-await-expression-member -- the assertions read one field of an awaited result */
/**
 * Redeeming a thread invite only ever raises access: a grantee who redeems a
 * weaker link keeps what they have, and one who redeems a stronger link gets it.
 * Lowering access goes through the grant editors.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";

import { claimThreadPurge } from "../agent/grant-revision";
import { updateThreadAccess, updateThreadInvite } from "../agent/sharing";
import { systemDb } from "../lib/rls/scope";
import { deleteShardRoute, setShardRoute } from "../lib/shard-routes";
import schema from "../schema";
import { setThreadFollowState } from "./follows/functions";
import { acceptThreadInvite, createThreadInvite, getThreadInvites, removeThreadAccess, revokeThreadInvite } from "./sharing";

const registry = vi.hoisted(() => new Map<string, unknown>());
/** The invitee's id, for the mocks hoisted above the test's own state. */
const GRANTEE_ID = vi.hoisted(() => {
    return { value: "" };
});
/** Runs right after the accept's grant and follow writes, before its second merge check: where a merge mark can land. */
const afterFollow = vi.hoisted(() => {
    return { run: undefined as ((context: any) => Promise<void>) | undefined };
});
/**
 * The follow rows the accept wrote and the ones it took back. In production each committed on its own; the harness
 * keeps them in the caller's transaction, which a refusal rolls back, so the calls are what is checked.
 */
const follows = vi.hoisted(() => {
    return { after: [] as (string | null)[], removed: [] as unknown[], written: [] as unknown[] };
});

vi.mock("./follows/functions", async (importOriginal) => {
    const original = await importOriginal<typeof import("./follows/functions")>();

    return {
        ...original,
        ensureThreadFollowDefault: async (...args: Parameters<typeof original.ensureThreadFollowDefault>) => {
            const written = await original.ensureThreadFollowDefault(...args);

            if (args[1].userId === GRANTEE_ID.value) {
                follows.written.push(written);
            }

            await afterFollow.run?.(args[0]);

            return written;
        },
        withdrawThreadFollowDefault: async (...args: Parameters<typeof original.withdrawThreadFollowDefault>) => {
            follows.removed.push(args[1]);

            const withdrawn = await original.withdrawThreadFollowDefault(...args);
            // The row as the take-back left it, read in its transaction: the harness rolls the refused accept back after.
            const row = await args[0].db.threadFollows.findFirst({ consistency: "primary", where: { _id: args[1].id } });

            follows.after.push(row?.state ?? null);

            return withdrawn;
        },
    };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

beforeAll(async () => {
    registerModule(registry, "chat_sharing", await import("./sharing"));
    registerModule(registry, "agent_sharing", await import("../agent/sharing"));
    registerModule(registry, "agent_followup_suggestions", await import("../agent/followup-suggestions"));
    registerModule(registry, "chat_follows_functions", await import("./follows/functions"));
});

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId
                ? {
                      activeOrganization: null,
                      email: `${context.auth.userId}@example.com`,
                      id: context.auth.userId,
                      isAdmin: false,
                      name: context.auth.userId,
                      userId: context.auth.userId,
                  }
                : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

let harness: ReturnType<typeof lunoraTest>;
let OWNER: string;
let GRANTEE: string;

const insertUser = async (isAnonymous = false): Promise<string> =>
    (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("user", {
                createdAt: 0,
                email: `${String(Math.random())}@example.com`,
                emailVerified: false,
                isAnonymous,
                name: "U",
                updatedAt: 0,
            }),
    )) as string;

const as = (userId: string) => harness.withIdentity({ userId } as never);

const newThread = async (): Promise<string> =>
    await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T", userId: OWNER }));

const giveAccess = async (threadId: string, permission: string, revision?: number): Promise<void> => {
    await harness.run(async (ctx: any) => {
        await ctx.db.insert("threadAccess", {
            grantedAt: Date.now(),
            grantedBy: OWNER,
            ownerId: OWNER,
            permission,
            ...(revision !== undefined && { revision }),
            threadId,
            userId: GRANTEE,
        });
    });
};

const permissionOf = async (threadId: string): Promise<string | undefined> =>
    await harness.run(async (ctx: any) => {
        const rows = (await ctx.db.threadAccess.findMany({}).then((found: { page: any[] }) => found.page)) as {
            permission: string;
            threadId: string;
            userId: string;
        }[];

        return rows.find((row) => row.threadId === threadId && row.userId === GRANTEE)?.permission;
    });

/** The invitee's follow states for a chat (the sharer follows it too, from the invite). */
const followsOf = async (threadId: string): Promise<string[]> =>
    await harness.run(async (ctx: any) => {
        const { page } = (await ctx.db.threadFollows.findMany({ where: { threadId, userId: GRANTEE } })) as { page: { state: string }[] };

        return page.map((row) => row.state);
    });

const redeem = async (threadId: string, permission: string): Promise<{ permission: string }> => {
    const { inviteToken } = (await as(OWNER).mutation(
        createThreadInvite as never,
        { expirationType: "1_day", invitedEmail: "grantee@example.com", permission, threadId } as never,
    )) as { inviteToken: string };

    return (await as(GRANTEE).mutation(acceptThreadInvite as never, { inviteToken } as never)) as { permission: string };
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    OWNER = await insertUser();
    GRANTEE = await insertUser();
    GRANTEE_ID.value = GRANTEE;
    follows.after = [];
    follows.removed = [];
    follows.written = [];
});

afterEach(() => {
    afterFollow.run = undefined;
    harness.close();
});

describe("acceptThreadInvite", () => {
    describe("a chat being deleted", () => {
        // Written directly: a chat already being deleted takes no new invite (`createThreadInvite`), and this one was made before.
        const inviteFor = async (threadId: string, permission: string): Promise<string> => {
            const inviteToken = `token-${String(Math.random())}`;

            await harness.run(
                async (ctx: any) =>
                    await ctx.db.insert("threadInvites", {
                        expiresAt: Date.now() + 86_400_000,
                        invitedBy: OWNER,
                        invitedEmail: "grantee@example.com",
                        inviteToken,
                        ownerId: OWNER,
                        permission,
                        status: "pending",
                        threadId,
                    }),
            );

            return inviteToken;
        };

        const markDeleting = async (threadId: string): Promise<void> => {
            await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { deletingAt: Date.now() }));
        };

        it("refuses a new grant once the deletion has started, and leaves the invite pending", async () => {
            const threadId = await newThread();
            const inviteToken = await inviteFor(threadId, "read");

            await markDeleting(threadId);

            await expect(as(GRANTEE).mutation(acceptThreadInvite as never, { inviteToken } as never)).rejects.toThrow("This chat was deleted");
            await expect(permissionOf(threadId)).resolves.toBeUndefined();
            await expect(followsOf(threadId)).resolves.toEqual([]);
        });

        it("refuses to raise an existing grant once the deletion has started", async () => {
            const threadId = await newThread();

            await giveAccess(threadId, "read");

            const inviteToken = await inviteFor(threadId, "write");

            await markDeleting(threadId);

            await expect(as(GRANTEE).mutation(acceptThreadInvite as never, { inviteToken } as never)).rejects.toThrow("This chat was deleted");
            await expect(permissionOf(threadId)).resolves.toBe("read");
        });

        it("refuses an invitee on another shard, where only the global purge mark is readable", async () => {
            const threadId = await newThread();

            await giveAccess(threadId, "read");

            const inviteToken = await inviteFor(threadId, "write");

            // The invitee's shard has no row of the chat: the mark is the signal it can read.
            await harness.run(async (ctx: any) => await ctx.db.insert("threadPurgeMarks", { purgedAt: Date.now(), threadId }));

            await expect(as(GRANTEE).mutation(acceptThreadInvite as never, { inviteToken } as never)).rejects.toThrow("This chat was deleted");
            await expect(permissionOf(threadId)).resolves.toBe("read");
        });

        it("refuses from the first page of the delete on, before the job that writes the mark has run", async () => {
            const threadId = await newThread();
            const inviteToken = await inviteFor(threadId, "read");

            await harness.run(async (ctx: any) => {
                await claimThreadPurge(ctx, threadId as never);
            });

            await expect(as(GRANTEE).mutation(acceptThreadInvite as never, { inviteToken } as never)).rejects.toThrow("This chat was deleted");
            await expect(permissionOf(threadId)).resolves.toBeUndefined();
        });

        it("takes back a raise when the deletion began while it was written", async () => {
            const threadId = await newThread();

            await giveAccess(threadId, "read");

            const inviteToken = await inviteFor(threadId, "write");

            afterFollow.run = async (ctx) => {
                await ctx.db.insert("threadPurgeMarks", { claimedUntil: Date.now() + 60_000, purgedAt: Date.now(), threadId });
            };

            await expect(as(GRANTEE).mutation(acceptThreadInvite as never, { inviteToken } as never)).rejects.toThrow("This chat was deleted");
            await expect(permissionOf(threadId)).resolves.toBe("read");
        });

        it("refuses while the owner's account is being erased, before and after the grant is written", async () => {
            const threadId = await newThread();
            const inviteToken = await inviteFor(threadId, "read");
            const erase = async (ctx: any) => {
                await ctx.db.insert("accountMoves", { createdAt: Date.now(), kind: "erasing", userId: OWNER });
            };

            afterFollow.run = erase;
            await expect(as(GRANTEE).mutation(acceptThreadInvite as never, { inviteToken } as never)).rejects.toThrow("This chat was deleted");
            await expect(permissionOf(threadId)).resolves.toBeUndefined();

            afterFollow.run = undefined;
            await expect(as(GRANTEE).mutation(acceptThreadInvite as never, { inviteToken } as never)).rejects.toThrow("This chat was deleted");
        });

        it("lets a chat be joined again once the claim of a delete that failed has lapsed", async () => {
            const threadId = await newThread();
            const inviteToken = await inviteFor(threadId, "read");

            await harness.run(async (ctx: any) => await ctx.db.insert("threadPurgeMarks", { claimedUntil: Date.now() - 1, purgedAt: 1, threadId }));

            await expect(as(GRANTEE).mutation(acceptThreadInvite as never, { inviteToken } as never)).resolves.toMatchObject({ permission: "read" });
        });
    });

    it("keeps a write grant when a read invite is redeemed", async () => {
        const threadId = await newThread();

        await giveAccess(threadId, "write");

        await expect(redeem(threadId, "read")).resolves.toMatchObject({ permission: "write" });
        await expect(permissionOf(threadId)).resolves.toBe("write");
    });

    it("raises a read grant when a write invite is redeemed", async () => {
        const threadId = await newThread();

        await giveAccess(threadId, "read");

        await expect(redeem(threadId, "write")).resolves.toMatchObject({ permission: "write" });
        await expect(permissionOf(threadId)).resolves.toBe("write");
    });

    it("creates the grant when there is none", async () => {
        const threadId = await newThread();

        await expect(redeem(threadId, "read")).resolves.toMatchObject({ permission: "read" });
        await expect(permissionOf(threadId)).resolves.toBe("read");
    });

    it("refuses a guest deleted by its merge, whose mark is gone, and leaves no grant", async () => {
        const threadId = await newThread();
        const { inviteToken } = (await as(OWNER).mutation(
            createThreadInvite as never,
            { expirationType: "1_day", invitedEmail: "grantee@example.com", permission: "read", threadId } as never,
        )) as { inviteToken: string };
        const guest = await insertUser(true);

        // The guest's merge finished: the guest is deleted and its mark gone, but a token issued before still names it.
        await harness.run(async (ctx: any) => await ctx.db.delete("user", guest));

        await expect(as(guest).mutation(acceptThreadInvite as never, { inviteToken } as never)).rejects.toThrow("moved to a signed-in account");

        const rows = (await harness.run(async (ctx: any) => await ctx.db.threadAccess.findMany({}).then((found: { page: any[] }) => found.page))) as {
            userId: string;
        }[];

        expect(rows.filter((row) => row.userId === guest)).toStrictEqual([]);
    });

    it.each([
        ["with no grant", undefined],
        ["with a read grant", "read"],
    ])("refuses an invite to a chat whose owner is a merging guest, %s, and leaves it pending", async (_case, existing) => {
        const threadId = await newThread();

        if (existing !== undefined) {
            await giveAccess(threadId, existing);
        }

        const { inviteToken } = (await as(OWNER).mutation(
            createThreadInvite as never,
            { expirationType: "1_day", invitedEmail: "grantee@example.com", permission: "write", threadId } as never,
        )) as { inviteToken: string };

        // The owner's merge has started: the invite still names the guest, whose shard the merge empties.
        await harness.run(async (ctx: any) => await setShardRoute(ctx, "merged-guest", OWNER, "owner-account"));

        await expect(as(GRANTEE).mutation(acceptThreadInvite as never, { inviteToken } as never)).rejects.toThrow("moving to its owner's signed-in account");
        await expect(permissionOf(threadId)).resolves.toBe(existing);
        // No follow of a chat the invitee did not join: the one the accept wrote is taken back.
        expect(follows.removed).toStrictEqual(follows.written.filter((id) => id !== null));

        const invites = (await harness.run(async (ctx: any) => await ctx.db.threadInvites.findMany({ where: { threadId } }))) as { page: { status: string }[] };

        expect(invites.page.map((row) => row.status)).toStrictEqual(["pending"]);
    });

    it.each([
        ["takes back the grant it created", undefined],
        ["puts back the role it raised", "read"],
    ])("when the owner's merge starts after the grant is written, %s and leaves the invite pending", async (_case, existing) => {
        const threadId = await newThread();

        if (existing !== undefined) {
            await giveAccess(threadId, existing);
        }

        const accessId = await harness.run(async (ctx: any) => {
            const rows = (await ctx.db.threadAccess.findMany({}).then((found: { page: any[] }) => found.page)) as { _id: string; threadId: string }[];

            return rows.find((row) => row.threadId === threadId)?._id;
        });
        const { inviteToken } = (await as(OWNER).mutation(
            createThreadInvite as never,
            { expirationType: "1_day", invitedEmail: "grantee@example.com", permission: "write", threadId } as never,
        )) as { inviteToken: string };
        const undone: unknown[] = [];

        // The mark lands between the accept's grant write (which checked it and found none) and its second check. In
        // production the grant write committed on its own; the harness keeps nested writes in the caller's transaction, so
        // the call taking it back is what is checked here, and `undoInviteGrant` below shows what that call does.
        afterFollow.run = async (context) => {
            const runMutation = context.runMutation.bind(context);

            context.runMutation = async (reference: unknown, args: unknown) => {
                if (reference === registry.get("agent_sharing:undoInviteGrant")) {
                    undone.push(args);
                }

                return await runMutation(reference, args);
            };

            await setShardRoute(context, "merged-guest", OWNER, "owner-account");
        };

        await expect(as(GRANTEE).mutation(acceptThreadInvite as never, { inviteToken } as never)).rejects.toThrow("moving to its owner's signed-in account");
        await expect(permissionOf(threadId)).resolves.toBe(existing);
        // No follow of a chat the invitee did not join: the one the accept wrote is taken back.
        expect(follows.removed).toStrictEqual(follows.written.filter((id) => id !== null));

        expect(undone).toStrictEqual([
            existing === undefined
                ? { accessId: expect.any(String), revision: expect.any(Number) }
                : { accessId, previous: existing, revision: expect.any(Number) },
        ]);

        const invites = (await harness.run(async (ctx: any) => await ctx.db.threadInvites.findMany({ where: { threadId } }))) as { page: { status: string }[] };

        expect(invites.page.map((row) => row.status)).toStrictEqual(["pending"]);
    });

    it("keeps a follow the invitee chose before when the owner's merge starts after the grant is written", async () => {
        const threadId = await newThread();
        const { inviteToken } = (await as(OWNER).mutation(
            createThreadInvite as never,
            { expirationType: "1_day", invitedEmail: "grantee@example.com", permission: "write", threadId } as never,
        )) as { inviteToken: string };

        await harness.run(async (ctx: any) => await ctx.db.insert("threadFollows", { createdAt: 0, state: "muted", threadId, updatedAt: 0, userId: GRANTEE }));

        afterFollow.run = async (context) => {
            await setShardRoute(context, "merged-guest", OWNER, "owner-account");
        };

        await expect(as(GRANTEE).mutation(acceptThreadInvite as never, { inviteToken } as never)).rejects.toThrow("moving to its owner's signed-in account");
        await expect(followsOf(threadId)).resolves.toStrictEqual(["muted"]);
        expect(follows.written).toStrictEqual([null]);
        expect(follows.removed).toStrictEqual([]);
    });

    it("takes back the unchanged follow default when the owner's merge starts after the accept wrote it", async () => {
        const threadId = await newThread();
        const { inviteToken } = (await as(OWNER).mutation(
            createThreadInvite as never,
            { expirationType: "1_day", invitedEmail: "grantee@example.com", permission: "write", threadId } as never,
        )) as { inviteToken: string };

        afterFollow.run = async (context) => {
            await setShardRoute(context, "merged-guest", OWNER, "owner-account");
        };

        await expect(as(GRANTEE).mutation(acceptThreadInvite as never, { inviteToken } as never)).rejects.toThrow("moving to its owner's signed-in account");
        expect(follows.written).toStrictEqual([expect.objectContaining({ state: "on" })]);
        // The default the accept wrote is gone once the take-back ran.
        expect(follows.after).toStrictEqual([null]);
    });

    it("keeps a follow the invitee changed after the accept wrote its default, when the owner's merge starts", async () => {
        const threadId = await newThread();
        const { inviteToken } = (await as(OWNER).mutation(
            createThreadInvite as never,
            { expirationType: "1_day", invitedEmail: "grantee@example.com", permission: "write", threadId } as never,
        )) as { inviteToken: string };

        // The invitee mutes the chat in the same millisecond the default was written, then the merge mark lands.
        afterFollow.run = async (context) => {
            await setThreadFollowState(context, { now: context.now, state: "muted", threadId: threadId as never, userId: GRANTEE });
            await setShardRoute(context, "merged-guest", OWNER, "owner-account");
        };

        await expect(as(GRANTEE).mutation(acceptThreadInvite as never, { inviteToken } as never)).rejects.toThrow("moving to its owner's signed-in account");
        expect(follows.removed).toHaveLength(1);
        // Their choice outlives the take-back of the default.
        expect(follows.after).toStrictEqual(["muted"]);
    });

    it("keeps a follow the invitee set back to the default's own state after the accept wrote it", async () => {
        const threadId = await newThread();
        const { inviteToken } = (await as(OWNER).mutation(
            createThreadInvite as never,
            { expirationType: "1_day", invitedEmail: "grantee@example.com", permission: "write", threadId } as never,
        )) as { inviteToken: string };

        // An explicit "on" matches the default's state: the later stamp is what tells it apart.
        afterFollow.run = async (context) => {
            await setThreadFollowState(context, { now: context.now, state: "on", threadId: threadId as never, userId: GRANTEE });
            await setShardRoute(context, "merged-guest", OWNER, "owner-account");
        };

        await expect(as(GRANTEE).mutation(acceptThreadInvite as never, { inviteToken } as never)).rejects.toThrow("moving to its owner's signed-in account");
        expect(follows.after).toStrictEqual(["on"]);
    });

    it("refuses once it saw the owner's merge mark, even when the merge ends before a second look", async () => {
        const threadId = await newThread();
        const { inviteToken } = (await as(OWNER).mutation(
            createThreadInvite as never,
            { expirationType: "1_day", invitedEmail: "grantee@example.com", permission: "write", threadId } as never,
        )) as { inviteToken: string };

        // The mark lands after the grant write; the merge then ends (its mark goes last) while the grant is taken back.
        let markGone = false;

        afterFollow.run = async (context) => {
            const runMutation = context.runMutation.bind(context);

            context.runMutation = async (reference: unknown, args: unknown) => {
                const result = await runMutation(reference, args);

                if (reference === registry.get("agent_sharing:undoInviteGrant")) {
                    await deleteShardRoute(context, "merged-guest", OWNER);
                    markGone = true;
                }

                return result;
            };

            await setShardRoute(context, "merged-guest", OWNER, "owner-account");
        };

        await expect(as(GRANTEE).mutation(acceptThreadInvite as never, { inviteToken } as never)).rejects.toThrow("moving to its owner's signed-in account");
        // The merge did end during this accept, before its refusal: the refusal rests on the mark it saw, not a second look.
        expect(markGone).toBe(true);

        const invites = (await harness.run(async (ctx: any) => await ctx.db.threadInvites.findMany({ where: { threadId } }))) as { page: { status: string }[] };

        expect(invites.page.map((row) => row.status)).toStrictEqual(["pending"]);
    });
});

describe("ending an invite", () => {
    const invited = async (threadId: string) => {
        const { inviteToken } = (await as(OWNER).mutation(
            createThreadInvite as never,
            { expirationType: "1_day", invitedEmail: "grantee@example.com", permission: "write", threadId } as never,
        )) as { inviteToken: string };
        const { _id: inviteId } = await harness.run(async (ctx: any) => await ctx.db.threadInvites.findFirst({ where: { inviteToken } }));

        return { inviteId: inviteId as string, inviteToken };
    };
    const statusOf = async (inviteId: string): Promise<string> =>
        await harness.run(async (ctx: any) => {
            const invite = await ctx.db.threadInvites.findFirst({ where: { _id: inviteId } });

            return invite.status;
        });

    it("refuses one that was used, so nobody is told that access ended which goes on", async () => {
        const threadId = await newThread();
        const { inviteId, inviteToken } = await invited(threadId);

        await as(GRANTEE).mutation(acceptThreadInvite as never, { inviteToken } as never);
        await expect(as(OWNER).mutation(revokeThreadInvite as never, { inviteId } as never)).rejects.toMatchObject({ data: { code: "INVITE_USED" } });
        await expect(statusOf(inviteId)).resolves.toBe("accepted");
    });

    it("lets a revoke that lands while it is being accepted win, and takes the grant back", async () => {
        const threadId = await newThread();
        const { inviteId, inviteToken } = await invited(threadId);

        afterFollow.run = async (context) => {
            await context.runMutation(updateThreadInvite, { inviteId, status: "revoked" });
        };

        await expect(as(GRANTEE).mutation(acceptThreadInvite as never, { inviteToken } as never)).rejects.toThrow("no longer valid");
        expect(follows.after).toStrictEqual([null]);
        await expect(permissionOf(threadId)).resolves.toBeUndefined();
    });

    it("keeps the grant when the same person's other accept marked it first", async () => {
        const threadId = await newThread();
        const { inviteId, inviteToken } = await invited(threadId);

        afterFollow.run = async (context) => {
            await context.runMutation(updateThreadInvite, { acceptedBy: GRANTEE, inviteId, status: "accepted" });
        };

        await expect(as(GRANTEE).mutation(acceptThreadInvite as never, { inviteToken } as never)).resolves.toMatchObject({ permission: "write" });
        await expect(permissionOf(threadId)).resolves.toBe("write");
    });

    it("is not made for a chat in the trash, whose shares have ended", async () => {
        const threadId = await newThread();

        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { deleted: true }));

        await expect(invited(threadId)).rejects.toThrow("Restore this chat");
    });

    it("works for the owner of a locked chat, and so does removing a person, every copy of their grant", async () => {
        const threadId = await newThread();
        const { inviteId } = await invited(threadId);

        await giveAccess(threadId, "read");
        await giveAccess(threadId, "write");
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { lockedAt: 1 }));

        await expect(as(GRANTEE).mutation(revokeThreadInvite as never, { inviteId } as never)).rejects.toThrow("Admin access required");
        await as(OWNER).mutation(revokeThreadInvite as never, { inviteId } as never);
        await as(OWNER).mutation(removeThreadAccess as never, { targetUserId: GRANTEE, threadId } as never);

        await expect(statusOf(inviteId)).resolves.toBe("revoked");
        await expect(permissionOf(threadId)).resolves.toBeUndefined();
    });
});

describe("raiseInviteGrant", () => {
    const raise = async (accessId: string, permission: string) =>
        await harness.run(async (ctx: any) => await ctx.runMutation(registry.get("agent_sharing:raiseInviteGrant"), { accessId, permission }));
    const accessOf = async (threadId: string) =>
        await harness.run(async (ctx: any) => {
            const rows = (await ctx.db.threadAccess.findMany({}).then((found: { page: any[] }) => found.page)) as {
                _id: string;
                revision?: number;
                threadId: string;
            }[];

            return rows.find((row) => row.threadId === threadId)!;
        });

    it("records the role the write replaced, not one an earlier read saw", async () => {
        const threadId = await newThread();

        // The accept read `read`; a change since made it `write`, which is what the write replaces and an undo restores.
        await giveAccess(threadId, "write", 2);

        const { _id } = await accessOf(threadId);

        await expect(raise(_id, "admin")).resolves.toStrictEqual({ kind: "raised", previous: "write", revision: 3 });
        await expect(permissionOf(threadId)).resolves.toBe("admin");
    });

    it("keeps a grant that already gives as much, writing nothing", async () => {
        const threadId = await newThread();

        await giveAccess(threadId, "admin", 2);

        const { _id } = await accessOf(threadId);

        await expect(raise(_id, "write")).resolves.toStrictEqual({ kind: "kept", permission: "admin" });
        await expect(accessOf(threadId)).resolves.toMatchObject({ revision: 2 });
    });
});

describe("undoInviteGrant", () => {
    const grantOf = async (threadId: string) =>
        await harness.run(async (ctx: any) => {
            const rows = (await ctx.db.threadAccess.findMany({}).then((found: { page: any[] }) => found.page)) as {
                _id: string;
                threadId: string;
                userId: string;
            }[];

            return rows.find((row) => row.threadId === threadId && row.userId === GRANTEE);
        });

    const undo = async (args: Record<string, unknown>) =>
        await harness.run(async (ctx: any) => await ctx.runMutation(registry.get("agent_sharing:undoInviteGrant"), args));

    it("removes a grant the accept created", async () => {
        const threadId = await newThread();

        await giveAccess(threadId, "write", 3);

        const { _id } = (await grantOf(threadId))!;

        await undo({ accessId: _id, revision: 3 });

        await expect(grantOf(threadId)).resolves.toBeUndefined();
    });

    it("puts back the role a grant had before the accept raised it", async () => {
        const threadId = await newThread();

        await giveAccess(threadId, "write", 3);

        const { _id } = (await grantOf(threadId))!;

        await undo({ accessId: _id, previous: "read", revision: 3 });

        await expect(permissionOf(threadId)).resolves.toBe("read");
    });

    it.each([
        ["removing the grant the accept created", undefined],
        ["putting back the role the accept raised", "read"],
    ])("keeps an administrator's write since the accept, with the same role, instead of %s", async (_case, previous) => {
        const threadId = await newThread();

        // The accept wrote revision 3; an administrator then wrote the grant again (same role, a new revision).
        await giveAccess(threadId, "write", 4);

        const { _id } = (await grantOf(threadId))!;

        await undo({ accessId: _id, ...(previous !== undefined && { previous }), revision: 3 });

        await expect(permissionOf(threadId)).resolves.toBe("write");
        await expect(grantOf(threadId)).resolves.toMatchObject({ revision: 4 });
    });
});

const ADDRESS_OR_TOKEN = /@example\.com|token/u;

describe("the sharing history of invites and grants", () => {
    /** Every column a history row may have: ids, fixed words, levels and a time. No name, title, address, token or text. */
    const ALLOWED = new Set([
        "_creationTime",
        "_id",
        "actorId",
        "at",
        "itemId",
        "itemKind",
        "kind",
        "levelFrom",
        "levelTo",
        "ownerId",
        "subjectId",
        "viaAdmin",
    ]);

    const events = async (): Promise<Record<string, unknown>[]> =>
        (await harness.run(async (ctx: any) => (await ctx.db.sharingEvents.findMany({ orderBy: [{ at: "asc" }] })).page)) as Record<string, unknown>[];

    it("records an invite, its acceptance, the removal and a revoked invite, with ids only", async () => {
        const threadId = await newThread();
        const { inviteToken } = (await as(OWNER).mutation(
            createThreadInvite as never,
            { expirationType: "1_day", invitedEmail: "grantee@example.com", permission: "write", threadId } as never,
        )) as { inviteToken: string };

        await as(GRANTEE).mutation(acceptThreadInvite as never, { inviteToken } as never);
        await as(OWNER).mutation(removeThreadAccess as never, { targetUserId: GRANTEE, threadId } as never);

        const second = (await as(OWNER).mutation(
            createThreadInvite as never,
            { expirationType: "1_day", invitedEmail: "other@example.com", permission: "read", threadId } as never,
        )) as { inviteToken: string };
        const pending = await harness.run(async (ctx: any) => await ctx.db.threadInvites.findFirst({ where: { inviteToken: second.inviteToken } }));

        await as(OWNER).mutation(revokeThreadInvite as never, { inviteId: pending._id } as never);
        // A second revoke ends nothing: no row.
        await as(OWNER).mutation(revokeThreadInvite as never, { inviteId: pending._id } as never);

        const rows = await events();

        expect(rows.map((row) => row.kind)).toEqual([
            "thread.invited",
            "thread.invite_accepted",
            "thread.access_removed",
            "thread.invited",
            "thread.invite_revoked",
        ]);
        // An invite names no one: the person appears when they accept, and is the subject of the removal.
        expect(rows[0]).toMatchObject({ actorId: OWNER, itemId: threadId, levelTo: "write", ownerId: OWNER });
        expect(rows[0]).not.toHaveProperty("subjectId");
        expect(rows[1]).toMatchObject({ actorId: GRANTEE, levelTo: "write", ownerId: OWNER, subjectId: GRANTEE });
        expect(rows[2]).toMatchObject({ actorId: OWNER, levelFrom: "write", ownerId: OWNER, subjectId: GRANTEE });

        for (const row of rows) {
            expect(Object.keys(row).filter((key) => !ALLOWED.has(key))).toEqual([]);
            expect(JSON.stringify(row)).not.toMatch(ADDRESS_OR_TOKEN);
        }
    });

    it("records a change of role by the internal writer (which has no caller today), and nothing for an unchanged role or a new expiry", async () => {
        const threadId = await newThread();

        await giveAccess(threadId, "read", 1);

        const { _id } = (await harness.run(async (ctx: any) => await ctx.db.threadAccess.findFirst({ where: { threadId, userId: GRANTEE } }))) as {
            _id: string;
        };
        const change = async (fields: Record<string, unknown>) =>
            await harness.run(async (ctx: any) => await ctx.runMutation(updateThreadAccess, { accessId: _id, actorId: OWNER, ...fields } as never));

        await change({ permission: "read" });
        await change({ expiresAt: Date.now() + 86_400_000 });
        await change({ permission: "admin", viaAdmin: true });

        const rows = await events();

        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            actorId: OWNER,
            kind: "thread.access_changed",
            levelFrom: "read",
            levelTo: "admin",
            ownerId: OWNER,
            subjectId: GRANTEE,
            viaAdmin: true,
        });
    });

    it("records nothing for removing a person who holds no grant", async () => {
        const threadId = await newThread();

        await as(OWNER).mutation(removeThreadAccess as never, { targetUserId: GRANTEE, threadId } as never);

        expect(await events()).toEqual([]);
    });
});

describe("an admin grantee's invites", () => {
    const inviteFrom = async (inviter: string, threadId: string): Promise<string> =>
        (
            (await as(inviter).mutation(
                createThreadInvite as never,
                { expirationType: "1_day", invitedEmail: "someone@example.com", permission: "admin", threadId } as never,
            )) as { inviteToken: string }
        ).inviteToken;

    it("are no way back in for an admin the owner removed", async () => {
        const threadId = await newThread();

        await giveAccess(threadId, "admin");

        const inviteToken = await inviteFrom(GRANTEE, threadId);

        await as(OWNER).mutation(removeThreadAccess as never, { targetUserId: GRANTEE, threadId } as never);

        await expect(as(GRANTEE).mutation(acceptThreadInvite as never, { inviteToken } as never)).rejects.toThrow("no longer valid");
        await expect(harness.run(async (ctx: any) => (await ctx.db.threadAccess.findMany({ where: { threadId } })).page)).resolves.toStrictEqual([]);
    });

    it("work while their maker is an admin, and end when the owner lowers the role", async () => {
        const threadId = await newThread();
        const friend = await insertUser();
        const secondFriend = await insertUser();

        await giveAccess(threadId, "admin");

        const first = await inviteFrom(GRANTEE, threadId);

        await expect(as(friend).mutation(acceptThreadInvite as never, { inviteToken: first } as never)).resolves.toMatchObject({ permission: "admin" });
        // Both ids: a guest's merge moves the one, and the messages in the chat keep the other (`agent/deleted-authors.ts`).
        await expect(harness.run(async (ctx: any) => await ctx.db.threadInvites.findFirst({ where: { inviteToken: first } }))).resolves.toMatchObject({
            acceptedAs: friend,
            acceptedBy: friend,
        });

        const later = await inviteFrom(GRANTEE, threadId);

        await harness.run(async (ctx: any) => {
            const grant = await ctx.db.threadAccess.findFirst({ where: { threadId, userId: GRANTEE } });

            await ctx.db.patch("threadAccess", grant._id, { permission: "write" });
        });

        await expect(as(secondFriend).mutation(acceptThreadInvite as never, { inviteToken: later } as never)).rejects.toThrow("no longer valid");
    });

    it("are refused, with the grant taken back, when their maker is removed while the accept runs", async () => {
        const threadId = await newThread();
        const friend = await insertUser();

        await giveAccess(threadId, "admin");

        const inviteToken = await inviteFrom(GRANTEE, threadId);

        afterFollow.run = async (context) => {
            const db = systemDb(context) as any;
            const grant = await db.threadAccess.findFirst({ where: { threadId, userId: GRANTEE } });

            await db.delete("threadAccess", grant._id);
        };

        await expect(as(friend).mutation(acceptThreadInvite as never, { inviteToken } as never)).rejects.toThrow("no longer valid");
        expect(follows.removed).toHaveLength(1);
    });

    it("are listed without their token, which only the call that made one answers", async () => {
        const threadId = await newThread();

        await inviteFrom(OWNER, threadId);
        await giveAccess(threadId, "admin");

        const listed = (await as(GRANTEE).query(getThreadInvites as never, { threadId } as never)) as Record<string, unknown>[];

        expect(listed).toHaveLength(1);
        expect(listed[0]).not.toHaveProperty("inviteToken");
    });
});

describe("an invite that is gone when the accept marks it", () => {
    it("answers as revoked, so the accept takes its grant back", async () => {
        const threadId = await newThread();
        const { inviteToken } = (await as(OWNER).mutation(
            createThreadInvite as never,
            { expirationType: "1_day", invitedEmail: "a@example.com", permission: "read", threadId } as never,
        )) as { inviteToken: string };

        await expect(
            harness.run(async (ctx: any) => {
                const { _id: inviteId } = await ctx.db.threadInvites.findFirst({ where: { inviteToken } });

                await ctx.db.delete("threadInvites", inviteId);

                return await ctx.runMutation(updateThreadInvite, { inviteId, onlyPending: true, status: "accepted" });
            }),
        ).resolves.toStrictEqual({ applied: false, status: "revoked" });
    });
});
