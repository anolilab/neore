/**
 * A guide written by a coding agent on the user's computer, against the in-memory harness: the transaction that
 * reserves the guide, starts the session and sends the prompt either happens whole or not at all, and the way the
 * turn ends decides what the guide becomes.
 */
import { MIN_WORKTREE_PROTOCOL } from "../devices/lib/constants";
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { jobsQueueMessages } from "../../test/stubs/cloudflare-workers";
import { signedIn } from "../../test/signed-in";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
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

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const { default: schema } = await import("../schema");
const devices = await import("../devices/functions");
const { signDevicePayload } = await import("../devices/lib/signing");
const remote = await import("../acp/remote");
const { finishHostTurn } = await import("../acp/lib/finish");
const { beginHostGuide, readHostGuideAnswer } = await import("./guide-host");

type Row = Record<string, any>;

const REPOSITORY = "octo/hello";
const OFFER = { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "hello" };
const HEAD = "a".repeat(40);

let harness: ReturnType<typeof lunoraTest>;
let ownerId: string;

const as = (userId: string) => harness.withIdentity({ userId } as never);

const run = async <T>(read: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(read)) as T;

const rows = async (table: string, where: Row = {}): Promise<Row[]> =>
    await run(async (ctx) => {
        const { page } = await ctx.db[table].findMany({ where });

        return page as Row[];
    });

const pairedDevice = async (userId: string, offers: unknown[] = [OFFER]): Promise<string> => {
    const { deviceId, secret } = (await signedIn(harness, userId).mutation(
        devices.registerDevice as never,
        { name: "Laptop", platform: "linux" } as never,
    )) as {
        deviceId: string;
        secret: string;
    };
    const payload = JSON.stringify({ acpOffers: offers, deviceId, issuedAt: Date.now() + 1, kind: "manifest", tools: [], v: 1 });

    await as(userId).mutation(
        devices.updateDeviceManifest as never,
        { deviceId, payload, signature: await signDevicePayload(secret, "manifest", payload) } as never,
    );

    return deviceId;
};

const begin = async (deviceId: string, over: Record<string, unknown> = {}): Promise<any> =>
    await run(
        async (ctx) =>
            await ctx.runMutation(beginHostGuide, {
                agentKey: "claude",
                deviceId,
                folderId: "f1",
                headSha: HEAD,
                instructions: "Look at the error handling",
                number: 7,
                plan: "free",
                repository: REPOSITORY,
                text: "Write the guide.",
                userId: ownerId,
                ...over,
            }),
    );

const nothingLeftBehind = async (): Promise<void> => {
    for (const table of ["pullRequestGuides", "threads", "acpSessions", "deviceCalls", "persistentStreams"]) {
        expect(await rows(table), table).toEqual([]);
    }
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    jobsQueueMessages.length = 0;
    ownerId = (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("user", { createdAt: 0, email: `u${String(Math.random())}@example.com`, emailVerified: true, name: "U", updatedAt: 0 }),
    )) as string;
});

afterEach(() => {
    vi.useRealTimers();
    harness.close();
});

