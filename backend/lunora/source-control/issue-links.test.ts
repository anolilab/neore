/**
 * Issue links through the real tables: the message write links what the owner pasted and an agent's tool the issue it
 * works on, search lists those threads by the issue, the thread's delete and restore carry the links, and only their owner
 * takes one off.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { saveEditedSiblingHandler } from "../agent/branches";
import { addMessagesHandler } from "../agent/messages";
import { _deletePageForThreadId, restoreThread, softDeleteThread } from "../agent/threads";
import { appWrittenTextPart } from "../chat/lib/attached-text";
import { COMPUTER_MARKS, withNotTypedMarks } from "../lib/not-typed-text";
import schema from "../schema";
import { issueLinkAllowed, linkIssue } from "./issue-agent";
import { linkTypedIssues } from "./issue-links";
import { listForThread, removeLink } from "./issue-threads";
import { findThreadsByReference } from "./pr-threads";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, userId: context.auth.userId } : null,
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

beforeAll(async () => {
    registerModule(registry, "chat_functions", await import("../chat/functions"));
    registerModule(registry, "agent_threads", await import("../agent/threads"));
}, 60_000);

const A = "user-a";
const B = "user-b";
const issue = (number: number): string => `https://github.com/octo/hello/issues/${String(number)}`;

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const as = (userId: string) => harness.withIdentity({ userId });

const thread = async (title: string, extra: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(async (ctx: any) => await ctx.db.insert("threads", { mode: "text", status: "active", title, userId: A, ...extra }));

/** A message as a send saves it. */
const say = async (threadId: string, content: unknown, args: Record<string, unknown> = {}): Promise<void> => {
    await harness.run(async (ctx: any) => {
        await addMessagesHandler(ctx, {
            fromUser: true,
            messages: [{ message: { content, role: "user" }, status: "success" }],
            threadId,
            userId: A,
            ...args,
        } as never);
    });
};

/** By address: links saved from one message share a timestamp, so their stored order is not fixed. */
const links = async (): Promise<any[]> => {
    const rows: any[] = await harness.run(async (ctx: any) => await ctx.db.query("threadIssueLinks").collect());

    return rows.toSorted((a, b) => a.url.localeCompare(b.url));
};

const search = async (searchQuery: string, args: Record<string, unknown> = {}): Promise<any[]> => {
    const result: any = await as(A).query(
        registry.get("chat_functions:searchThreads") as never,
        { includeLinkedPullRequests: true, paginationOpts: { cursor: null, numItems: 20 }, searchQuery, ...args } as never,
    );

    return result.page;
};

