/**
 * A teammate's proposed message through the real procedures and schema: who may have one held, for which run, what is
 * stored, what each side sees, when the run may take it, and every way it stops being held. The suite sets the mark a
 * run puts on its own stream row; the run side is `execute.run.test.ts`.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const { check, feature, impersonation, mask, ownerRequest, sessionFrom } = vi.hoisted(() => {
    const impersonationState = { by: undefined as string | undefined };

    return {
        check: { texts: [] as string[][], verdict: "clean" as "clean" | "flagged" | "unavailable" },
        feature: { on: true },
        impersonation: impersonationState,
        // The sender's sensitive terms, read on their own shard by the action.
        mask: { of: new Map<string, string>() },
        ownerRequest: { open: false },
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId
                ? { activeOrganization: null, id: context.auth.userId, impersonatedBy: impersonationState.by, isAdmin: false, userId: context.auth.userId }
                : null,
    };
});

vi.mock("../env", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../env")>()),
        get TEAMMATE_STEERING() {
            return feature.on;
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

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

vi.mock("../lib/services", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/services")>()), gatewayFetch: () => async () => new Response(null, { status: 204 }) };
});

vi.mock("./lib/media-prompt-safety", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./lib/media-prompt-safety")>()),
        askGatewayAboutPrompt: async (_fetch: unknown, texts: string[]) => {
            check.texts.push(texts);

            return { verdict: check.verdict };
        },
    };
});

vi.mock("./lib/sensitive-terms-read", async (importOriginal) => {
    const { createSensitiveTermMask } = await import("./lib/sensitive-terms");

    return {
        ...(await importOriginal<typeof import("./lib/sensitive-terms-read")>()),
        readSensitiveTermMask: async (_ctx: unknown, userId: string) => {
            const term = mask.of.get(userId);

            return term === undefined ? undefined : createSensitiveTermMask([{ id: "0000abcd", term }]);
        },
    };
});

vi.mock("./lib/owner-run-guard", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("./lib/owner-run-guard")>()), ownerRequestOpen: async () => ownerRequest.open };
});

vi.mock("../lib/job-queue", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/job-queue")>()), enqueueJob: async () => "job" };
});

// eslint-disable-next-line import/first -- the mocks above must be hoisted before these load
import schema from "../schema";
// eslint-disable-next-line import/first
import { dropQueuedSteersForThread } from "./lib/steer-cleanup";
// eslint-disable-next-line import/first
import { deliverSteers, steerRun, withdrawSteer } from "./steering";
// eslint-disable-next-line import/first
import { getActiveStreamForThread } from "./streaming";
// eslint-disable-next-line import/first
import { declareTeammateState } from "./teammate-steering";
// eslint-disable-next-line import/first
import { eraseStartClaimsOfUser } from "./start-claim";
// eslint-disable-next-line import/first
import { recordPendingToolApprovals } from "./tool-permissions";
// eslint-disable-next-line import/first
import { holdRunForPerson, setStreamStatus, stopActiveForThread } from "./streaming/persistent/library";
// eslint-disable-next-line import/first
import { acceptHeldSteer, ackHeldSteer, proposeSteer, vetoHeldSteer, withdrawHeldSteer } from "./teammate-steering";

beforeAll(async () => {
    registerModule(registry, "chat_teammate_steering", await import("./teammate-steering"));
});

type Harness = ReturnType<typeof lunoraTest>;

const OWNER = "owner-user";
const WRITER = "writer-user";
const SECOND = "second-writer";
const READER = "reader-user";
const STRANGER = "stranger-user";

let harness: Harness;
let threadId: string;
let streamId: string;
const sessions = new Map<string, string>();

const signIn = async (userId: string, extra: Record<string, unknown> = {}): Promise<void> => {
    const sessionId = (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("session", {
                createdAt: 1,
                expiresAt: Number.MAX_SAFE_INTEGER,
                token: `token-${userId}-${String(sessions.size)}`,
                updatedAt: 1,
                userId,
                ...extra,
            }),
    )) as string;

    sessions.set(userId, sessionId);
};

const as = (userId: string) => harness.withIdentity({ sessionId: sessions.get(userId), userId } as never);

const insert = async (table: string, fields: Record<string, unknown>): Promise<string> =>
    await harness.run(async (ctx: any) => await ctx.db.insert(table, fields));

const insertStream = async ({ open = true, ...fields }: Record<string, unknown> = {}): Promise<string> =>
    await insert("persistentStreams", {
        expiresAt: Date.now() + 60_000,
        messageId: "prompt",
        ...(open === true && { openToTeammates: true }),
        status: "streaming",
        streamingConfig: { contentType: "text", model: "test-model" },
        threadId,
        userId: OWNER,
        ...fields,
    });

/** Replaces the reply under test with one that never declared itself open. */
const useClosedStream = async (): Promise<void> => {
    streamId = await insertStream({ open: false });
};