describe("beginHostGuide", () => {
    it("reserves the guide, starts the session and sends the prompt in one go", async () => {
        const deviceId = await pairedDevice(ownerId);
        const started = await begin(deviceId);

        expect(started).toMatchObject({ status: "started" });

        const [guide] = await rows("pullRequestGuides");
        const [session] = await rows("acpSessions");

        expect(guide).toMatchObject({ headSha: HEAD, number: 7, repository: REPOSITORY, source: "host", status: "generating", threadId: started.threadId });
        expect(session).toMatchObject({ deviceId, threadId: started.threadId });
        const calls = await rows("deviceCalls");

        expect(calls.map((call) => call.toolName).toSorted((a, b) => a.localeCompare(b))).toEqual(["acp_send", "acp_start"]);
        expect(await rows("persistentStreams")).toHaveLength(1);
        // The app built the prompt: the row it is saved as has no typed words for a prompt search to list.
        const [prompt] = await rows("messages");

        expect(prompt).toMatchObject({ message: { role: "user" } });
        expect(prompt?.typedText).toBeUndefined();
    });

    it("signs the prompt's send as tainted, because it carries a pull request's own text", async () => {
        const deviceId = await pairedDevice(ownerId);

        await begin(deviceId);

        const calls = await rows("deviceCalls");
        const send = calls.find((call) => call.toolName === "acp_send");

        expect(send?.taintedBy).not.toEqual([]);
        expect(JSON.parse(send?.envelope as string)).toMatchObject({ taintedBy: send?.taintedBy, tool: "acp_send" });
    });

    it("carries the person's account guidance to a computer whose owner shares it, and none for an admin acting as them", async () => {
        const deviceIds = [await pairedDevice(ownerId), await pairedDevice(ownerId)] as const;
        const contextOf = async (deviceId: string): Promise<string | undefined> => {
            const calls = await rows("deviceCalls");

            return JSON.parse(calls.find((call) => call.toolName === "acp_send" && call.deviceId === deviceId)?.envelope as string).input.context;
        };

        await run(async (ctx) => {
            for (const deviceId of deviceIds) {
                await ctx.db.patch("devices", deviceId, { contextPush: true, hostProtocol: 4 });
            }

            const skillId = await ctx.db.insert("skills", {
                category: "general",
                description: "How to review",
                instructions: "Read the tests first.",
                name: "Review",
                slug: "review",
                source: { type: "editor" },
                tags: [],
                userId: ownerId,
                visibility: "private",
            });

            await ctx.db.insert("userSkills", { addedAt: 0, autoRun: false, enabled: true, skillId, userId: ownerId });
        });

        await begin(deviceIds[0], { impersonated: true, number: 6 });
        await expect(contextOf(deviceIds[0])).resolves.toBeUndefined();
        await begin(deviceIds[1]);
        await expect(contextOf(deviceIds[1])).resolves.toContain("Read the tests first.");
    });

    it("strips hidden characters from the guide's prompt before it reaches the computer", async () => {
        const deviceId = await pairedDevice(ownerId);

        await begin(deviceId, { text: "Write the guide.\u{E0041}\u{202E}" });

        const calls = await rows("deviceCalls");
        const send = calls.find((call) => call.toolName === "acp_send");

        expect(JSON.parse(send?.envelope as string)).toMatchObject({ input: { text: "Write the guide." }, tool: "acp_send" });
    });

    it("refuses a folder that is not offered for that agent, or not this repository, and writes nothing", async () => {
        const deviceId = await pairedDevice(ownerId);

        await expect(begin(deviceId, { folderId: "other" })).resolves.toEqual({ status: "folder_mismatch" });
        await expect(begin(deviceId, { repository: "octo/another" })).resolves.toEqual({ status: "folder_mismatch" });
        await nothingLeftBehind();
    });

    it("does not use another user's computer", async () => {
        const stranger = await run(
            async (ctx) => await ctx.db.insert("user", { createdAt: 0, email: "s@example.com", emailVerified: true, name: "S", updatedAt: 0 }),
        );
        const deviceId = await pairedDevice(stranger as string);

        await expect(begin(deviceId)).resolves.toEqual({ status: "folder_mismatch" });
        await nothingLeftBehind();
    });

    it("rolls the whole start back when the computer cannot take the prompt", async () => {
        const deviceId = await pairedDevice(ownerId);

        await expect(begin(deviceId, { text: "x".repeat(40_000) })).rejects.toThrow("guide_host:too_large");
        await nothingLeftBehind();
    });

    it("reports a computer too old for this backend as outdated, not busy, and writes nothing", async () => {
        const deviceId = await pairedDevice(ownerId);

        await run(async (ctx) => {
            await ctx.db.patch("devices", deviceId, { hostProtocol: 0 });
        });

        await expect(begin(deviceId)).rejects.toThrow("guide_host:outdated");
        await nothingLeftBehind();
    });

    it("is refused, writing nothing, when the caller's organization holds agents below auto; one that allows them gets the guide's chat", async () => {
        const deviceId = await pairedDevice(ownerId);

        await run(async (ctx) => {
            await ctx.db.insert("member", { createdAt: 0, organizationId: "org-a", role: "member", userId: ownerId });
            await ctx.db.insert("organizationPolicies", {
                document: JSON.stringify({ permissionCap: "ask", schemaVersion: 1 }),
                organizationId: "org-a",
                revision: 1,
                schemaVersion: 1,
                updatedAt: Date.now(),
            });
        });

        await expect(begin(deviceId, { organizationId: "org-a" })).resolves.toEqual({ status: "not_allowed" });
        await nothingLeftBehind();

        await run(async (ctx) => await ctx.db.insert("member", { createdAt: 0, organizationId: "org-b", role: "member", userId: ownerId }));

        const started = await begin(deviceId, { organizationId: "org-b" });
        const [thread] = await rows("threads");

        expect(started).toMatchObject({ status: "started" });
        expect(thread).toMatchObject({ _id: started.threadId, organizationId: "org-b" });
    });

    describe("on a computer limited to some projects", () => {
        const insertProject = async (title: string, userId = ownerId): Promise<string> =>
            (await run(async (ctx) => await ctx.db.insert("projects", { createdAt: 0, title, userId }))) as string;
        const addRepo = async (projectId: string, userId = ownerId, url = "https://github.com/octo/hello.git"): Promise<void> => {
            await run(async (ctx) => await ctx.db.insert("projectRepositories", { createdAt: 0, projectId, url, userId }));
        };
        const limitTo = async (deviceId: string, projectIds: string[]): Promise<void> => {
            await run(async (ctx) => await ctx.db.patch("devices", deviceId, { projectIds }));
        };

        it("files the guide under the computer's project that lists this repository", async () => {
            const deviceId = await pairedDevice(ownerId);
            const elsewhere = await insertProject("Elsewhere");
            const projectId = await insertProject("Hello");

            // A project that lists the repository but is out of the computer's scope is passed over.
            await addRepo(elsewhere);
            await addRepo(projectId);
            await limitTo(deviceId, [projectId]);

            const started = await begin(deviceId);
            const [thread] = await rows("threads");

            expect(started).toMatchObject({ status: "started" });
            expect(thread).toMatchObject({ _id: started.threadId, projectId });
        });

        it.each([
            ["gitlab.com/octo/hello", "https://gitlab.com/octo/hello"],
            ["gitlab.com/octo/hello", "https://gitlab.com/octo/hello.git"],
            ["dev.azure.com/octo/shop/hello", "https://dev.azure.com/octo/shop/_git/hello"],
        ])("finds the project that lists %s as %s", async (repo, url) => {
            const deviceId = await pairedDevice(ownerId);
            const projectId = await insertProject("Hello");

            await addRepo(projectId, ownerId, url);
            await limitTo(deviceId, [projectId]);

            await expect(begin(deviceId, { repository: repo })).resolves.toMatchObject({ status: "started" });
        });

        it("never starts in a worktree, even when the project's option is on: the guide works on the pull request's own branch", async () => {
            const deviceId = await pairedDevice(ownerId);
            const projectId = await insertProject("Hello");

            await addRepo(projectId);
            await limitTo(deviceId, [projectId]);
            await run(async (ctx) => await ctx.db.patch("projects", projectId, { hostWorktrees: true }));
            // A computer that can make a worktree: were the guide to ask for one, it would get one.
            await run(async (ctx) => await ctx.db.patch("devices", deviceId, { hostProtocol: MIN_WORKTREE_PROTOCOL }));
            await begin(deviceId);

            const [session] = await rows("acpSessions");

            const [thread] = await rows("threads");

            // Filed under the project whose option is on, so the option was there to be read.
            expect(thread).toMatchObject({ projectId });
            expect(session).toBeDefined();
            expect(session?.worktreeId).toBeUndefined();
        });

        it("finds the computer's project however many of the person's other projects list the repository first", async () => {
            const deviceId = await pairedDevice(ownerId);

            // More than one lookup page of older projects listing the same repository, none of them in scope.
            for (let index = 0; index < 25; index += 1) {
                await addRepo(await insertProject(`Older ${String(index)}`));
            }

            const projectId = await insertProject("Hello");

            await addRepo(projectId);
            await limitTo(deviceId, [projectId]);

            const started = await begin(deviceId);
            const [thread] = await rows("threads");

            expect(started).toMatchObject({ status: "started" });
            expect(thread).toMatchObject({ _id: started.threadId, projectId });
        });

        it("files the guide under the oldest such project, even when it listed the repository after a newer one", async () => {
            const deviceId = await pairedDevice(ownerId);
            // A pinned clock: two inserts in one millisecond would share a creation time, and then neither is the older one.
            const olderAt = Date.now();

            vi.useFakeTimers({ toFake: ["Date"] });
            vi.setSystemTime(olderAt);

            const older = await insertProject("Older");

            vi.setSystemTime(olderAt + 1000);

            const newer = await insertProject("Newer");

            await addRepo(newer);
            await addRepo(older);
            await limitTo(deviceId, [newer, older]);

            const started = await begin(deviceId);
            const [thread] = await rows("threads");

            expect(started).toMatchObject({ status: "started" });
            expect(thread).toMatchObject({ _id: started.threadId, projectId: older });
        });

        it("is out of scope, not busy, and writes nothing, when none of the computer's projects lists this repository", async () => {
            const deviceId = await pairedDevice(ownerId);
            const projectId = await insertProject("Hello");
            const other = await insertProject("Other");

            await addRepo(other);
            await limitTo(deviceId, [projectId]);

            await expect(begin(deviceId)).resolves.toEqual({ reason: "out_of_scope", status: "unavailable" });
            await nothingLeftBehind();
        });

        it("never files under another person's project, even one the computer's scope names", async () => {
            const stranger = (await run(
                async (ctx) => await ctx.db.insert("user", { createdAt: 0, email: "o@example.com", emailVerified: true, name: "O", updatedAt: 0 }),
            )) as string;
            const deviceId = await pairedDevice(ownerId);
            const theirs = await insertProject("Theirs", stranger);

            await addRepo(theirs, stranger);
            await limitTo(deviceId, [theirs]);

            await expect(begin(deviceId)).resolves.toEqual({ reason: "out_of_scope", status: "unavailable" });
            await nothingLeftBehind();
        });

        it("files the guide under no project on a computer offered in any chat, as before", async () => {
            const deviceId = await pairedDevice(ownerId);

            await addRepo(await insertProject("Hello"));

            const started = await begin(deviceId);
            const [thread] = await rows("threads");

            expect(started).toMatchObject({ status: "started" });
            expect(thread?.projectId).toBeUndefined();
        });
    });

    it("runs one guide at a time for a pull request", async () => {
        const deviceId = await pairedDevice(ownerId);

        await begin(deviceId);

        await expect(begin(deviceId)).resolves.toEqual({ status: "running" });
        expect(await rows("pullRequestGuides")).toHaveLength(1);
    });
});

