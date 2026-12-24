/**
 * `searchMessages` feeds the sidebar and the command palette, which open a hit in
 * the thread's displayed branch. So it returns only what that page can show: no
 * trashed thread, and no reply from a branch the thread is not on. `searchThreads`
 * feeds the same sidebar from the thread titles.
 */
import { lunoraTest } from "@lunora/testing";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { textSearch } from "../agent/messages";
import { searchThreadTitles } from "../agent/threads";
import schema from "../schema";
import { searchMessages, searchThreads } from "./functions";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

beforeAll(async () => {
    registerModule(registry, "agent_messages", await import("../agent/messages"));
    registerModule(registry, "agent_threads", await import("../agent/threads"));
}, 30_000);

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: { id: "org-1" }, id: context.auth.userId, userId: context.auth.userId } : null,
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

const OWNER = "user-owner";

const insertMessage = (context: any, threadId: string, order: number, parentMessageId?: string, text = "needle") =>
    context.db.insert("messages", {
        message: { content: text, role: order === 0 ? "user" : "assistant" },
        order,
        parentMessageId,
        status: "success",
        stepOrder: 0,
        text,
        threadId,
        tool: false,
        userId: OWNER,
    });

const search = async (harness: ReturnType<typeof lunoraTest>) => {
    const result: any = await harness
        .withIdentity({ userId: OWNER } as never)
        .query(searchMessages as never, { paginationOpts: { cursor: null, numItems: 10 }, searchQuery: "needle" } as never);

    return result.page as { _id: string; relevantMessages: { _id: string }[] }[];
};

describe("a quoted phrase and sub-agent chats", () => {
    const insertThread = (context: any, fields: { summary?: string; tags?: string[]; title: string }) =>
        context.db.insert("threads", { model: "gpt-4o", status: "active", userId: OWNER, ...fields });
    const page = async (harness: ReturnType<typeof lunoraTest>, procedure: unknown, searchQuery: string, numberItems = 10): Promise<any[]> => {
        const result: any = await harness
            .withIdentity({ userId: OWNER } as never)
            .query(procedure as never, { paginationOpts: { cursor: null, numItems: numberItems }, searchQuery } as never);

        return result.page;
    };

    it("finds only messages and titles that hold the quoted words together", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                const together = await insertThread(context, { title: "Rollout date for billing" });
                const apart = await insertThread(context, { summary: "Which rollout date to pick", title: "Date of the rollout" });

                await insertThread(context, { title: "The date, then the rollout" });
                await insertMessage(context, together, 0, undefined, "The rollout date moved to Friday");
                await insertMessage(context, apart, 0, undefined, "The date of the rollout moved");
            });

            const messages = await page(harness, searchMessages, '"rollout date"');
            const threads = await page(harness, searchThreads, '"rollout date"');

            expect(messages.map((thread) => thread.title)).toEqual(["Rollout date for billing"]);
            // The second is found by its summary, whose words stand together.
            expect(threads.map((thread) => thread.title)).toEqual(["Rollout date for billing", "Date of the rollout"]);
            expect(await page(harness, searchThreads, "rollout date")).toHaveLength(3);
            // A quote just opened asks for nothing yet.
            expect(await page(harness, searchThreads, '"')).toHaveLength(0);
        } finally {
            harness.close();
        }
    });

    it("lists the person's own chat first when their sub-agents' chats fill the page and the index window", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                // The index ranks a short text higher, so the sub-agents' chats take its first window.
                for (let i = 0; i < 6; i += 1) {
                    const child = await insertThread(context, { tags: ["sub-agent"], title: "needle" });

                    await insertMessage(context, child, 0);
                    await insertMessage(context, child, 1);
                }

                const own = await insertThread(context, { tags: ["chat"], title: "Where the needle went after the move" });

                await insertMessage(context, own, 0, undefined, "Where did the needle go after the move?");
            });

            for (const procedure of [searchThreads, searchMessages]) {
                const [first] = await page(harness, procedure, "needle", 1);

                expect(first?.title).toBe("Where the needle went after the move");
                expect(await page(harness, procedure, "needle", 20)).toHaveLength(7);
            }
        } finally {
            harness.close();
        }
    });
});