const patchStream = async (fields: Record<string, unknown>): Promise<void> => {
    await harness.run(async (ctx: any) => await ctx.db.patch("persistentStreams", streamId, fields));
};

const entries = async (stream = streamId): Promise<{ authorId?: string; id: string; status: string; text?: string; windowMs?: number }[]> => {
    const row = await harness.run(async (ctx: any) => await ctx.db.get("persistentStreams", stream));

    return row.steers ?? [];
};

const propose = async (text: string, { steerId = "s1", stream = streamId, userId = WRITER } = {}): Promise<{ steerId: string }> =>
    (await as(userId).action(proposeSteer as never, { steerId, streamId: stream, text, threadId } as never)) as { steerId: string };

const ack = async (ids: string[], userId = OWNER): Promise<{ now: number; open: { id: string; seenAt: number }[] }> =>
    (await as(userId).mutation(ackHeldSteer as never, { ids, streamId, threadId } as never)) as never;

const outcomeOf = async (procedure: unknown, userId: string, args: Record<string, unknown>): Promise<string> => {
    const { outcome } = (await as(userId).mutation(procedure as never, { streamId, threadId, ...args } as never)) as { outcome: string };

    return outcome;
};

const answer = async (procedure: typeof acceptHeldSteer | typeof vetoHeldSteer, id: string, userId = OWNER): Promise<string> =>
    await outcomeOf(procedure, userId, { id });

const takeBack = async (steerId: string, userId = WRITER): Promise<string> => await outcomeOf(withdrawHeldSteer, userId, { steerId });

const live = async (
    userId: string,
): Promise<{ heldSteers?: { id: string; text: string }[]; ownSteers?: { status: string; steerId: string }[]; takesTeammates?: true }> =>
    (await as(userId).query(getActiveStreamForThread as never, { threadId } as never)) as never;

const HELD_ID = `${WRITER}:s1`;

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    feature.on = true;
    check.texts = [];
    check.verdict = "clean";
    mask.of.clear();
    ownerRequest.open = false;
    sessions.clear();
    threadId = await insert("threads", { status: "active", title: "T", userId: OWNER });
    streamId = await insertStream();

    for (const [userId, permission] of [
        [WRITER, "write"],
        [SECOND, "admin"],
        [READER, "read"],
    ] as const) {
        await insert("threadAccess", { grantedAt: 1, grantedBy: OWNER, ownerId: OWNER, permission, threadId, userId });
    }

    for (const userId of [OWNER, WRITER, SECOND, READER, STRANGER]) {
        await signIn(userId);
    }
});

afterEach(() => {
    impersonation.by = undefined;
    vi.useRealTimers();
    harness.close();
});