describe("the end of a host guide's turn", () => {
    const startedGuide = async (): Promise<{ guide: Row; stream: Row }> => {
        await begin(await pairedDevice(ownerId));

        const [guide] = await rows("pullRequestGuides");
        const [stream] = await rows("persistentStreams");

        return { guide: guide as Row, stream: stream as Row };
    };

    const endTurn = async (stream: Row, reason: "failed" | "finished" | "interrupted" | "revoked" | "stopped" | "timeout"): Promise<void> => {
        await run(async (ctx) => {
            await finishHostTurn(ctx, stream as never, { reason }, Date.now());
        });
    };

    const statusOf = async (): Promise<Row> => {
        const [guide] = await rows("pullRequestGuides");

        return guide as Row;
    };

    it("queues the finalizer for a turn that finished, and leaves the guide generating until it has run", async () => {
        const { guide, stream } = await startedGuide();

        await endTurn(stream, "finished");

        expect(await statusOf()).toMatchObject({ status: "generating" });
        // Nothing is sent to the queue from the transaction that ends the turn: the scheduled step queues it after the commit.
        expect(jobsQueueMessages).toEqual([]);

        const { queueHostGuideFinalize } = await import("./guide-host");

        await harness.action(async (ctx: any) => await ctx.runAction(queueHostGuideFinalize, { guideId: guide._id, streamId: stream._id, userId: ownerId }));

        expect(jobsQueueMessages.map((message) => message.body.functionPath)).toEqual([expect.stringContaining("finalizeHostGuide")]);
        expect(jobsQueueMessages[0]?.body.args).toEqual({ guideId: guide._id, streamId: stream._id, userId: ownerId });
    });

    it.each(["failed", "interrupted", "revoked", "timeout"] as const)("fails the guide when the turn ended as %s", async (reason) => {
        const { stream } = await startedGuide();

        await endTurn(stream, reason);

        expect(await statusOf()).toMatchObject({ failure: "host_error", status: "failed" });
        expect(jobsQueueMessages).toEqual([]);
    });

    it("fails the guide with no answer when the user stopped the turn", async () => {
        const { stream } = await startedGuide();

        await endTurn(stream, "stopped");

        expect(await statusOf()).toMatchObject({ failure: "no_answer", status: "failed" });
    });

    it("leaves an ordinary host turn alone", async () => {
        const deviceId = await pairedDevice(ownerId);
        const { threadId } = (await as(ownerId).mutation(
            remote.startHostSession as never,
            { agentKey: "claude", clientId: "c-1", deviceId, folderId: "f1" } as never,
        )) as {
            threadId: string;
        };

        await as(ownerId).mutation(remote.cancelHostTurn as never, { threadId } as never);

        expect(jobsQueueMessages).toEqual([]);
        expect(await rows("pullRequestGuides")).toEqual([]);
    });
});

