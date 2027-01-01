/**
 * Handing an issue to a coding agent on the person's computer, against the in-memory harness: the session, its prompt and the link to
 * the issue are written together or not at all. `guide-host.test.ts` covers the start itself, which the guide shares.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
const { MIN_WORKTREE_PROTOCOL } = await import("../devices/lib/constants");
const { beginHostIssueWork } = await import("./issue-work");

type Row = Record<string, any>;

const REPOSITORY = "octo/hello";
const OFFER = { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "hello" };
const URL = "https://github.com/octo/hello/issues/12";

let harness: ReturnType<typeof lunoraTest>;
let ownerId: string;

const as = (userId: string) => harness.withIdentity({ userId } as never);

const run = async <T>(read: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(read)) as T;

const rows = async (table: string, where: Row = {}): Promise<Row[]> =>
    await run(async (ctx) => {
        const { page } = await ctx.db[table].findMany({ where });

        return page as Row[];
    });

const pairedDevice = async (userId: string, offers: unknown[] = [OFFER], protocol: number = MIN_WORKTREE_PROTOCOL): Promise<string> => {
    const { deviceId, secret } = (await signedIn(harness, userId).mutation(
        devices.registerDevice as never,
        { name: "Laptop", platform: "linux" } as never,
    )) as {
        deviceId: string;
        secret: string;
    };
    const payload = JSON.stringify({ acpOffers: offers, deviceId, issuedAt: Date.now() + 1, kind: "manifest", protocol, tools: [], v: 1 });

    await as(userId).mutation(
        devices.updateDeviceManifest as never,
        { deviceId, payload, signature: await signDevicePayload(secret, "manifest", payload) } as never,
    );

    return deviceId;
};

const begin = async (deviceId: string, over: Record<string, unknown> = {}): Promise<any> =>
    await run(
        async (ctx) =>
            await ctx.runMutation(beginHostIssueWork, {
                agentKey: "claude",
                another: false,
                deviceId,
                folderId: "f1",
                plan: "free",
                repository: REPOSITORY,
                text: "Work on the issue.",
                url: URL,
                userId: ownerId,
                worktree: true,
                ...over,
            }),
    );

const nothingWritten = async (): Promise<void> => {
    for (const table of ["threads", "acpSessions", "deviceCalls", "threadIssueLinks"]) {
        expect(await rows(table), table).toEqual([]);
    }
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    ownerId = (await harness.run(
        async (ctx: any) => await ctx.db.insert("user", { createdAt: 0, email: "u@example.com", emailVerified: true, name: "U", updatedAt: 0 }),
    )) as string;
});

afterEach(() => {
    harness.close();
});

describe("beginHostIssueWork", () => {
    it("starts the agent with the request, signed as tainted, and links its chat to the issue", async () => {
        const deviceId = await pairedDevice(ownerId);
        const started = await begin(deviceId);

        expect(started).toMatchObject({ created: true });
        expect(await rows("threadIssueLinks")).toMatchObject([{ createdBy: "owner", threadId: started.threadId, url: URL, userId: ownerId }]);

        const calls = await rows("deviceCalls");
        const send = calls.find((call) => call.toolName === "acp_send");

        expect(send?.taintedBy).toEqual(["web"]);
        expect(JSON.parse(send?.envelope as string)).toMatchObject({ input: { text: "Work on the issue." } });
    });

    it("carries the person's account guidance to a computer whose owner shares it, and none for an admin acting as them", async () => {
        const deviceIds = [await pairedDevice(ownerId), await pairedDevice(ownerId)] as const;
        const contextOf = async (deviceId: string): Promise<string | undefined> => {
            const calls = await rows("deviceCalls");

            return JSON.parse(calls.find((call) => call.toolName === "acp_send" && call.deviceId === deviceId)?.envelope as string).input.context;
        };

        await run(async (ctx) => {
            for (const deviceId of deviceIds) {
                await ctx.db.patch("devices", deviceId, { contextPush: true });
            }

            const skillId = await ctx.db.insert("skills", {
                category: "general",
                description: "How to fix",
                instructions: "Write the test first.",
                name: "Fix",
                slug: "fix",
                source: { type: "editor" },
                tags: [],
                userId: ownerId,
                visibility: "private",
            });

            await ctx.db.insert("userSkills", { addedAt: 0, autoRun: false, enabled: true, skillId, userId: ownerId });
        });

        await begin(deviceIds[0], { impersonated: true });
        await expect(contextOf(deviceIds[0])).resolves.toBeUndefined();
        await begin(deviceIds[1], { another: true });
        await expect(contextOf(deviceIds[1])).resolves.toContain("Write the test first.");
    });

    it("works in a worktree of its own, or in the folder itself when the person chose that, and names no permission mode", async () => {
        const deviceId = await pairedDevice(ownerId);

        await begin(deviceId);
        await begin(await pairedDevice(ownerId), { another: true, worktree: false });

        const calls = await rows("deviceCalls");
        const inputs = calls.filter((call) => call.toolName === "acp_start").map((call) => JSON.parse(call.envelope as string).input as Row);

        expect(inputs.filter((input) => input.worktree !== undefined)).toHaveLength(1);
        expect(inputs).toHaveLength(2);
        // Nothing but the pair, the session and the worktree: the agent runs in the mode it has.
        expect(new Set(inputs.flatMap((input) => Object.keys(input)))).toEqual(new Set(["agentKey", "folderId", "sessionId", "threadId", "worktree"]));
    });

    it("does not fall back to the folder on a computer that cannot make a worktree", async () => {
        const deviceId = await pairedDevice(ownerId, [OFFER], MIN_WORKTREE_PROTOCOL - 1);

        await expect(begin(deviceId)).rejects.toThrow("no_worktree");
        await nothingWritten();
    });

    it.each([
        ["the active organization", "org-strict", "org-open"],
        ["the project's organization", "org-open", "org-strict"],
    ])("is refused when %s does not allow agents on a computer, whatever the other one says", async (_name, active, ofProject) => {
        const deviceId = await pairedDevice(ownerId);

        await run(async (ctx) => {
            for (const [organizationId, permissionCap] of [
                ["org-open", "auto"],
                ["org-strict", "ask"],
            ]) {
                await ctx.db.insert("member", { createdAt: 0, organizationId, role: "member", userId: ownerId });
                await ctx.db.insert("organizationPolicies", {
                    document: JSON.stringify({ permissionCap, schemaVersion: 1 }),
                    organizationId,
                    revision: 1,
                    schemaVersion: 1,
                    updatedAt: Date.now(),
                });
            }

            const projectId = await ctx.db.insert("projects", { createdAt: 0, organizationId: ofProject, title: "Hello", userId: ownerId });

            await ctx.db.insert("projectRepositories", { createdAt: 0, projectId, url: "https://github.com/octo/hello.git", userId: ownerId });
            await ctx.db.patch("devices", deviceId, { projectIds: [projectId] });
        });

        expect(await begin(deviceId, { organizationId: active })).toEqual({ status: "not_allowed" });
        expect(await rows("threads")).toEqual([]);
    });

    it("names the chat that is on the issue already, even while the computer is not to be had", async () => {
        const deviceId = await pairedDevice(ownerId);
        const { threadId } = await begin(deviceId);

        expect(await begin(deviceId, { folderId: "gone" })).toEqual({ created: false, threadId });
        expect(await begin(await pairedDevice(ownerId), { another: true })).toMatchObject({ created: true });
        expect(await rows("threadIssueLinks")).toHaveLength(2);
    });

    it("refuses another repository's folder and another person's computer, and writes nothing", async () => {
        const deviceId = await pairedDevice(ownerId);

        expect(await begin(deviceId, { repository: "octo/another" })).toEqual({ status: "folder_mismatch" });

        const stranger = await run(
            async (ctx) => await ctx.db.insert("user", { createdAt: 0, email: "s@example.com", emailVerified: true, name: "S", updatedAt: 0 }),
        );

        expect(await begin(await pairedDevice(stranger as string))).toEqual({ status: "folder_mismatch" });
        await nothingWritten();
    });

    it("takes the session back when the computer cannot take the prompt", async () => {
        const deviceId = await pairedDevice(ownerId);

        await expect(begin(deviceId, { text: "x".repeat(40_000) })).rejects.toThrow("too_large");
        await nothingWritten();
    });
});