describe("proposeSteer", () => {
    it("holds the message for the owner to see, with the default window", async () => {
        expect(await propose("  use the   other file  ")).toStrictEqual({ steerId: "s1" });

        expect(await entries()).toStrictEqual([
            { authorId: WRITER, id: HELD_ID, sentAt: expect.any(Number), status: "held", text: "use the other file", windowMs: 8000 },
        ]);
        const [owner, writer, second, reader] = await Promise.all([live(OWNER), live(WRITER), live(SECOND), live(READER)]);

        expect(owner.heldSteers).toStrictEqual([{ authorId: WRITER, id: HELD_ID, text: "use the other file", windowMs: 8000 }]);
        expect(writer.ownSteers).toStrictEqual([{ status: "held", steerId: "s1", windowMs: 8000 }]);
        expect(writer.heldSteers).toBeUndefined();
        expect(second.ownSteers).toBeUndefined();
        expect(reader.heldSteers).toBeUndefined();
        // The sender's data export finds the message on the owner's shard by this route.
        await expect(harness.run(async (ctx: any) => await ctx.db.startClaimRoutes.findMany({ where: { accountId: WRITER } }))).resolves.toMatchObject({
            page: [{ ownerId: OWNER, userId: WRITER }],
        });
    });

    it("tells the owner in one inbox row per reply, with no text of the message", async () => {
        await propose("secret plans");
        await propose("more", { userId: SECOND });

        const rows = await harness.run(async (ctx: any) => await ctx.db.query("notifications").collect());

        expect(rows).toMatchObject([{ link: `/chat/${threadId}`, title: "T", type: "teammate_message", userId: OWNER }]);
        expect(JSON.stringify(rows)).not.toContain("secret plans");
    });

    it("offers the send only to a writer of a reply that takes it", async () => {
        const offered = async (userId: string) => {
            const { takesTeammates } = await live(userId);

            return takesTeammates;
        };

        await expect(offered(WRITER)).resolves.toBe(true);
        await expect(offered(OWNER)).resolves.toBeUndefined();
        await expect(offered(READER)).resolves.toBeUndefined();

        feature.on = false;

        await expect(offered(WRITER)).resolves.toBeUndefined();

        feature.on = true;
        // The live query answers the oldest live reply, so the open one ends first.
        await patchStream({ status: "done" });
        await useClosedStream();

        await expect(offered(WRITER)).resolves.toBeUndefined();
    });

    it("takes the window from the owner's setting", async () => {
        await insert("userSettings", { teammateSteerWindowSeconds: 0, userId: OWNER });
        await propose("hi");

        await expect(entries()).resolves.toMatchObject([{ windowMs: 0 }]);
    });

    it("stores and checks only the text masked with the sender's terms, shown to the owner as the label", async () => {
        mask.of.set(WRITER, "Falcon");
        await propose("ask about Falcon");

        await expect(entries()).resolves.toMatchObject([{ text: "ask about \u{27E6}N0000abcd\u{27E7}" }]);
        expect(check.texts).toStrictEqual([["ask about \u{27E6}N0000abcd\u{27E7}"]]);
        await expect(live(OWNER)).resolves.toMatchObject({ heldSteers: [{ text: "ask about [sensitive term]" }] });
    });

    it.each([
        ["two spaces", "Acme  Corp", "Acme  Corp"],
        ["a tab", "Acme\tCorp", "Acme\tCorp"],
        ["a joiner", "\u{645}\u{6CC}\u{200C}\u{62E}\u{648}\u{627}\u{647}\u{645}", "\u{645}\u{6CC}\u{200C}\u{62E}\u{648}\u{627}\u{647}\u{645}"],
        ["a zero-width space typed into it", "Falcon", "Fal\u{200B}con"],
    ])("masks a term holding %s", async (_case, term, typed) => {
        mask.of.set(WRITER, term);
        await propose(`ask about ${typed} today`);

        await expect(entries()).resolves.toMatchObject([{ text: "ask about \u{27E6}N0000abcd\u{27E7} today" }]);
        expect(check.texts).toStrictEqual([["ask about \u{27E6}N0000abcd\u{27E7} today"]]);
    });

    it.each([
        ["flagged", "BAD_REQUEST"],
        ["unavailable", "SERVICE_UNAVAILABLE"],
    ] as const)("holds nothing when the content check answers %s", async (verdict, code) => {
        check.verdict = verdict;

        await expect(propose("hi")).rejects.toMatchObject({ code });
        expect(await entries()).toStrictEqual([]);
    });

    it.each([
        ["too long", "x".repeat(1001), "A message into another person's reply is at most 1000 characters on 20 lines"],
        ["made of hidden characters", "\u{200B}\u{E0041}", "There is nothing to send"],
    ])("refuses text that is %s", async (_case, text, message) => {
        await expect(propose(text)).rejects.toMatchObject({ code: "BAD_REQUEST", message });
        expect(await entries()).toStrictEqual([]);
    });

    it.each([
        [
            "the feature is off",
            async () => {
                feature.on = false;
            },
            WRITER,
            "CONFLICT",
        ],
        ["the sender has no grant", async () => {}, STRANGER, "UNAUTHORIZED"],
        ["the sender may only read", async () => {}, READER, "UNAUTHORIZED"],
        ["the sender is the owner", async () => {}, OWNER, "CONFLICT"],
        ["the run did not declare itself open", useClosedStream, WRITER, "CONFLICT"],
        ["the reply is a writer's own", async () => await patchStream({ userId: SECOND }), WRITER, "CONFLICT"],
        ["the reply has ended", async () => await patchStream({ status: "done" }), WRITER, "CONFLICT"],
        ["the reply is pausing", async () => await patchStream({ pauseRequestedAt: 1 }), WRITER, "CONFLICT"],
        ["a coding agent writes the reply", async () => await patchStream({ producer: "host" }), WRITER, "CONFLICT"],
        [
            "the owner has a request open",
            async () => {
                ownerRequest.open = true;
            },
            WRITER,
            "CONFLICT",
        ],
        [
            "the chat works toward a goal",
            async () => {
                await insert("threadGoals", {
                    createdAt: 1,
                    maxRounds: 3,
                    objective: "finish",
                    round: 1,
                    status: "active",
                    threadId,
                    updatedAt: 1,
                    userId: OWNER,
                });
            },
            WRITER,
            "CONFLICT",
        ],
        [
            "an admin acts as the sender",
            async () => {
                impersonation.by = "admin";
            },
            WRITER,
            "FORBIDDEN",
        ],
        ["the sign-in is a browser extension's", async () => await signIn(WRITER, { clientGrant: "extension" }), WRITER, "FORBIDDEN"],
    ])("holds nothing and checks no text when %s", async (_case, arrange, userId, code) => {
        await arrange();

        await expect(propose("hi", { userId })).rejects.toMatchObject({ code });
        expect(await entries()).toStrictEqual([]);
        expect(check.texts).toStrictEqual([]);
    });

    it("answers a repeat without holding twice, also after the reply ended", async () => {
        await propose("hi");
        await propose("hi");

        expect(await entries()).toHaveLength(1);
        expect(check.texts).toHaveLength(1);

        await patchStream({ status: "done" });

        expect(await propose("hi")).toStrictEqual({ steerId: "s1" });
        expect(check.texts).toHaveLength(1);
    });

    it("keeps one waiting message a sender and leaves the owner's own steers their room", async () => {
        await propose("one");

        await expect(propose("two", { steerId: "s2" })).rejects.toThrow("Wait for the owner");

        await propose("three", { userId: SECOND });

        for (const id of ["a", "b", "c"]) {
            await as(OWNER).mutation(steerRun as never, { steerId: id, streamId, text: id, threadId } as never);
        }

        await expect(entries()).resolves.toMatchObject([
            { status: "held" },
            { status: "held" },
            { status: "queued" },
            { status: "queued" },
            { status: "queued" },
        ]);
    });

    it("is never taken by the run, which takes the owner's steers alone", async () => {
        const prompt = await insert("messages", {
            message: { content: "go", role: "user" },
            order: 0,
            status: "success",
            stepOrder: 0,
            threadId,
            tool: false,
            userId: OWNER,
        });
        const pending = await insert("messages", {
            message: { content: [], role: "assistant" },
            order: 0,
            parentMessageId: prompt,
            status: "pending",
            stepOrder: 1,
            threadId,
            tool: false,
            userId: OWNER,
        });

        await propose("teammate text");

        const take = async () =>
            await harness.run(async (ctx: any) => await ctx.runMutation(deliverSteers, { pendingMessageId: pending, streamId, threadId, userId: OWNER }));

        expect(await take()).toBeNull();

        await as(OWNER).mutation(steerRun as never, { steerId: "own", streamId, text: "owner text", threadId } as never);

        expect(await take()).toMatchObject({ text: "owner text" });
        await expect(entries()).resolves.toContainEqual(expect.objectContaining({ id: HELD_ID, status: "held", text: "teammate text" }));
    });

    it("leaves the owner's withdrawal of their own steer unable to touch it", async () => {
        await propose("hi");

        expect(await as(OWNER).mutation(withdrawSteer as never, { steerId: HELD_ID, streamId, threadId } as never)).toStrictEqual({ outcome: "unknown" });
        await expect(entries()).resolves.toContainEqual(expect.objectContaining({ authorId: WRITER, id: HELD_ID, status: "held" }));
    });
});