describe("searchMessages", () => {
    it("skips a trashed thread and a reply from an inactive branch", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const ids = await harness.run(async (context: any) => {
                const message = (threadId: string, order: number, parentMessageId?: string) => insertMessage(context, threadId, order, parentMessageId);
                const thread = (fields: { deleted?: boolean }) =>
                    context.db.insert("threads", { model: "gpt-4o", status: "active", title: "T", userId: OWNER, ...fields });

                const trashed = await thread({ deleted: true });

                await message(trashed, 0);

                const branched = await thread({});
                const prompt = await message(branched, 0);
                const inactive = await message(branched, 1, prompt);
                const active = await message(branched, 1, prompt);

                await context.db.patch("threads", branched, { activeLeafMessageId: active });

                const abandoned = await thread({});
                const abandonedPrompt = await message(abandoned, 0);
                const abandonedReply = await message(abandoned, 1, abandonedPrompt);
                const kept = await message(abandoned, 1, abandonedPrompt);

                await context.db.patch("threads", abandoned, { activeLeafMessageId: kept });

                const plain = await thread({});
                const plainMessage = await message(plain, 0);

                return { abandoned, abandonedReply, active, branched, inactive, kept, plain, plainMessage, prompt, trashed };
            });

            const page = await search(harness);
            const byThread = new Map(page.map((entry) => [entry._id, entry.relevantMessages.map((row) => row._id)]));

            expect(byThread.has(ids.trashed)).toBe(false);
            expect(byThread.get(ids.branched)).toHaveLength(2);
            expect(byThread.get(ids.branched)).toEqual(expect.arrayContaining([ids.prompt, ids.active]));
            expect(byThread.get(ids.abandoned)).not.toContain(ids.abandonedReply);
            expect(byThread.get(ids.abandoned)).toContain(ids.kept);
            expect(byThread.get(ids.plain)).toEqual([ids.plainMessage]);
        } finally {
            harness.close();
        }
    });

    it("finds an active hit that sits behind a full window of inactive ones", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const ids = await harness.run(async (context: any) => {
                const message = (threadId: string, order: number, parentMessageId?: string) => insertMessage(context, threadId, order, parentMessageId);

                const thread = await context.db.insert("threads", { model: "gpt-4o", status: "active", title: "T", userId: OWNER });
                const prompt = await message(thread, 0);
                const inactive: string[] = [];

                for (let i = 0; i < 110; i += 1) {
                    inactive.push(await message(thread, 1, prompt));
                }

                const active = await message(thread, 1, prompt);

                await context.db.patch("threads", thread, { activeLeafMessageId: active });

                return { active, inactive, prompt, thread };
            });

            const page = await search(harness);
            const hit = page.find((entry) => entry._id === ids.thread);
            const hitIds = hit?.relevantMessages.map((row) => row._id) ?? [];

            expect(hitIds).toContain(ids.active);
            expect(hitIds).toContain(ids.prompt);
            expect(hitIds.some((id) => ids.inactive.includes(id))).toBe(false);
        } finally {
            harness.close();
        }
    });

    it("finds an unlocked hit that sits behind a full window of locked-thread hits", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const ids = await harness.run(async (context: any) => {
                // The index returns the newest rows first, so the locked thread's later rows fill the window.
                const open = await context.db.insert("threads", { model: "gpt-4o", status: "active", title: "T", userId: OWNER });
                const message = await insertMessage(context, open, 0);
                const locked = await context.db.insert("threads", { lockedAt: Date.now(), model: "gpt-4o", status: "active", title: "L", userId: OWNER });

                for (let i = 0; i < 110; i += 1) {
                    await insertMessage(context, locked, i);
                }

                return { locked, message, open };
            });

            const page = await search(harness);

            expect(page.map((entry) => entry._id)).toEqual([ids.open]);
            expect(page[0]?.relevantMessages.map((row) => row._id)).toEqual([ids.message]);
        } finally {
            harness.close();
        }
    });

    it("reports whether the index may hold more than the window returned", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                const thread = await context.db.insert("threads", { model: "gpt-4o", status: "active", title: "T", userId: OWNER });

                for (let i = 0; i < 3; i += 1) {
                    await insertMessage(context, thread, i);
                }
            });

            const reach = (limit: number) =>
                harness.run(async (context: any) => await context.runQuery(textSearch, { limit, searchAllMessagesForUserId: OWNER, text: "needle" }));

            const everything: { filled: boolean; messages: unknown[] } = await reach(10);
            const capped: { filled: boolean; messages: unknown[] } = await reach(3);

            expect(everything.messages).toHaveLength(3);
            expect(everything.filled).toBe(false);
            expect(capped.filled).toBe(true);
        } finally {
            harness.close();
        }
    });
});

// An unspaced Chinese or Japanese query has one term per pair of characters, so a sentence passes the index's limit.
const LONG_CHINESE = "我们今天一起去公园散步然后回家做饭吃完饭看电影睡觉";
const LONG_ENGLISH = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon";

