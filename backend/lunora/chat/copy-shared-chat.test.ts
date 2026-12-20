/**
 * "Make my own copy" of a chat someone else owns (`copy-shared-chat.ts`): who may copy, what the copy holds, and that a double click
 * is one copy. The two internal steps run as the system, the way the action calls them, so the rows can be read back whole.
 *
 * `copySharedChat` itself runs too, with the shard hop (`callOnShard`) answered from the one test database: owner resolution, the
 * impersonation refusal and the refusal codes are proven here, the hop between two real shards is not.
 */
import type { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { harnessWithSqlite } from "../../test/better-auth-dates";
import { resolveLeafRow } from "../agent/branch-rows";
import { insertThread } from "../agent/table-writes";
import { resolveThreadReadAccess } from "../agent/thread-read-access";
import { setShardRoute } from "../lib/shard-routes";
import { MAX_LENGTH } from "../lib/validators";
import schema from "../schema";
import { setThreadOrgShare } from "./sharing";
import { COPY_FILE_PLACEHOLDER, COPY_MAX_BYTES, COPY_MAX_ROWS } from "./lib/shared-chat-copy";
import { copySharedChat, readCopySource, saveCopy } from "./copy-shared-chat";
import { COPY_REFUSAL_CODES } from "./lib/shared-chat-copy-codes";

// The harness gives a trigger no scheduler (`share-card-triggers.harness.ts`).
vi.mock("../agent/share-card-triggers", async (importOriginal) => {
    const { withoutScheduler } = await import("../agent/share-card-triggers.harness");

    return withoutScheduler(await importOriginal());
});

// Wraps the unbounded leaf read so a test can see whether the copy calls it; it still answers as before.
vi.mock("../agent/branch-rows", async (importOriginal) => {
    const original = await importOriginal<typeof import("../agent/branch-rows")>();

    return { ...original, resolveLeafRow: vi.fn(original.resolveLeafRow) };
});

// Wraps the access decision so a test can read how it was called; it still answers as before.
vi.mock("../agent/thread-read-access", async (importOriginal) => {
    const original = await importOriginal<typeof import("../agent/thread-read-access")>();

    return { ...original, resolveThreadReadAccess: vi.fn(original.resolveThreadReadAccess) };
});

const { hop, session, sessionFrom } = vi.hoisted(() => {
    const state = { impersonatedBy: undefined as string | undefined };

    return {
        hop: { run: async (_reference: unknown, _args: unknown): Promise<unknown> => undefined },
        session: state,
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId
                ? {
                      activeOrganization: null,
                      id: context.auth.userId,
                      impersonatedBy: state.impersonatedBy,
                      isAdmin: false,
                      userId: context.auth.userId,
                  }
                : null,
    };
});

// One database serves every shard in the harness: a call "on another shard" runs where it is.
vi.mock("../lib/cross-shard", () => {
    return { callOnShard: async (reference: unknown, args: unknown) => await hop.run(reference, args) };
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
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

// The action calls its steps through `internal.*`: the harness runs only registered functions, so those references resolve to them.
const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/internal", async (importOriginal) => {
    const { registeredApi } = await import("../../test/registered-api");

    return registeredApi(await importOriginal(), registry);
});

const { registerModule } = await import("../../test/registered-api");

registerModule(registry, "agent_sharing", await import("../agent/sharing"));
registerModule(registry, "lib_shard_routes", await import("../lib/shard-routes"));
registerModule(registry, "chat_sharing", await import("./sharing"));

const NOW = new Date("2026-06-01T12:00:00Z").getTime();
const OWNER = "copy-owner";
const GRANTEE = "copy-grantee";
const MEMBER = "copy-member";
const STRANGER = "copy-stranger";

let harness: ReturnType<typeof lunoraTest>;
let org = "";

const run = <T>(body: (ctx: any) => Promise<T>): Promise<T> => harness.run(body as never);
const route = async (kind: "thread-public" | "thread-share", value: string) => await run(async (ctx) => await setShardRoute(ctx, kind, value, OWNER));

const newThread = async (extra: Record<string, unknown> = {}): Promise<string> =>
    await run(
        async (ctx) =>
            await insertThread(ctx.db, {
                botId: "bot-secret",
                createdBy: OWNER,
                customSystemPrompt: "OWNER SYSTEM PROMPT",
                mode: "text",
                model: "openai/gpt-5",
                organizationId: org,
                projectId: "project-of-owner",
                status: "active",
                teamId: "team-of-owner",
                title: "Plan the launch",
                updatedAt: NOW,
                userId: OWNER,
                ...extra,
            } as never),
    );

const addRow = async (threadId: string, order: number, stepOrder: number, role: "assistant" | "user", text: string, extra: Record<string, unknown> = {}) =>
    await run(
        async (ctx) =>
            await ctx.db.insert("messages", {
                message: { content: text, role },
                order,
                providerOptions: { owner: "private" },
                status: "success",
                stepOrder,
                text,
                threadId,
                tool: false,
                userId: OWNER,
                ...extra,
            }),
    );

const grant = async (threadId: string, userId: string) =>
    await run(async (ctx) => await ctx.db.insert("threadAccess", { grantedAt: NOW, grantedBy: OWNER, ownerId: OWNER, permission: "read", threadId, userId }));

const readSource = async (threadId: string, callerId: string): Promise<any> =>
    await run(async (ctx) => await ctx.runQuery(readCopySource, { callerId, threadId } as never));

const save = async (threadId: string, userId: string, turns: unknown[], extra: Record<string, unknown> = {}): Promise<any> =>
    await run(async (ctx) => await ctx.runMutation(saveCopy, { sourceThreadId: threadId, turns, userId, ...extra } as never));

const rowsOf = async (threadId: string): Promise<any[]> =>
    await run(async (ctx) => {
        const { page } = await ctx.db.messages.findMany({ where: { threadId } });

        return page.toSorted((a: any, b: any) => a.order - b.order || a.stepOrder - b.stepOrder);
    });

const textsOf = async (threadId: string): Promise<string[]> => {
    const rows = await rowsOf(threadId);

    return rows.map((row) => row.text);
};

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    process.env.STORAGE_SIGNING_SECRET = "test-storage-signing-secret";
    session.impersonatedBy = undefined;
    ({ harness } = harnessWithSqlite(schema));
    hop.run = async (reference, args) => {
        const name = (reference as { __lunoraRef?: string }).__lunoraRef;

        return name === "chat_copy_shared_chat:readCopySource"
            ? await run(async (ctx) => await ctx.runQuery(readCopySource, args as never))
            : await run(async (ctx) => await ctx.runMutation(saveCopy, args as never));
    };
    org = (await run(async (ctx) => await ctx.db.insert("organization", { createdAt: 0, name: "Org", slug: "org" }))) as string;
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

describe("who may copy", () => {
    it("lets a grantee, an organization member and a viewer of a public chat copy, and nobody else", async () => {
        const granted = await newThread();
        const shared = await newThread();
        const published = await newThread({ isPublic: true, publicAccessToken: "tok-copy" });

        for (const id of [granted, shared, published]) {
            await addRow(id, 1, 0, "user", "hello");
            await addRow(id, 1, 1, "assistant", "hi there");
        }

        await grant(granted, GRANTEE);
        await run(async (ctx) => await ctx.db.insert("member", { createdAt: 0, organizationId: org, role: "member", userId: OWNER }));
        await run(async (ctx) => await ctx.db.insert("member", { createdAt: 0, organizationId: org, role: "member", userId: MEMBER }));
        await harness.withIdentity({ userId: OWNER } as never).mutation(setThreadOrgShare as never, { share: true, threadId: shared } as never);

        expect(await readSource(granted, GRANTEE)).toMatchObject({ ok: true });
        expect(await readSource(shared, MEMBER)).toMatchObject({ ok: true });
        expect(await readSource(published, STRANGER)).toMatchObject({ ok: true });
        expect(await readSource(granted, STRANGER)).toEqual({ ok: false, reason: "not-found" });
        expect(await readSource(shared, STRANGER)).toEqual({ ok: false, reason: "not-found" });
    });

    it("copies a masked row of the sharer as the label, never the placeholder", async () => {
        const threadId = await newThread();

        await addRow(threadId, 1, 0, "user", "write to ⟦N0a1b2c3d⟧", { maskOwner: OWNER });
        await addRow(threadId, 1, 1, "assistant", "Dear ⟦N0a1b2c3d⟧, hello", { maskOwner: OWNER });
        await grant(threadId, GRANTEE);

        const answer = await readSource(threadId, GRANTEE);
        const everything = JSON.stringify(answer);

        expect(answer.ok).toBe(true);
        expect(everything).toContain("write to [sensitive term]");
        expect(everything).toContain("Dear [sensitive term], hello");
        expect(everything).not.toContain("0a1b2c3d");
    });

    it("refuses a chat that is locked, in the trash, being deleted, temporary, run on a computer, or not text", async () => {
        const cases: Record<string, Record<string, unknown>> = {
            deleted: { deleted: true },
            deleting: { deletingAt: NOW },
            host: { runner: "host" },
            image: { mode: "image" },
            temporary: { isTemporary: true },
        };

        for (const [name, extra] of Object.entries(cases)) {
            const threadId = await newThread({ isPublic: true, publicAccessToken: `tok-${name}`, ...extra });

            await addRow(threadId, 1, 0, "user", "hello");
            await grant(threadId, GRANTEE);

            const answer = await readSource(threadId, GRANTEE);

            expect(answer.ok, name).toBe(false);
        }

        const locked = await newThread();

        await addRow(locked, 1, 0, "user", "hello");
        await grant(locked, GRANTEE);
        await run(async (ctx) => await ctx.db.patch("threads", locked, { lockedAt: NOW }));

        expect(await readSource(locked, GRANTEE)).toEqual({ ok: false, reason: "not-found" });
    });

    it("reads the grant from the primary: this read authorises a write into the caller's account", async () => {
        const threadId = await newThread();

        await addRow(threadId, 1, 0, "user", "question");
        await grant(threadId, GRANTEE);
        vi.mocked(resolveThreadReadAccess).mockClear();

        await readSource(threadId, GRANTEE);

        expect(resolveThreadReadAccess).toHaveBeenCalledTimes(1);
        const [call] = vi.mocked(resolveThreadReadAccess).mock.calls;

        expect(call?.[4]).toEqual({ primary: true });
    });

    it("sends the owner to Create branch instead", async () => {
        const threadId = await newThread();

        await addRow(threadId, 1, 0, "user", "hello");

        expect(await readSource(threadId, OWNER)).toEqual({ ok: false, reason: "own" });
    });
});

describe("what the copy holds", () => {
    it("takes text only: no tool call or output, a placeholder for a file, and nothing of the owner's configuration", async () => {
        const threadId = await newThread({ model: "custom:ollama/llama3" });

        await addRow(threadId, 1, 0, "user", "look at this", {
            message: {
                content: [
                    { text: "look at this", type: "text" },
                    { data: "storage:uploads/owner/private.png", mediaType: "image/png", type: "file" },
                ],
                role: "user",
            },
        });
        await addRow(threadId, 1, 1, "assistant", "", {
            message: { content: [{ input: { query: "PRIVATE QUERY" }, toolCallId: "c1", toolName: "web_search", type: "tool-call" }], role: "assistant" },
            tool: true,
        });
        await addRow(threadId, 1, 2, "assistant", "", {
            message: {
                content: [{ output: { type: "json", value: { secret: "PRIVATE OUTPUT" } }, toolCallId: "c1", toolName: "web_search", type: "tool-result" }],
                role: "tool",
            },
            tool: true,
        });
        await addRow(threadId, 1, 3, "assistant", "the answer");
        await grant(threadId, GRANTEE);

        const source = await readSource(threadId, GRANTEE);
        const wire = JSON.stringify(source);

        expect(source.ok).toBe(true);
        expect(source.turns.map((turn: { role: string }) => turn.role)).toEqual(["user", "assistant"]);
        expect(source.turns[0].text).toBe(`look at this\n\n${COPY_FILE_PLACEHOLDER}`);
        expect(source.turns[1].text).toBe("the answer");

        for (const hidden of ["PRIVATE", "web_search", "private.png", OWNER, "OWNER SYSTEM PROMPT", "project-of-owner", "bot-secret"]) {
            expect(wire).not.toContain(hidden);
        }

        // The owner's own endpoint is not carried over; the title is.
        expect(source).not.toHaveProperty("model");
        expect(source.title).toBe("Plan the launch");
    });

    it("follows the active path of a branched chat, not the replies the owner left", async () => {
        const threadId = await newThread();
        const prompt = await addRow(threadId, 1, 0, "user", "question");

        // Rows share a clock tick under fake timers, and ties in (order, step, time) fall to the random id: move the clock between them.
        vi.setSystemTime(NOW + 1000);

        const kept = await addRow(threadId, 1, 1, "assistant", "kept reply");

        vi.setSystemTime(NOW + 2000);
        await addRow(threadId, 1, 1, "assistant", "abandoned reply", { parentMessageId: prompt });
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { activeLeafMessageId: kept }));
        await grant(threadId, GRANTEE);

        const source = await readSource(threadId, GRANTEE);

        expect(source.turns.map((turn: { text: string }) => turn.text)).toEqual(["question", "kept reply"]);
    });

    it("refuses a chat past the row or character cap instead of cutting it", async () => {
        const rows = await newThread();

        for (let index = 1; index <= COPY_MAX_ROWS + 1; index += 1) {
            await addRow(rows, index, 0, "user", "x");
        }

        await grant(rows, GRANTEE);
        expect(await readSource(rows, GRANTEE)).toEqual({ ok: false, reason: "too-long" });

        const long = await newThread();

        await addRow(long, 1, 0, "user", "é".repeat(COPY_MAX_BYTES / 2 + 1));
        await grant(long, GRANTEE);
        expect(await readSource(long, GRANTEE)).toEqual({ ok: false, reason: "too-long" });
    });
});