describe("the owner's calls", () => {
    beforeEach(async () => {
        await propose("hi");
    });

    it("counts the viewing from the server's clock and restarts it after a gap", async () => {
        vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] });

        await expect(ack([HELD_ID])).resolves.toMatchObject({ open: [{ id: HELD_ID, seenAt: 1_000_000, windowMs: 8000 }] });

        vi.setSystemTime(1_005_000);

        await expect(ack([HELD_ID])).resolves.toMatchObject({ open: [{ seenAt: 1_000_000 }] });

        vi.setSystemTime(1_030_000);

        await expect(ack([HELD_ID])).resolves.toMatchObject({ open: [{ seenAt: 1_030_000 }] });
    });

    it("accepts, and a veto after it still keeps the message out", async () => {
        expect(await answer(acceptHeldSteer, HELD_ID)).toBe("accepted");
        await expect(live(OWNER)).resolves.toMatchObject({ heldSteers: [{ acceptedAt: expect.any(Number), id: HELD_ID }] });
        expect(await answer(vetoHeldSteer, HELD_ID)).toBe("vetoed");
        expect(await answer(acceptHeldSteer, HELD_ID)).toBe("vetoed");
        expect(await entries()).toStrictEqual([{ authorId: WRITER, id: HELD_ID, status: "vetoed" }]);
        await expect(live(WRITER)).resolves.toMatchObject({ ownSteers: [{ status: "vetoed", steerId: "s1" }] });
        expect(await takeBack("s1")).toBe("vetoed");
    });

    it.each([WRITER, SECOND, READER, STRANGER])("do nothing for %s", async (userId) => {
        expect(await answer(acceptHeldSteer, HELD_ID, userId)).toBe("unknown");
        expect(await answer(vetoHeldSteer, HELD_ID, userId)).toBe("unknown");
        await expect(ack([HELD_ID], userId)).resolves.toMatchObject({ open: [] });
        await expect(entries()).resolves.toMatchObject([{ status: "held" }]);
        await expect(entries()).resolves.not.toStrictEqual([expect.objectContaining({ ackedAt: expect.any(Number) })]);
    });

    it.each([
        ["the chat's owner on a teammate's own reply", OWNER],
        ["a teammate on their own reply in the owner's chat", SECOND],
    ])("do nothing for %s", async (_case, userId) => {
        await patchStream({ userId: SECOND });

        expect(await answer(vetoHeldSteer, HELD_ID, userId)).toBe("unknown");
        await expect(ack([HELD_ID], userId)).resolves.toMatchObject({ open: [] });
        await expect(entries()).resolves.toMatchObject([{ status: "held" }]);
    });

    it("let an admin acting as the owner veto, but not see or accept for them", async () => {
        impersonation.by = "admin";

        await expect(ack([HELD_ID])).rejects.toThrow("Only the owner");
        await expect(answer(acceptHeldSteer, HELD_ID)).rejects.toThrow("Only the owner");
        expect(await answer(vetoHeldSteer, HELD_ID)).toBe("vetoed");
    });

    it("find a held message lapsed once the feature is turned off", async () => {
        feature.on = false;

        await expect(ack([HELD_ID])).resolves.toMatchObject({ open: [] });
        expect(await entries()).toStrictEqual([{ authorId: WRITER, id: HELD_ID, status: "lapsed" }]);
        expect(await answer(acceptHeldSteer, HELD_ID)).toBe("lapsed");
    });
});

