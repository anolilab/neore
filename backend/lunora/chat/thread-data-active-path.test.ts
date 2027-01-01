/**
 * `getThreadWithData` opens a branched chat along its active path, whoever reads it: a reply regenerated or a prompt edited leaves
 * sibling rows that share an `order`, and `toUIMessages` would merge them into one message. Run on stored rows through the real
 * handlers, for a stranger on a public chat, a collaborator, an organization reader and the owner.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb, warmGlobalDb } from "../../test/db-cost";

const { activeOrganizationOf, sessionFrom } = vi.hoisted(() => {
    const organizations = new Map<string, string>();

    return {
        activeOrganizationOf: organizations,
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;
            const id = userId ? organizations.get(userId) : undefined;

            return userId ? { activeOrganization: id ? { id, name: "Org", role: "member", slug: null } : null, id: userId, isAdmin: false, userId } : null;
        },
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

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

const { default: schema } = await import("../schema");
const { getThreadUsage } = await import("../agent/threads");
const { hashPasscode, mintUnlockProof, newPasscodeEpoch } = await import("../lib/thread-lock");
const { insertThread } = await import("../agent/table-writes");
const { getThreadWithData } = await import("./composite");
const { getThreadUIMessages } = await import("./functions");
const { setThreadOrgShare } = await import("./sharing");

const OWNER = "owner";
const COLLABORATOR = "collaborator";
const ORG_READER = "org-reader";
const STRANGER = "stranger";
const USAGE = { completionTokens: 2, promptTokens: 3, totalTokens: 5 };

let harness: ReturnType<typeof lunoraTest>;
let organizationId: string;

const as = (userId: string) => harness.withIdentity({ userId } as never);
const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => await harness.run(body as never);

interface Row {
    parent?: string;
    role: "assistant" | "user";
    step: number;
    text: string;
    usage?: boolean;
}

/** A thread every kind of reader may open, with its rows in the order given; `order` is the turn, `step` the row within it. */
const seedThread = async (name: string, turns: { order: number; rows: Row[] }[], leafText?: string, extra: Record<string, unknown> = {}) =>
    await run(async (ctx) => {
        const threadId = await insertThread(ctx.db, {
            createdBy: OWNER,
            isPublic: true,
            mode: "text",
            organizationId,
            publicAccessToken: `token-${name}`,
            status: "active",
            title: name,
            updatedAt: 0,
            userId: OWNER,
            ...extra,
        } as never);
        const ids = new Map<string, string>();

        for (const turn of turns) {
            for (const row of turn.rows) {
                ids.set(
                    row.text,
                    await ctx.db.insert("messages", {
                        message: { content: row.text, role: row.role },
                        order: turn.order,
                        ...(row.parent !== undefined && { parentMessageId: ids.get(row.parent) ?? row.parent }),
                        status: "success",
                        stepOrder: row.step,
                        text: row.text,
                        threadId,
                        tool: false,
                        ...(row.usage && { usage: USAGE }),
                        userId: OWNER,
                    }),
                );
            }
        }

        if (leafText !== undefined) {
            await ctx.db.patch("threads", threadId, { activeLeafMessageId: ids.get(leafText) });
        }

        await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, ownerId: OWNER, permission: "write", threadId, userId: COLLABORATOR });

        return { ids, threadId: threadId as string };
    });

const regenerated = async () =>
    await seedThread(
        "regenerated",
        [
            {
                order: 0,
                rows: [
                    { role: "user", step: 0, text: "the question" },
                    { role: "assistant", step: 1, text: "old reply", usage: true },
                    { parent: "the question", role: "assistant", step: 2, text: "new reply", usage: true },
                ],
            },
        ],
        "new reply",
    );

const edited = async () =>
    await seedThread(
        "edited",
        [
            {
                order: 0,
                rows: [
                    { role: "user", step: 0, text: "original prompt" },
                    { role: "assistant", step: 1, text: "reply to original", usage: true },
                ],
            },
            {
                order: 1,
                rows: [
                    { parent: "root", role: "user", step: 0, text: "edited prompt" },
                    { role: "assistant", step: 1, text: "reply to edited", usage: true },
                ],
            },
        ],
        "reply to edited",
    );

const longReply = async () =>
    await seedThread(
        "long",
        [
            {
                order: 0,
                rows: [
                    { role: "user", step: 0, text: "the question" },
                    { role: "assistant", step: 1, text: "old part one" },
                    { role: "assistant", step: 2, text: "old part two" },
                    { parent: "the question", role: "assistant", step: 3, text: "new part one" },
                    { role: "assistant", step: 4, text: "new part two" },
                ],
            },
        ],
        "new part two",
    );

const unbranched = async () =>
    await seedThread("plain", [
        {
            order: 0,
            rows: [
                { role: "user", step: 0, text: "plain question" },
                { role: "assistant", step: 1, text: "plain answer", usage: true },
            ],
        },
    ]);

const open = async (userId: string, threadId: string, args: Record<string, unknown> = {}): Promise<any> =>
    await as(userId).query(getThreadWithData as never, { threadId, ...args } as never);