describe("linking the issues pasted into a message", () => {
    it("links each issue once, with the address built from its parts", async () => {
        const threadId = await thread("Work");

        await say(threadId, "look at https://github.com/Octo/Hello/issues/12?x=1 and https://linear.app/acme/issue/ENG-3/slug");
        await say(threadId, `again: ${issue(12)}`);

        expect(await links()).toMatchObject([
            { createdBy: "owner", key: "octo/hello#12", number: 12, threadId, tracker: "github", url: issue(12), userId: A },
            { key: "eng-3", tracker: "linear", url: "https://linear.app/acme/issue/ENG-3" },
        ]);
    });

    it("takes at most 5 links from one message and 20 for one thread", async () => {
        const threadId = await thread("Work");
        const batch = (from: number): string => Array.from({ length: 7 }, (_, index) => issue(from + index)).join(" ");

        await say(threadId, batch(1));

        expect(await links()).toHaveLength(5);

        for (const from of [10, 20, 30, 40]) {
            await say(threadId, batch(from));
        }

        expect(await links()).toHaveLength(20);
    });

    it.each([
        ["another person's message", issue(1), { userId: B }, {}],
        ["a quoted line", `> ${issue(1)}\n\nwhat is this?`, {}, {}],
        ["a code block", `\`\`\`json\n{ "body": "${issue(1)}" }\n\`\`\``, {}, {}],
        ["a longer fence around a shorter one", `\`\`\`\`json\n\`\`\`\n${issue(1)}\n\`\`\`\n${issue(1)}\n\`\`\`\``, {}, {}],
        ["a fence of tildes around one of backticks", `~~~\n\`\`\`\n\`\`\`\n${issue(1)}\n~~~`, {}, {}],
        ["a fence that is never closed", `\`\`\`\nlog\n\n${issue(1)}`, {}, {}],
        ["a code block in a chat on a computer", `\`\`\`json\n${issue(1)}\n\`\`\``, {}, { runner: "host" }],
        ["the app's text", [appWrittenTextPart(issue(1))], {}, {}],
        ["a draft from a prompt link", [withNotTypedMarks({ text: issue(1), type: "text" }, { draft: "promptLink" })], {}, {}],
        ["a message nobody is sending", issue(1), { fromUser: false }, {}],
        ["an imported turn", issue(1), { linkIssues: false }, {}],
        ["a temporary chat", issue(1), {}, { isTemporary: true }],
        ["a computer's prompt recalled into a cloud chat", [withNotTypedMarks({ text: issue(1), type: "text" }, COMPUTER_MARKS)], {}, {}],
        ["a link's draft in a chat on a computer", [withNotTypedMarks({ text: issue(1), type: "text" }, { draft: "promptLink" })], {}, { runner: "host" }],
    ])("links nothing from %s", async (_case, content, args, extra) => {
        await say(await thread("Work", extra), content, args);

        expect(await links()).toStrictEqual([]);
    });

    it("links the issue of a prompt an older desktop app saved, which does not say who typed it", async () => {
        await say(await thread("Work", { runner: "host" }), [withNotTypedMarks({ text: issue(1), type: "text" }, COMPUTER_MARKS)]);

        expect(await links()).toMatchObject([{ url: issue(1) }]);
    });

    it("reads nothing without an issue link, and a failed read never reaches the message", async () => {
        const query = vi.fn(() => {
            throw new Error("read failed");
        });
        const save = async (typedText: string): Promise<void> => {
            await linkTypedIssues({ db: { query }, now: 1 } as never, {
                message: { content: typedText, role: "user" },
                thread: { _id: "t", userId: A } as never,
                typedText,
                userId: A,
            });
        };

        await save("see https://example.com/docs and #12");

        expect(query).not.toHaveBeenCalled();
        await expect(save(issue(1))).resolves.toBeUndefined();
        expect(query).toHaveBeenCalledOnce();
    });

    it("links only what an edit adds, not what the message already held", async () => {
        const threadId = await thread("Work");

        // A collaborator's message the owner corrects: its issue is not the owner's paste.
        await say(threadId, `see ${issue(1)}`, { userId: B });
        await harness.run(async (ctx: any) => {
            const original = await ctx.db.query("messages").first();

            await saveEditedSiblingHandler(ctx, {
                message: { content: `please see ${issue(1)} and ${issue(2)}`, role: "user" },
                originalMessageId: original._id,
                userId: A,
            });
        });

        expect(await links()).toMatchObject([{ threadId, url: issue(2) }]);
    });

    it("links an address typed right before a code block and one after it, not the one in it", async () => {
        await say(await thread("Work", { runner: "host" }), `see ${issue(1)}\n\`\`\`json\n${issue(2)}\n\`\`\`\nFixes ${issue(3)}`);

        expect(await links()).toMatchObject([{ url: issue(1) }, { url: issue(3) }]);
    });

    it("links an address an edit moves out of a code block, and keeps the link of one it moves into it", async () => {
        const threadId = await thread("Work");

        await say(threadId, `${issue(1)}\n\`\`\`\n${issue(2)}\n\`\`\``);
        expect(await links()).toMatchObject([{ url: issue(1) }]);

        await harness.run(async (ctx: any) => {
            const original = await ctx.db.query("messages").first();

            await saveEditedSiblingHandler(ctx, {
                message: { content: `${issue(2)}\n\`\`\`\n${issue(1)}\n${issue(3)}\n\`\`\``, role: "user" },
                originalMessageId: original._id,
                userId: A,
            });
        });

        expect(await links()).toMatchObject([{ url: issue(1) }, { url: issue(2) }]);
    });

    it("links a model comparison once, on the chat that holds its columns", async () => {
        const parentThreadId = await thread("Comparison");

        for (const title of ["Model one", "Model two"]) {
            const threadId = await thread(title);

            await harness.run(
                async (ctx: any) => await ctx.db.insert("threadRelationships", { branchType: "comparison", createdAt: 1, parentThreadId, threadId, userId: A }),
            );
            await say(threadId, issue(1));
        }

        expect(await links()).toMatchObject([{ threadId: parentThreadId, url: issue(1) }]);
        expect(await links()).toHaveLength(1);
    });

    it("links the first message of a new chat", async () => {
        const { createThreadWithInitialMessage } = await import("../chat/functions");
        const { threadId }: any = await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(createThreadWithInitialMessage, {
                    messageContent: [{ text: `fix ${issue(4)}`, type: "text" }],
                    model: "openai/gpt-5-mini",
                    userId: A,
                }),
        );

        expect(await links()).toMatchObject([{ threadId, url: issue(4) }]);
    });
});