describe("withdrawHeldSteer", () => {
    it("takes back the sender's own message only", async () => {
        await propose("hi");

        expect(await takeBack("s1", SECOND)).toBe("unknown");
        await expect(entries()).resolves.toContainEqual(expect.objectContaining({ id: HELD_ID, status: "held" }));
        expect(await takeBack("s1")).toBe("withdrawn");
        await expect(entries()).resolves.toContainEqual({ authorId: WRITER, id: HELD_ID, status: "withdrawn" });
    });

    it("closes an id before the reply holds it, so a proposal still on its way holds nothing", async () => {
        expect(await takeBack("s1")).toBe("unknown");
        expect(await propose("hi")).toStrictEqual({ steerId: "s1" });
        expect(await entries()).toStrictEqual([{ authorId: WRITER, id: HELD_ID, status: "withdrawn" }]);
        expect(check.texts).toStrictEqual([]);
    });

    it("writes nothing to a reply that takes no teammate", async () => {
        await useClosedStream();

        expect(await takeBack("s1")).toBe("unknown");
        expect(await entries()).toStrictEqual([]);
    });
});

describe("a held message lapses with its text", () => {
    beforeEach(async () => {
        await propose("hi");
    });

    const lapsed = [{ authorId: WRITER, id: HELD_ID, status: "lapsed" }];

    it("when the run ends", async () => {
        await harness.run(async (ctx: any) => await ctx.runMutation(setStreamStatus, { status: "done", streamId }));

        expect(await entries()).toStrictEqual(lapsed);
    });

    it("when the owner stops the reply", async () => {
        await harness.run(async (ctx: any) => await ctx.runMutation(stopActiveForThread, { threadId }));

        expect(await entries()).toStrictEqual(lapsed);
    });

    it("when the reply is paused", async () => {
        const prompt = await insert("messages", {
            message: { content: "go", role: "user" },
            order: 0,
            status: "success",
            stepOrder: 0,
            threadId,
            tool: false,
            userId: OWNER,
        });

        await patchStream({ pauseRequestedAt: 1 });

        const held = await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(holdRunForPerson, {
                    from: prompt,
                    replyRowIds: [],
                    run: { messageId: prompt, streamId, streamingConfig: { contentType: "text", model: "m" }, threadId, userId: OWNER },
                    stepsUsed: 0,
                    streamId,
                }),
        );

        expect(held).toBe(true);
        expect(await entries()).toStrictEqual(lapsed);
    });

    it("and is dropped with the deleted chat's waiting text", async () => {
        await harness.run(async (ctx: any) => await dropQueuedSteersForThread(ctx, threadId));

        expect(await entries()).toStrictEqual([]);
    });
});