describe("the new chat", () => {
    it("belongs to the caller alone, in their personal space, with their own marked rows and no link back", async () => {
        const threadId = await newThread();

        await addRow(threadId, 1, 0, "user", "question");
        await addRow(threadId, 1, 1, "assistant", "answer");
        await grant(threadId, GRANTEE);

        const source = await readSource(threadId, GRANTEE);
        const copy = await save(threadId, GRANTEE, source.turns, { model: source.model, title: source.title });
        const stored = await run(async (ctx) => await ctx.db.get("threads", copy.threadId));
        const rows = await rowsOf(copy.threadId);

        expect(copy.reused).toBe(false);
        expect(stored).toMatchObject({ mode: "text", model: "openai/gpt-5", status: "active", title: "Plan the launch", userId: GRANTEE });

        for (const key of ["organizationId", "projectId", "teamId", "botId", "customSystemPrompt", "isPublic", "publicAccessToken", "orgSharedWith"]) {
            expect(stored, key).not.toHaveProperty(key);
        }

        expect(rows.map((row) => [row.order, row.stepOrder, row.status, row.tool, row.userId, row.text])).toEqual([
            [1, 0, "success", false, GRANTEE, "question"],
            [1, 1, "success", false, GRANTEE, "answer"],
        ]);
        // The words are the sharer's, so they are not the caller's typing, and no owner column rides along.
        expect(rows[0].typedText).toBeUndefined();
        expect(rows[0].message.content[0].providerOptions.neore).toMatchObject({ guestText: true, notTyped: { draft: "collaborator" } });
        expect(rows[0]).not.toHaveProperty("providerOptions");
        expect(rows[0]).not.toHaveProperty("fileIds");

        const { page: links } = await run(async (ctx) => await ctx.db.threadRelationships.findMany({ where: { threadId: copy.threadId } }));

        expect(links).toHaveLength(0);
    });

    it("answers a double click with the first copy, and makes a new one once that copy is in the trash", async () => {
        const threadId = await newThread();

        await addRow(threadId, 1, 0, "user", "question");
        await grant(threadId, GRANTEE);

        const { turns } = await readSource(threadId, GRANTEE);
        const first = await save(threadId, GRANTEE, turns);
        const second = await save(threadId, GRANTEE, turns);

        expect(second).toEqual({ reused: true, threadId: first.threadId });

        await run(async (ctx) => await ctx.db.patch("threads", first.threadId, { deleted: true }));

        const third = await save(threadId, GRANTEE, turns);

        expect(third.reused).toBe(false);
        expect(third.threadId).not.toBe(first.threadId);

        const { page: threads } = await run(async (ctx) => await ctx.db.threads.findMany({ where: { userId: GRANTEE } }));

        expect(threads).toHaveLength(2);
    });
});