const seen = (result: any): string => JSON.stringify(result.messages.page);

beforeEach(async () => {
    process.env.STORAGE_SIGNING_SECRET = "c".repeat(40);
    harness = lunoraTest(schema as never);
    organizationId = await run(async (ctx) => await ctx.db.insert("organization", { createdAt: 0, name: "Org", slug: "org" }));

    for (const userId of [OWNER, ORG_READER]) {
        await run(async (ctx) => await ctx.db.insert("member", { createdAt: 0, organizationId, role: "member", userId }));
    }

    activeOrganizationOf.set(ORG_READER, organizationId);
});

afterEach(() => {
    activeOrganizationOf.clear();
    harness.close();
});

const share = async (threadId: string) => await as(OWNER).mutation(setThreadOrgShare as never, { share: true, threadId } as never);

describe.each([
    ["a regenerated reply", regenerated, ["new reply"], ["old reply"]],
    ["an edited prompt with its own replies", edited, ["edited prompt", "reply to edited"], ["original prompt", "reply to original"]],
    ["a reply several rows long", longReply, ["new part one", "new part two"], ["old part one", "old part two"]],
])("a branched chat with %s", (_name, seedBranched, kept, replaced) => {
    it.each([
        ["a stranger on the public chat", STRANGER],
        ["a collaborator", COLLABORATOR],
        ["an organization reader", ORG_READER],
        ["the owner", OWNER],
    ])("is opened by %s with the kept rows and without the replaced ones", async (_who, userId) => {
        const { threadId } = await seedBranched();

        await share(threadId);

        const result = await open(userId, threadId);
        const text = seen(result);

        // The public view's thread carries no owner id; an organization reader's is the full one (the two are told apart).
        expect("userId" in result.thread).toBe(userId !== STRANGER);

        for (const wanted of kept) {
            expect(text).toContain(wanted);
        }

        for (const unwanted of replaced) {
            expect(text).not.toContain(unwanted);
        }
    });
});

describe("a branched chat", () => {
    it("gives the owner the page and the branch marks `getThreadUIMessages` gives", async () => {
        const { ids, threadId } = await regenerated();
        const composite = await open(OWNER, threadId);
        const listed: any = await as(OWNER).query(getThreadUIMessages as never, { paginationOpts: { cursor: null, numItems: 10 }, threadId } as never);
        const shape = (page: any[]) =>
            page.map((message) => {
                return { branch: message.branch, id: message.id, role: message.role };
            });

        expect(shape(composite.messages.page)).toEqual(shape(listed.page));
        expect(composite.messages.continueCursor).toBe(listed.continueCursor);
        expect(composite.messages.isDone).toBe(listed.isDone);
        expect(composite.messages.page.some((message: any) => message.branch?.count === 2)).toBe(true);
        expect(ids.size).toBe(3);
    });

    it("keeps the suggestions of a reply the owner left out of the composer", async () => {
        const { ids, threadId } = await regenerated();

        await run(async (ctx) => {
            // The replaced reply's suggestions are the newer row, as after a regenerate that was switched back.
            await ctx.db.insert("followupSuggestions", {
                createdAt: 200,
                lastMessageId: ids.get("old reply"),
                order: 0,
                replyAt: 200,
                suggestions: ["about the old reply?"],
                threadId,
                updatedAt: 200,
            });
            await ctx.db.insert("followupSuggestions", {
                createdAt: 100,
                lastMessageId: ids.get("new reply"),
                order: 0,
                replyAt: 100,
                suggestions: ["about the new reply?"],
                threadId,
                updatedAt: 100,
            });
        });

        for (const userId of [OWNER, COLLABORATOR]) {
            const { suggestions } = await open(userId, threadId);

            expect(suggestions).toEqual({ lastMessageId: ids.get("new reply"), suggestions: ["about the new reply?"] });
        }

        const { suggestions } = await open(STRANGER, threadId);

        expect(suggestions).toEqual({ suggestions: [] });
    });

    it("opens with the proof of a locked chat along its path too", async () => {
        const epoch = newPasscodeEpoch();
        const hashed = await hashPasscode("passcode-1", 1000);
        const { threadId } = await regenerated();

        await run(async (ctx) => {
            await ctx.db.patch("threads", threadId, { lockedAt: Date.now() - 60_000 });
            await ctx.db.insert("threadPasscodes", {
                createdAt: 1,
                epoch,
                failedAttempts: 0,
                hash: hashed.hash,
                iterations: hashed.iterations,
                salt: hashed.salt,
                threadId,
                updatedAt: 1,
                userId: OWNER,
            });
        });

        const { proof } = await mintUnlockProof({ epoch, threadId, userId: OWNER } as never, process.env.STORAGE_SIGNING_SECRET!, Date.now());
        const text = seen(await open(OWNER, threadId, { unlockProof: proof }));

        expect(text).toContain("new reply");
        expect(text).not.toContain("old reply");
        await expect(open(OWNER, threadId)).rejects.toMatchObject({ data: { code: expect.any(String) } });
    });
});