/** The take of a run that latches, holding the stream under its first epoch. */
const LATCHING = { runEpoch: 0 };

describe("the run's take", () => {
    let pending: string;

    const take = async (teammate: null | { runEpoch: number } = LATCHING) =>
        await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(deliverSteers, { pendingMessageId: pending, streamId, ...(teammate && { teammate }), threadId, userId: OWNER }),
        );

    const held = (fields: Record<string, unknown> = {}) => {
        return { authorId: WRITER, id: HELD_ID, sentAt: 1, status: "held", text: "add this", windowMs: 8000, ...fields };
    };

    const hold = async (fields: Record<string, unknown> = {}): Promise<void> => await patchStream({ steers: [held(fields)] });

    const messagesBy = async (userId: string): Promise<{ maskOwner?: string; message: { content: unknown } }[]> => {
        const rows = await harness.run(async (ctx: any) => await ctx.db.query("messages").collect());

        return rows.filter((row: { userId?: string }) => row.userId === userId);
    };

    beforeEach(async () => {
        const prompt = await insert("messages", {
            message: { content: "go", role: "user" },
            order: 0,
            status: "success",
            stepOrder: 0,
            threadId,
            tool: false,
            userId: OWNER,
        });

        pending = await insert("messages", {
            message: { content: [], role: "assistant" },
            order: 0,
            parentMessageId: prompt,
            status: "pending",
            stepOrder: 1,
            threadId,
            tool: false,
            userId: OWNER,
        });
    });

    it("saves an accepted message as the sender's own guest row and latches the stream", async () => {
        await hold({ acceptedAt: 2, text: "ask about \u{27E6}N0000abcd\u{27E7}" });

        await expect(take()).resolves.toMatchObject({ teammate: true, text: "ask about [sensitive term]" });
        await expect(messagesBy(WRITER)).resolves.toMatchObject([
            {
                maskOwner: WRITER,
                message: { content: [{ providerOptions: { neore: { guestText: "teammate-steer" } }, text: "ask about \u{27E6}N0000abcd\u{27E7}" }] },
            },
        ]);
        await expect(entries()).resolves.toMatchObject([{ authorId: WRITER, status: "delivered" }]);
        await expect(harness.run(async (ctx: any) => await ctx.db.get("persistentStreams", streamId))).resolves.toMatchObject({ teammateLatched: true });
    });

    it.each([
        ["nothing was confirmed", {}, false],
        ["one confirmation came before the window ended", { ackedAt: -20_000, seenAt: -20_000 }, false],
        ["the confirmation after the window is old", { ackedAt: -13_000, seenAt: -60_000 }, false],
        ["the owner confirmed after the window ended", { ackedAt: -1000, seenAt: -20_000 }, true],
        ["the window is zero", { ackedAt: -1000, seenAt: -20_000, windowMs: 0 }, false],
    ])("takes a timed message only when due: %s", async (_case, times, due) => {
        const now = Date.now();

        await hold(Object.fromEntries(Object.entries(times).map(([key, value]) => [key, key === "windowMs" ? value : now + (value as number)])));

        await expect(take()).resolves[due ? "toBeTruthy" : "toBeNull"]();
    });

    it.each([
        ["the run does not say it latches", null, async () => {}],
        ["the run holds an older epoch", { runEpoch: 0 }, async () => await patchStream({ runEpoch: 1 })],
        ["the stream was not declared open", { runEpoch: 0 }, useClosedStream],
        ["the reply is pausing", { runEpoch: 0 }, async () => await patchStream({ pauseRequestedAt: 1 })],
        [
            "the chat works toward a goal",
            { runEpoch: 0 },
            async () => {
                await insert("threadGoals", { createdAt: 1, maxRounds: 3, objective: "x", round: 1, status: "active", threadId, updatedAt: 1, userId: OWNER });
            },
        ],
    ])("leaves it held when %s", async (_case, teammate, arrange) => {
        await arrange();
        await hold({ acceptedAt: 2 });

        await expect(take(teammate)).resolves.toBeNull();
        await expect(entries()).resolves.toMatchObject([{ status: "held" }]);
        await expect(messagesBy(WRITER)).resolves.toStrictEqual([]);
    });

    it("lapses it when the sender's grant is gone", async () => {
        await hold({ acceptedAt: 2 });
        await harness.run(async (ctx: any) => {
            const grants = await ctx.db.threadAccess.findMany({}).then((found: { page: any[] }) => found.page);

            await ctx.db.delete("threadAccess", grants.find((grant: { userId: string }) => grant.userId === WRITER)._id);
        });

        await expect(take()).resolves.toBeNull();
        await expect(entries()).resolves.toStrictEqual([{ authorId: WRITER, id: HELD_ID, status: "lapsed" }]);
    });

    it("lapses it when the feature was turned off", async () => {
        await hold({ acceptedAt: 2 });
        feature.on = false;

        await expect(take()).resolves.toBeNull();
        await expect(entries()).resolves.toStrictEqual([{ authorId: WRITER, id: HELD_ID, status: "lapsed" }]);
    });

    it("takes the owner's steers first, and marks the ones steered in after a teammate's", async () => {
        await hold({ acceptedAt: 2 });
        await as(OWNER).mutation(steerRun as never, { steerId: "own", streamId, text: "mine first", threadId } as never);

        await expect(take()).resolves.toMatchObject({ text: "mine first" });
        await expect(entries()).resolves.toContainEqual(expect.objectContaining({ id: HELD_ID, status: "held" }));

        await patchStream({ teammateLatched: true });
        pending = await insert("messages", {
            message: { content: [], role: "assistant" },
            order: 9,
            parentMessageId: pending,
            status: "pending",
            stepOrder: 0,
            threadId,
            tool: false,
            userId: OWNER,
        });
        await as(OWNER).mutation(steerRun as never, { steerId: "later", streamId, text: "mine after", threadId } as never);

        await expect(take()).resolves.toMatchObject({ teammate: true, text: "mine after" });
        await expect(messagesBy(OWNER)).resolves.toContainEqual(
            expect.objectContaining({
                message: { content: [{ providerOptions: { neore: { guestText: "teammate-steer" } }, text: "mine after", type: "text" }], role: "user" },
            }),
        );
    });

    it("marks an owner steer for a latched run whose stream row does not say so, and records it there", async () => {
        await as(OWNER).mutation(steerRun as never, { steerId: "own", streamId, text: "mine", threadId } as never);

        await expect(
            harness.run(
                async (ctx: any) => await ctx.runMutation(deliverSteers, { latched: true, pendingMessageId: pending, streamId, threadId, userId: OWNER }),
            ),
        ).resolves.toMatchObject({ teammate: true });
        await expect(harness.run(async (ctx: any) => await ctx.db.get("persistentStreams", streamId))).resolves.toMatchObject({ teammateLatched: true });
    });

    it("records the latch with a pause's requests, whatever the run knew", async () => {
        await patchStream({ teammateLatched: true });
        await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(recordPendingToolApprovals, {
                    approvalIds: ["approval-1"],
                    config: {
                        autoMediaEnrichment: false,
                        mcpServerNames: [],
                        model: "m",
                        researchDepth: "balanced",
                        searchMode: "chat",
                        shouldAutoContinue: false,
                        toolNames: [],
                    },
                    streamId,
                    threadId,
                    userId: OWNER,
                }),
        );

        const [request] = await harness.run(async (ctx: any) => await ctx.db.query("toolApprovalRuns").collect());

        expect(request.config.teammateSteered).toBe(true);
    });
});