describe("readHostGuideAnswer", () => {
    const chunk = async (streamId: string, seq: number, text: string): Promise<void> => {
        await run(async (ctx) => {
            await ctx.db.persistentChunks.insert({ seq, streamId, text });
        });
    };

    it("reads the JSON object the agent answered with, out of the prose around it", async () => {
        await begin(await pairedDevice(ownerId));

        const [guide] = await rows("pullRequestGuides");
        const [stream] = await rows("persistentStreams");

        await chunk(stream!._id, 0, 'Here it is:\n```json\n{"summary":"S","stops":[]}');
        await chunk(stream!._id, 1, "\n```\n");

        const read = await run(async (ctx) => await ctx.runQuery(readHostGuideAnswer, { guideId: guide!._id, streamId: stream!._id, userId: ownerId }));

        expect(read).toMatchObject({ headSha: HEAD, number: 7, repository: REPOSITORY });
        expect(JSON.parse(read.answer)).toEqual({ stops: [], summary: "S" });
    });

    it("answers null for a guide that is not waiting for this stream's turn", async () => {
        await begin(await pairedDevice(ownerId));

        const [guide] = await rows("pullRequestGuides");
        const [stream] = await rows("persistentStreams");
        const read = (userId: string) => run(async (ctx) => await ctx.runQuery(readHostGuideAnswer, { guideId: guide!._id, streamId: stream!._id, userId }));

        await expect(read("someone-else")).resolves.toBeNull();

        await run(async (ctx) => {
            await ctx.db.patch("pullRequestGuides", guide!._id, { status: "ready" });
        });

        await expect(read(ownerId)).resolves.toBeNull();
    });
});