describe("searching by an issue", () => {
    it("lists the issue's threads first, after the pull request's, each once", async () => {
        const both = await thread("Both");
        const pasted = await thread("Refactor the parser");

        await thread("Ticket 42 notes");
        await say(both, issue(42));
        await say(pasted, issue(42));
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("pullRequestThreads", {
                createdAt: 1,
                kind: "attached",
                number: 42,
                repository: "octo/hello",
                threadId: both,
                title: "t",
                url: "https://github.com/octo/hello/pull/42",
                userId: A,
            });
        });

        const page = await search("42");

        expect(page.map((row) => row.title)).toStrictEqual(["Both", "Refactor the parser", "Ticket 42 notes"]);
        expect(page[0]).toMatchObject({ linkedPullRequest: { number: 42, repository: "octo/hello" } });
        expect(page[1]).toMatchObject({ _id: pasted, linkedIssue: "octo/hello#42" });
        expect(await as(A).query(findThreadsByReference as never, { query: issue(42) } as never)).toMatchObject([
            { issue: "octo/hello#42", number: 42, repository: "octo/hello" },
            { issue: "octo/hello#42", number: 42, repository: "octo/hello" },
        ]);
    });

    it("leaves an ordinary query, and a caller that does not ask, as before", async () => {
        const threadId = await thread("Ticket ENG-9 notes");

        await say(await thread("Pasted"), "https://acme.atlassian.net/browse/ENG-9");

        const ordinary = await search("notes");
        const unasked = await search("ENG-9", { includeLinkedPullRequests: false });

        expect(ordinary.map((row) => row._id)).toStrictEqual([threadId]);
        expect(unasked.map((row) => row._id)).toStrictEqual([threadId]);
    });

    it("keeps to the workspace and leaves out locked and deleted threads", async () => {
        const team = await thread("Team", { organizationId: "org-1" });
        const locked = await thread("Locked");
        const trashed = await thread("Trashed");

        for (const threadId of [await thread("Personal"), team, locked, trashed]) {
            await say(threadId, issue(8));
        }

        await harness.run(async (ctx: any) => {
            await ctx.db.patch("threads", locked, { lockedAt: 1 });
            await ctx.runMutation(softDeleteThread, { threadId: trashed });
        });

        const inPersonal = await search("#8", { organizationId: null });
        const inTeam = await search("#8", { organizationId: "org-1" });

        expect(inPersonal.map((row) => row.title)).toStrictEqual(["Personal"]);
        expect(inTeam.map((row) => row._id)).toStrictEqual([team]);
    });
});

describe("a thread's issue links", () => {
    it("follow its delete, restore and hard delete", async () => {
        const threadId = await thread("Work");
        const run = async (mutation: unknown) => await harness.run(async (ctx: any) => await ctx.runMutation(mutation, { threadId }));

        await say(threadId, issue(1));
        await run(softDeleteThread);

        expect(await search("#1")).toStrictEqual([]);

        await run(restoreThread);

        expect(await search("#1")).toMatchObject([{ _id: threadId, linkedIssue: "octo/hello#1" }]);

        // More than a paste may add, as a merge of two accounts can leave.
        await harness.run(async (ctx: any) => {
            const { _creationTime, _id, ...link } = await ctx.db.query("threadIssueLinks").first();

            for (let number = 2; number <= 45; number += 1) {
                await ctx.db.insert("threadIssueLinks", { ...link, key: `octo/hello#${String(number)}`, number, url: issue(number) });
            }
        });
        await run(_deletePageForThreadId);

        expect(await links()).toStrictEqual([]);
    });

    it("are listed and removed by their owner alone, and need the passcode while locked", async () => {
        const threadId = await thread("Work");

        await say(threadId, issue(1));

        const list = async (userId: string): Promise<any[]> => await as(userId).query(listForThread as never, { threadId } as never);
        const [link] = await list(A);
        const remove = async (userId: string) => await as(userId).mutation(removeLink as never, { linkId: link.id } as never);

        expect(link).toMatchObject({ reference: "octo/hello#1", url: issue(1) });
        expect(await list(B)).toStrictEqual([]);
        await expect(remove(B)).rejects.toThrow("That issue link is not there");

        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { lockedAt: 1 }));

        expect(await list(A)).toStrictEqual([]);

        await remove(A);

        expect(await links()).toStrictEqual([]);
    });
});