describe("what a run declares on its stream", () => {
    const declare = async (fields: Record<string, unknown>): Promise<void> => {
        await harness.run(async (ctx: any) => await ctx.runMutation(declareTeammateState, { latched: false, open: true, runEpoch: 0, streamId, ...fields }));
    };

    const stream = async () => await harness.run(async (ctx: any) => await ctx.db.get("persistentStreams", streamId));

    it.each([
        [
            "the feature is off",
            async () => {
                await useClosedStream();
                feature.on = false;
            },
        ],
        [
            "the reply runs as another person",
            async () => {
                streamId = await insertStream({ open: false, userId: SECOND });
            },
        ],
        [
            "a coding agent writes it",
            async () => {
                streamId = await insertStream({ open: false, producer: "host" });
            },
        ],
        [
            "a newer run holds it",
            async () => {
                streamId = await insertStream({ open: false, runEpoch: 1 });
            },
        ],
    ])("is not open when %s", async (_case, arrange) => {
        await arrange();
        await declare({});

        await expect(stream()).resolves.not.toHaveProperty("openToTeammates");
    });

    it("is open for the owner's own run, and latched when it says so even with the feature off", async () => {
        await useClosedStream();
        await declare({});

        await expect(stream()).resolves.toMatchObject({ openToTeammates: true });

        feature.on = false;
        await declare({ latched: true });

        await expect(stream()).resolves.toMatchObject({ teammateLatched: true });
    });
});