describe("a chat that never branched", () => {
    it("is listed as before: every row, no branch marks, no second usage page", async () => {
        const { threadId } = await unbranched();

        for (const userId of [OWNER, COLLABORATOR]) {
            const result = await open(userId, threadId);

            expect(seen(result)).toContain("plain question");
            expect(seen(result)).toContain("plain answer");
            expect(result.messages.page.some((message: any) => message.branch !== undefined)).toBe(false);
            expect(result.usage.totalTokens).toBe(5);
            expect(result.usagePage).toBeUndefined();
        }
    });
});

/** 13 turns, the fourth regenerated: the replaced reply is off the path, and its tokens were spent all the same. */
const longBranched = async () => {
    const turns: { order: number; rows: Row[] }[] = [];

    for (let turn = 0; turn < 13; turn += 1) {
        const rows: Row[] = [{ role: "user", step: 0, text: `question ${String(turn)}` }];

        if (turn === 3) {
            rows.push(
                { role: "assistant", step: 1, text: "stale reply 3", usage: true },
                { parent: "question 3", role: "assistant", step: 2, text: "answer 3", usage: true },
            );
        } else {
            rows.push({ role: "assistant", step: 1, text: `answer ${String(turn)}`, usage: true });
        }

        turns.push({ order: turn, rows });
    }

    return await seedThread("paged", turns, "answer 12");
};

describe("a branched chat longer than a page", () => {
    const expectedPath = Array.from({ length: 13 }, (_, turn) => [`question ${String(turn)}`, `answer ${String(turn)}`]).flat();

    it.each([
        ["the owner", OWNER],
        ["a collaborator", COLLABORATOR],
        ["an organization reader", ORG_READER],
        ["a stranger on the public chat", STRANGER],
    ])("pages along the path for %s: no replaced row, no gap, no repeat", async (_who, userId) => {
        const { threadId } = await longBranched();

        await share(threadId);

        const texts: string[] = [];
        let cursor: string | null = null;

        for (let pages = 0; pages < 10; pages += 1) {
            const result: any = await open(userId, threadId, { messageOpts: { cursor, numItems: 10 } });
            const page = result.messages.page.map((message: any) => JSON.stringify(message.parts));

            texts.unshift(...page);

            if (result.messages.isDone) {
                break;
            }

            cursor = result.messages.continueCursor;
        }

        const all = texts.join("\n");

        expect(all).not.toContain("stale reply 3");

        for (const wanted of expectedPath) {
            expect(all.split(`"${wanted}"`).length - 1, wanted).toBe(1);
        }
    });

    it("leaves the owner's usage total as it was, the replaced reply's tokens counted, and never shows it to a reader without a grant", async () => {
        const { threadId } = await longBranched();

        await share(threadId);

        const older = async (userId: string, cursor: string) => {
            let total = 0;
            let next: string | null = cursor;

            for (let pages = 0; pages < 10 && next; pages += 1) {
                const page: any = await as(userId).query(getThreadUsage as never, { cursor: next, threadId } as never);

                total += page.totalTokens;
                next = page.isDone ? null : page.continueCursor;
            }

            return total;
        };

        for (const userId of [OWNER, COLLABORATOR]) {
            const result = await open(userId, threadId);
            // The older rows continue from the cursor of the rows' own page (on an unbranched chat, the messages' page is that page).
            const { continueCursor, isDone } = result.usagePage ?? result.messages;
            const counted = result.usage.totalTokens + (await older(userId, continueCursor));

            // 13 kept replies and the replaced one, 5 tokens each.
            expect(counted).toBe(70);
            expect(isDone).toBe(false);
        }

        for (const userId of [ORG_READER, STRANGER]) {
            const result = await open(userId, threadId);

            expect(result.usage).toEqual({ cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 });
            expect(result.usagePage).toBeUndefined();
        }
    });

    it("costs the owner what `getThreadUIMessages` pays for the path, plus the one page the usage is summed from", async () => {
        const { threadId } = await longBranched();

        await warmGlobalDb(harness);

        const { cost } = await measureDb(async () => await open(OWNER, threadId));
        const { cost: listed } = await measureDb(
            async () => await as(OWNER).query(getThreadUIMessages as never, { paginationOpts: { cursor: null, numItems: 10 }, threadId } as never),
        );

        const { cost: stranger } = await measureDb(async () => await open(STRANGER, threadId));

        expect(cost.byTable.messages, JSON.stringify({ cost, listed })).toBe(listed.byTable.messages! + 1);
        // A reader who is sent no usage reads no page for it.
        expect(stranger.byTable.messages, JSON.stringify({ cost, stranger })).toBe(cost.byTable.messages! - 1);
    });

    it("counts nothing for a cursor of the path, which an older client may still hold", async () => {
        const { threadId } = await longBranched();
        const { messages } = await open(OWNER, threadId);
        const page: any = await as(OWNER).query(getThreadUsage as never, { cursor: messages.continueCursor, threadId } as never);

        expect(messages.continueCursor.startsWith("branch:")).toBe(true);
        expect(page).toMatchObject({ isDone: true, totalTokens: 0 });
    });
});