describe("the public link and files", () => {
    it("lets a signed-in viewer copy a public chat by its token, without the owner's language, and refuses a bad token", async () => {
        const threadId = await newThread({ isPublic: true, language: "de", publicAccessToken: "tok-public" });

        await addRow(threadId, 1, 0, "user", "hello");

        const viaToken: any = await run(async (ctx) => await ctx.runQuery(readCopySource, { callerId: STRANGER, publicAccessToken: "tok-public" } as never));
        const viaId: any = await readSource(threadId, STRANGER);

        expect(viaToken).toMatchObject({ ok: true, threadId });
        expect(viaToken).not.toHaveProperty("language");
        expect(viaId).toMatchObject({ ok: true });

        await grant(threadId, GRANTEE);
        expect(await readSource(threadId, GRANTEE)).toMatchObject({ language: "de" });

        await expect(run(async (ctx) => await ctx.runQuery(readCopySource, { callerId: STRANGER, publicAccessToken: "tok-other" } as never))).resolves.toEqual({
            ok: false,
            reason: "not-found",
        });
    });

    it("leaves a placeholder for a file the assistant made, as it does for one a person attached", async () => {
        const threadId = await newThread();

        await addRow(threadId, 1, 0, "user", "draw a cat");
        await addRow(threadId, 1, 1, "assistant", "here it is", {
            message: {
                content: [
                    { text: "here it is", type: "text" },
                    { data: "storage:agent-files/cat.png", mediaType: "image/png", type: "file" },
                ],
                role: "assistant",
            },
        });
        await grant(threadId, GRANTEE);

        const source = await readSource(threadId, GRANTEE);

        expect(source.turns[1].text).toBe(`here it is\n\n${COPY_FILE_PLACEHOLDER}`);
        expect(JSON.stringify(source)).not.toContain("cat.png");
    });

    it("answers too-long, never a thrown limit, for a chat whose tool output is large though its text is short", async () => {
        const threadId = await newThread();
        const output = "x".repeat(1_500_000);

        await addRow(threadId, 1, 0, "user", "question");

        for (let step = 1; step <= 25; step += 1) {
            await addRow(threadId, 1, step, "assistant", "", {
                message: {
                    content: [{ output: { type: "text", value: output }, toolCallId: `call-${step}`, toolName: "fetch", type: "tool-result" }],
                    role: "tool",
                },
                tool: true,
            });
        }

        await grant(threadId, GRANTEE);

        expect(await readSource(threadId, GRANTEE)).toEqual({ ok: false, reason: "too-long" });
    });

    it("answers too-long, not a read of every row, when the stored leaf is gone and the rows are large", async () => {
        const threadId = await newThread();
        const output = "x".repeat(1_500_000);

        await addRow(threadId, 1, 0, "user", "question");

        for (let step = 1; step <= 25; step += 1) {
            await addRow(threadId, 1, step, "assistant", "", {
                message: {
                    content: [{ output: { type: "text", value: output }, toolCallId: `call-${step}`, toolName: "fetch", type: "tool-result" }],
                    role: "tool",
                },
                tool: true,
            });
        }

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { activeLeafMessageId: "gone-leaf" }));
        await grant(threadId, GRANTEE);

        // `resolveLeafRow` falls back to loading every row of the thread: the copy reads the leaf under its byte budget instead.
        vi.mocked(resolveLeafRow).mockClear();

        expect(await readSource(threadId, GRANTEE)).toEqual({ ok: false, reason: "too-long" });
        expect(resolveLeafRow).not.toHaveBeenCalled();
    });

    it("finds the displayed leaf under the byte budget when the stored leaf is gone or behind later replies", async () => {
        const threadId = await newThread();
        const prompt = await addRow(threadId, 1, 0, "user", "question");

        vi.setSystemTime(NOW + 1000);

        const first = await addRow(threadId, 1, 1, "assistant", "first reply");

        vi.setSystemTime(NOW + 2000);
        await addRow(threadId, 2, 0, "user", "follow-up", { parentMessageId: first });
        await grant(threadId, GRANTEE);

        const expected = ["question", "first reply", "follow-up"];
        const texts = async () => {
            const source = await readSource(threadId, GRANTEE);

            return (source.turns as { text: string }[]).map((turn) => turn.text);
        };

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { activeLeafMessageId: "gone-leaf" }));
        expect(await texts()).toEqual(expected);

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { activeLeafMessageId: prompt }));
        expect(await texts()).toEqual(expected);
    });

    it("caps a stored title the copy would be refused for, on code points, so a surrogate pair is not split", async () => {
        const long = await newThread({ title: `  ${"t".repeat(MAX_LENGTH.long + 50)}` });
        const pairs = await newThread({ title: `a${"😀".repeat(MAX_LENGTH.long / 2)}` });

        for (const threadId of [long, pairs]) {
            await addRow(threadId, 1, 0, "user", "question");
            await grant(threadId, GRANTEE);
        }

        const longSource = await readSource(long, GRANTEE);

        expect(longSource.title).toBe("t".repeat(MAX_LENGTH.long));

        const pairSource = await readSource(pairs, GRANTEE);

        expect(pairSource.title.length).toBeLessThanOrEqual(MAX_LENGTH.long);
        expect(pairSource.title.isWellFormed()).toBe(true);
        expect(pairSource.title).toBe(`a${"😀".repeat(MAX_LENGTH.long / 2 - 1)}`);

        // The capped title is accepted by the save, which refuses anything longer.
        for (const source of [longSource, pairSource]) {
            const copy = await save(source.threadId, GRANTEE, source.turns, { title: source.title });

            expect(copy.reused).toBe(false);
        }
    });

    it("counts bytes, not characters: a text of multi-byte characters just under the cap copies whole", async () => {
        const threadId = await newThread();
        const text = "é".repeat(COPY_MAX_BYTES / 2);

        await addRow(threadId, 1, 0, "user", text);
        await grant(threadId, GRANTEE);

        const source = await readSource(threadId, GRANTEE);
        const copy = await save(threadId, GRANTEE, source.turns);

        const [row] = await rowsOf(copy.threadId);

        expect(row.text).toBe(text);
    });
});