describe("the sender's account erasure", () => {
    it("takes their waiting entries off the owner's replies and leaves delivered ones and others' alone", async () => {
        await propose("mine");
        await propose("theirs", { userId: SECOND });
        await patchStream({ steers: [...(await entries()), { authorId: WRITER, id: `${WRITER}:sent`, messageId: "row", status: "delivered" }] });

        await harness.run(async (ctx: any) => await ctx.runMutation(eraseStartClaimsOfUser, { userId: WRITER }));

        await expect(entries()).resolves.toMatchObject([{ authorId: SECOND }, { authorId: WRITER, status: "delivered" }]);
        await expect(
            harness.run(async (ctx: any) => await ctx.db.startClaimRoutes.findMany({}).then((found: { page: any[] }) => found.page)),
        ).resolves.toContainEqual(expect.objectContaining({ ownerId: OWNER, userId: WRITER }));
    });

    it("reaches a waiting entry past the first page of the shard's live replies", async () => {
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < 200; index += 1) {
                await ctx.db.insert("persistentStreams", {
                    expiresAt: Date.now() + 60_000,
                    messageId: `other-${String(index)}`,
                    status: "streaming",
                    streamingConfig: { contentType: "text", model: "test-model" },
                    threadId,
                    userId: OWNER,
                });
            }
        });
        streamId = await insertStream();
        await propose("mine");

        await harness.run(async (ctx: any) => await ctx.runMutation(eraseStartClaimsOfUser, { userId: WRITER }));

        await expect(entries()).resolves.toStrictEqual([]);
    });
});