describe("an issue an agent links", () => {
    const link = async (threadId: string, url: string, userId = A): Promise<unknown> =>
        await harness.run(async (ctx: any) => await ctx.runMutation(linkIssue, { threadId, url, userId }));

    it("is saved once as the agent's, and leaves the owner's own link the owner's", async () => {
        const threadId = await thread("Work");

        await say(threadId, issue(1));

        expect(await link(threadId, issue(1))).toStrictEqual({ reference: "octo/hello#1", status: "already_linked" });
        expect(await link(threadId, "https://github.com/Octo/Hello/issues/2?x=1")).toStrictEqual({ reference: "octo/hello#2", status: "added" });
        expect(await link(threadId, issue(2))).toStrictEqual({ reference: "octo/hello#2", status: "already_linked" });
        expect(await link(threadId, "https://git.acme.dev/group/project/-/issues/3")).toStrictEqual({ status: "unsupported_host" });
        expect(await links()).toMatchObject([
            { createdBy: "owner", url: issue(1) },
            { createdBy: "agent", threadId, url: issue(2), userId: A },
        ]);
    });

    it("stops at the chat's 20 links", async () => {
        const threadId = await thread("Work");

        for (let number = 1; number <= 20; number += 1) {
            await link(threadId, issue(number));
        }

        expect(await link(threadId, issue(21))).toStrictEqual({ reference: "octo/hello#21", status: "full" });
        expect(await links()).toHaveLength(20);
    });

    it("goes on the chat that holds a model comparison's columns", async () => {
        const parentThreadId = await thread("Comparison");
        const threadId = await thread("Model one");

        await harness.run(
            async (ctx: any) => await ctx.db.insert("threadRelationships", { branchType: "comparison", createdAt: 1, parentThreadId, threadId, userId: A }),
        );
        await link(threadId, issue(1));

        expect(await links()).toMatchObject([{ threadId: parentThreadId }]);

        // The column is still open to the agent; the chat the link would go on is not.
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", parentThreadId, { lockedAt: 1 }));

        expect(await link(threadId, issue(2))).toStrictEqual({ status: "not_allowed" });
        expect(await links()).toHaveLength(1);
    });

    it.each([
        ["another person's chat", { userId: B }],
        ["a temporary chat", { isTemporary: true }],
        ["a locked chat", { lockedAt: 1 }],
        ["a chat in the trash", { deleted: true }],
        ["a chat being deleted", { deletingAt: 1 }],
        ["a public chat", { isPublic: true }],
        ["a sub-agent's chat", { tags: ["sub-agent"] }],
    ])("is refused in %s", async (_case, extra) => {
        const threadId = await thread("Work", extra);

        expect(await link(threadId, issue(1))).toStrictEqual({ status: "not_allowed" });
        expect(await harness.run(async (ctx: any) => await ctx.runQuery(issueLinkAllowed, { threadId, userId: A }))).toBe(false);
        expect(await links()).toStrictEqual([]);
    });

    it("is refused once someone else was given the chat", async () => {
        const threadId = await thread("Work");

        await harness.run(
            async (ctx: any) => await ctx.db.insert("threadAccess", { grantedAt: 1, grantedBy: A, ownerId: A, permission: "write", threadId, userId: B }),
        );

        expect(await link(threadId, issue(1))).toStrictEqual({ status: "not_allowed" });
    });
});