describe("copySharedChat", () => {
    const copyAs = async (userId: string, args: Record<string, unknown>): Promise<any> =>
        await harness.withIdentity({ userId } as never).action(copySharedChat as never, args as never);

    it("copies for a grantee into their own account, once for a double click, and leaves the original alone", async () => {
        const threadId = await newThread();

        await addRow(threadId, 1, 0, "user", "question");
        await addRow(threadId, 1, 1, "assistant", "answer");
        await grant(threadId, GRANTEE);

        const first = await copyAs(GRANTEE, { threadId });
        const second = await copyAs(GRANTEE, { threadId });
        const stored = await run(async (ctx) => await ctx.db.get("threads", first.threadId));

        expect(second).toEqual(first);
        expect(stored).toMatchObject({ title: "Plan the launch", userId: GRANTEE });
        expect(stored).not.toHaveProperty("projectId");
        expect(await textsOf(first.threadId)).toEqual(["question", "answer"]);
        expect(await textsOf(threadId)).toEqual(["question", "answer"]);
    });

    it("is a frozen copy: a message sent in the original between the read and the save is not in it, and the original is untouched", async () => {
        const threadId = await newThread();

        await addRow(threadId, 1, 0, "user", "question");
        await addRow(threadId, 1, 1, "assistant", "answer");
        await grant(threadId, GRANTEE);

        const hopped = hop.run;

        hop.run = async (reference, args) => {
            const result = await hopped(reference, args);

            if ((reference as { __lunoraRef?: string }).__lunoraRef === "chat_copy_shared_chat:readCopySource") {
                await addRow(threadId, 2, 0, "user", "asked after the click");
            }

            return result;
        };

        const copy = await copyAs(GRANTEE, { threadId });

        expect(await textsOf(copy.threadId)).toEqual(["question", "answer"]);
        expect(await textsOf(threadId)).toEqual(["question", "answer", "asked after the click"]);
    });

    it("copies a public chat by its token for a signed-in viewer", async () => {
        const threadId = await newThread({ isPublic: true, publicAccessToken: "tok-action" });

        await addRow(threadId, 1, 0, "user", "hello");
        await route("thread-public", "tok-action");

        const copy = await copyAs(STRANGER, { publicAccessToken: "tok-action" });

        expect(await textsOf(copy.threadId)).toEqual(["hello"]);
    });

    it("refuses with a code: no access, the owner's own chat, a locked chat, both or neither name, and an impersonating admin", async () => {
        const threadId = await newThread();

        await addRow(threadId, 1, 0, "user", "hello");
        await grant(threadId, GRANTEE);
        // A route says where the chat lives, not who may read it.
        await route("thread-share", threadId);

        await expect(copyAs(STRANGER, { threadId })).rejects.toMatchObject({ data: { code: COPY_REFUSAL_CODES["not-found"] } });
        await expect(copyAs(OWNER, { threadId })).rejects.toMatchObject({ data: { code: COPY_REFUSAL_CODES.own } });
        await expect(copyAs(GRANTEE, {})).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(copyAs(GRANTEE, { publicAccessToken: "x", threadId })).rejects.toMatchObject({ code: "BAD_REQUEST" });

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: NOW }));
        await expect(copyAs(GRANTEE, { threadId })).rejects.toMatchObject({ data: { code: COPY_REFUSAL_CODES["not-found"] } });
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: null }));

        session.impersonatedBy = "admin-1";
        await expect(copyAs(GRANTEE, { threadId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
});