describe("textSearch with more terms than the index reads", () => {
    it.each([LONG_CHINESE, LONG_ENGLISH])("searches the start of %s instead of failing", async (text) => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                const thread = await context.db.insert("threads", { model: "gpt-4o", status: "active", title: "T", userId: OWNER });

                await insertMessage(context, thread, 0, undefined, text);
            });

            const result: { messages: { text: string }[] } = await harness.run(
                async (context: any) => await context.runQuery(textSearch, { limit: 10, searchAllMessagesForUserId: OWNER, text }),
            );

            expect(result.messages.map((message) => message.text)).toEqual([text]);
        } finally {
            harness.close();
        }
    });
});

describe("searchThreads", () => {
    const titlesFor = async (
        harness: ReturnType<typeof lunoraTest>,
        searchQuery: string,
        scope: { excludeTemporary?: boolean; organizationId?: string | null; pageSize?: number } = {},
    ) => {
        const { pageSize = 10, ...rest } = scope;
        const result: any = await harness
            .withIdentity({ userId: OWNER } as never)
            .query(searchThreads as never, { paginationOpts: { cursor: null, numItems: pageSize }, searchQuery, ...rest } as never);

        return (result.page as { title: string }[]).map((thread) => thread.title);
    };

    it("finds a two-character Japanese word in a title older than the newest fifty", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                await context.db.insert("threads", { model: "gpt-4o", status: "active", title: "日本旅行の計画", userId: OWNER });

                for (let i = 0; i < 60; i += 1) {
                    await context.db.insert("threads", { model: "gpt-4o", status: "active", title: `filler ${i}`, userId: OWNER });
                }
            });

            expect(await titlesFor(harness, "日本")).toEqual(["日本旅行の計画"]);
        } finally {
            harness.close();
        }
    });

    it("applies the organization and temporary rules of the short-query scan to an indexed query", async () => {
        const harness = lunoraTest(schema as never);
        const titlesIn = async (scope: { excludeTemporary?: boolean; organizationId?: string | null }) => {
            const titles = await titlesFor(harness, "quarterly", scope);

            return titles.toSorted((a, b) => a.localeCompare(b));
        };

        try {
            await harness.run(async (context: any) => {
                const base = { model: "gpt-4o", status: "active", userId: OWNER };

                await context.db.insert("threads", { ...base, title: "quarterly personal" });
                await context.db.insert("threads", { ...base, organizationId: "org-1", title: "quarterly in org-1" });
                await context.db.insert("threads", { ...base, organizationId: "org-2", title: "quarterly in org-2" });
                await context.db.insert("threads", { ...base, isTemporary: true, organizationId: "org-1", title: "quarterly temporary" });
            });

            expect(await titlesIn({ organizationId: "org-1" })).toEqual(["quarterly in org-1"]);
            expect(await titlesIn({ organizationId: null })).toEqual(["quarterly personal"]);
            expect(await titlesIn({})).toEqual(["quarterly in org-1", "quarterly in org-2", "quarterly personal"]);
            expect(await titlesIn({ excludeTemporary: false, organizationId: "org-1" })).toEqual(["quarterly in org-1", "quarterly temporary"]);
        } finally {
            harness.close();
        }
    });

    it("finds the caller's own organization chats when other organizations' hits fill the index window", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                const base = { model: "gpt-4o", status: "active", userId: OWNER };

                await context.db.insert("threads", { ...base, organizationId: "org-1", title: "budget review" });

                // Four hits of another organization against a first window of two (`pageSize` 1, doubled): the one in scope is read only after widening.
                for (let i = 0; i < 4; i += 1) {
                    await context.db.insert("threads", { ...base, organizationId: "org-2", title: "budget" });
                }
            });

            expect(await titlesFor(harness, "budget", { organizationId: "org-1", pageSize: 1 })).toEqual(["budget review"]);
        } finally {
            harness.close();
        }
    });

    it("searches the start of a title query with more terms than the index reads", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                await context.db.insert("threads", { model: "gpt-4o", status: "active", title: LONG_CHINESE, userId: OWNER });
            });

            expect(await titlesFor(harness, LONG_CHINESE)).toEqual([LONG_CHINESE]);

            const titled: { title: string }[] = await harness
                .withIdentity({ userId: OWNER } as never)
                .query(searchThreadTitles as never, { limit: 10, query: LONG_CHINESE } as never);

            expect(titled.map((thread) => thread.title)).toEqual([LONG_CHINESE]);
        } finally {
            harness.close();
        }
    });
});
