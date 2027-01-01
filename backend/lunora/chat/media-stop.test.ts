/* eslint-disable unicorn/no-await-expression-member -- the assertions read one field of an awaited result */
/**
 * `stopMediaGeneration`: a person stops the media runs they started in a chat. It needs write access to the chat (a denied caller gets
 * not found), ends only the caller's own pending placeholders as a finished "Stopped" reply (no failure, so no failure toast), and records
 * the stop where a queued job reads it. A collaborator's stop never reaches a run the owner started.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { MEDIA_STOP_SCOPE, mediaStopKey, stoppedMediaSince } from "./media-stop";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId ? { activeOrganization: null, email: `${userId}@example.com`, id: userId, isAdmin: false, name: userId, userId } : null;
        },
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
        getSessionUserWithAnonymous: sessionFrom,
    };
});
vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});
vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

beforeAll(async () => {
    registerModule(registry, "chat_media_stop", await import("./media-stop"));
}, 60_000);

const OWNER = "media-owner";
const COLLABORATOR = "media-collaborator";
const STRANGER = "media-stranger";

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

const run = async <T>(body: (context: any) => Promise<T>): Promise<T> => await harness.run(body);
const stopAs = async (userId: string, inThread = threadId) =>
    await harness.withIdentity({ userId } as never).mutation((await import("./media-stop")).stopMediaGeneration as never, { threadId: inThread } as never);

const pendingRow = async (runBy: string | undefined, marker = "__IMAGE_GENERATING__"): Promise<string> =>
    await run(
        async (context) =>
            await context.db.insert("messages", {
                message: { content: [{ text: marker, type: "text" }], role: "assistant" },
                order: 1,
                providerMetadata: { neoreJob: { jobId: "j" }, ...(runBy !== undefined && { neoreMedia: { numImages: 2, runBy } }) },
                status: "pending",
                stepOrder: 1,
                text: marker,
                threadId,
                tool: false,
                userId: runBy,
            }),
    );

const rowOf = async (id: string): Promise<any> => await run(async (context) => await context.db.get("messages", id as never));

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    threadId = await run(async (context) => await context.db.insert("threads", { model: "m", status: "active", title: "t", userId: OWNER }));
    await run(
        async (context) => await context.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "write", threadId, userId: COLLABORATOR }),
    );
});

afterEach(() => {
    harness.close();
});

describe("stopMediaGeneration", () => {
    it("ends the caller's pending media rows as a finished Stopped reply, with no error, and keeps the run's own stamp", async () => {
        const image = await pendingRow(OWNER);
        const video = await pendingRow(OWNER, "__VIDEO_GENERATING__");

        await expect(stopAs(OWNER)).resolves.toStrictEqual({ stopped: 2 });

        for (const id of [image, video]) {
            const row = await rowOf(id);

            expect(row.status).toBe("success");
            expect(row.error).toBeUndefined();
            expect(row.text).toBe("Stopped");
            expect(row.providerMetadata).toMatchObject({ neoreJob: { jobId: "j" }, neoreMedia: { numImages: 2, stopped: true } });
            expect(row.providerMetadata.neoreMedia).not.toHaveProperty("runBy");
        }
    });

    it("leaves another person's run, a run with no mark and a text row alone", async () => {
        const others = await pendingRow(COLLABORATOR);
        const unmarked = await pendingRow(undefined);
        const text = await pendingRow(OWNER, "thinking");

        await expect(stopAs(OWNER)).resolves.toStrictEqual({ stopped: 0 });

        for (const id of [others, unmarked, text]) {
            expect((await rowOf(id)).status).toBe("pending");
        }
    });

    it("lets a collaborator stop their own run, and never the owner's", async () => {
        const owners = await pendingRow(OWNER);
        const theirs = await pendingRow(COLLABORATOR);

        await expect(stopAs(COLLABORATOR)).resolves.toStrictEqual({ stopped: 1 });

        expect((await rowOf(owners)).status).toBe("pending");
        expect((await rowOf(theirs)).status).toBe("success");
        await expect(run(async (context) => await context.runQuery(stoppedMediaSince as never, { since: 0, threadId, userId: OWNER }))).resolves.toBe(false);
        await expect(run(async (context) => await context.runQuery(stoppedMediaSince as never, { since: 0, threadId, userId: COLLABORATOR }))).resolves.toBe(
            true,
        );
    });

    it("refuses a caller who cannot write to the chat as a chat that is not there, and changes nothing", async () => {
        const row = await pendingRow(STRANGER);

        await expect(stopAs(STRANGER)).rejects.toMatchObject({ code: "NOT_FOUND" });

        expect((await rowOf(row)).status).toBe("pending");
        expect(await run(async (context) => (await context.db.idempotencyClaims.findMany({ where: { scope: MEDIA_STOP_SCOPE } })).page.length)).toBe(0);
    });

    it("refuses a collaborator who has only read access", async () => {
        await run(async (context) => {
            const grant = await context.db.threadAccess.findFirst({ where: { threadId, userId: COLLABORATOR } });

            await context.db.patch("threadAccess", grant._id, { permission: "read" });
        });

        await expect(stopAs(COLLABORATOR)).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("stamps the stop with its own time, which a later stop replaces, and a job reads against its request time", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(1_000_000);

        try {
            await stopAs(OWNER);

            const first = await run(
                async (context) =>
                    (await context.db.idempotencyClaims.findFirst({ where: { key: mediaStopKey(threadId, OWNER), scope: MEDIA_STOP_SCOPE } })).claimedAt,
            );

            expect(first).toBe(1_000_000);
            await expect(run(async (context) => await context.runQuery(stoppedMediaSince as never, { since: first, threadId, userId: OWNER }))).resolves.toBe(
                true,
            );
            await expect(
                run(async (context) => await context.runQuery(stoppedMediaSince as never, { since: first + 1, threadId, userId: OWNER })),
            ).resolves.toBe(false);

            vi.setSystemTime(1_005_000);
            await stopAs(OWNER);

            await expect(
                run(async (context) => await context.runQuery(stoppedMediaSince as never, { since: first + 1, threadId, userId: OWNER })),
            ).resolves.toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it("leaves a pending row whose run names no author (a tool's or a workflow's, which never asks whether it was stopped)", async () => {
        const unstoppable = await pendingRow(undefined);

        await expect(stopAs(OWNER)).resolves.toStrictEqual({ stopped: 0 });

        expect((await rowOf(unstoppable)).status).toBe("pending");
        expect((await rowOf(unstoppable)).text).toBe("__IMAGE_GENERATING__");
    });

    it("never ends a music row, whose job does not ask whether it was stopped", async () => {
        const music = await pendingRow(OWNER, "__MUSIC_GENERATING__");

        await expect(stopAs(OWNER)).resolves.toStrictEqual({ stopped: 0 });

        expect((await rowOf(music)).status).toBe("pending");
    });
});
