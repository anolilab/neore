/**
 * The project's option to start each new coding-agent thread in its own git worktree: where it is kept (a personal project's row, an
 * organization member's own entry, never one for the other), who may change it, that a start reads it for the caller and nothing else, and
 * what the session read says about the thread's worktree.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MIN_START_BRANCH_PROTOCOL, MIN_WORKTREE_PROTOCOL } from "../devices/lib/constants";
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

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/internal", async (importOriginal) => {
    const { registeredApi } = await import("../../test/registered-api");

    return registeredApi(await importOriginal(), registry);
});

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const { registerModule } = await import("../../test/registered-api");
const { default: schema } = await import("../schema");
const devices = await import("../devices/functions");
const { signDevicePayload } = await import("../devices/lib/signing");
const calls = await import("./calls");
const functions = await import("./functions");
const remote = await import("./remote");
const option = await import("./worktree-option");
const { MAX_PROJECT_WORKTREE_OPTIONS, worktreeOptionOf } = await import("./lib/worktree-option");
const { WORKTREE_UNAVAILABLE_NOTICE, worktreeIdOf, worktreeStartFor } = await import("./lib/worktree");
const { forViewer } = await import("../projects/machine-location");
const { updateProject } = await import("../agent/projects");
const { collectOwnedProjectsForExport } = await import("../projects/gdpr");

registerModule(registry, "acp_calls", calls);
registerModule(registry, "acp_ingest", await import("./ingest"));
registerModule(registry, "agent_sharing", await import("../agent/sharing"));
registerModule(registry, "agent_streams", await import("../agent/streams"));
registerModule(registry, "chat_streaming_persistent_library", await import("../chat/streaming/persistent/library"));
registerModule(registry, "lib_shard_routes", await import("../lib/shard-routes"));
registerModule(registry, "lib_shard_housekeeping", await import("../lib/shard-housekeeping"));

type Row = Record<string, any>;

let harness: ReturnType<typeof lunoraTest>;
let ownerId: string;

const OFFER = { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore" };

const as = (userId: string) => harness.withIdentity({ userId } as never);
const run = async <T>(read: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(read)) as T;

const rows = async (table: string, where: Row = {}): Promise<Row[]> =>
    await run(async (ctx) => {
        const { page } = await ctx.db[table].findMany({ where });

        return page as Row[];
    });

const insertUser = async () =>
    (await run(
        async (ctx: any) =>
            await ctx.db.insert("user", { createdAt: 0, email: `u${String(Math.random())}@example.com`, emailVerified: true, name: "U", updatedAt: 0 }),
    )) as string;

interface Device {
    deviceId: string;
}

const pairedDevice = async (protocol: number = MIN_WORKTREE_PROTOCOL): Promise<Device> => {
    const { deviceId, secret } = (await signedIn(harness, ownerId).mutation(
        devices.registerDevice as never,
        { name: "Laptop", platform: "linux" } as never,
    )) as {
        deviceId: string;
        secret: string;
    };
    const payload = JSON.stringify({ acpOffers: [OFFER], deviceId, issuedAt: Date.now() + 1, kind: "manifest", protocol, tools: [], v: 1 });

    await as(ownerId).mutation(
        devices.updateDeviceManifest as never,
        { deviceId, payload, signature: await signDevicePayload(secret, "manifest", payload) } as never,
    );

    return { deviceId };
};

const insertProject = async (fields: Row = {}): Promise<string> =>
    (await run(async (ctx) => await ctx.db.insert("projects", { createdAt: 0, title: "Billing", userId: ownerId, ...fields }))) as string;

const joinOrganization = async (userId: string, organizationId = "org-a") => {
    await run(async (ctx) => {
        await ctx.db.insert("member", { createdAt: 0, organizationId, role: "member", userId });
    });
};

/** The organization's cap must allow an agent on a computer (`auto`), or no start in its projects is made. */
const allowAgents = async (organizationId = "org-a") => {
    await run(async (ctx) => {
        await ctx.db.insert("organizationPolicies", {
            document: JSON.stringify({ permissionCap: "auto", schemaVersion: 1 }),
            organizationId,
            revision: 1,
            schemaVersion: 1,
            updatedAt: Date.now(),
        });
    });
};

const setOption = async (userId: string, projectId: string, enabled: boolean) =>
    await as(userId).mutation(option.setProjectWorktreeOption as never, { enabled, projectId } as never);

const optionOf = async (userId: string, projectId: string): Promise<boolean> =>
    (await as(userId).query(option.getProjectWorktreeOption as never, { projectId } as never)) as boolean;

let taps = 0;

/** An ordinary start in the project, as the public mutation makes it: the project's option is the only thing that can ask for a worktree. */
const startIn = async (device: Device, projectId: string | undefined, extra: Row = {}) => {
    taps += 1;

    return (await run(
        async (ctx) =>
            await remote.startHostSessionFor(ctx, ownerId, {
                agentKey: "claude",
                clientId: `tap-${String(taps)}`,
                deviceId: device.deviceId as never,
                folderId: "f1",
                origin: undefined,
                ...(projectId !== undefined && { projectId: projectId as never }),
                ...extra,
            }),
    )) as { started: boolean; threadId: string };
};

const sessionsOf = async (threadId: string): Promise<Row[]> => await rows("acpSessions", { threadId });
const rowOf = async (table: string, where: Row = {}): Promise<Row | undefined> => {
    const found = await rows(table, where);

    return found[0];
};
const fieldOf = async (table: string, where: Row, key: string): Promise<unknown> => {
    const found = await rowOf(table, where);

    return found?.[key];
};
const startCalls = async (): Promise<Row[]> => await rows("deviceCalls", { toolName: "acp_start" });
const lastStartCall = async (): Promise<Row | undefined> => {
    const found = await startCalls();

    return found.at(-1);
};
const clearCalls = async () => {
    await run(async (ctx) => {
        const { page } = await ctx.db.deviceCalls.findMany({});

        for (const call of page) {
            await ctx.db.delete("deviceCalls", call._id);
        }
    });
};
const inputOf = (call: Row | undefined): Row => (JSON.parse(call?.envelope as string) as { input: Row }).input;

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    ownerId = await insertUser();
    taps = 0;
});

afterEach(() => {
    harness.close();
});

describe("a personal project's option", () => {
    it("is off until the owner turns it on, and a start then asks for the thread's own worktree", async () => {
        const device = await pairedDevice();
        const projectId = await insertProject();

        expect(await optionOf(ownerId, projectId)).toBe(false);

        const plain = await startIn(device, projectId);

        expect(await fieldOf("acpSessions", { threadId: plain.threadId }, "worktreeId")).toBeUndefined();
        expect(inputOf(await rowOf("deviceCalls", { toolName: "acp_start" }))).not.toHaveProperty("worktree");

        await setOption(ownerId, projectId, true);
        expect(await optionOf(ownerId, projectId)).toBe(true);
        expect(await fieldOf("projects", {}, "hostWorktrees")).toBe(true);

        // The first open call of the computer is spent: a second start waits for room, as the other start tests do.
        await clearCalls();

        const started = await startIn(device, projectId);
        const [session] = await sessionsOf(started.threadId);
        const id = await worktreeIdOf(started.threadId as never);

        expect(session?.worktreeId).toBe(id);
        expect(inputOf(await lastStartCall())).toMatchObject({ worktree: { id } });
    });

    it("is refused, not run in the shared folder, on a computer that cannot make one: no thread, session or call is left", async () => {
        const device = await pairedDevice(MIN_WORKTREE_PROTOCOL - 1);
        const projectId = await insertProject({ hostWorktrees: true });

        await expect(startIn(device, projectId)).rejects.toThrow(WORKTREE_UNAVAILABLE_NOTICE);
        expect(await rows("threads")).toHaveLength(0);
        expect(await rows("acpSessions")).toHaveLength(0);
        expect(await startCalls()).toHaveLength(0);
    });

    it("is not read for a start in no project, or for one that says it wants none (the pull-request guide's)", async () => {
        const device = await pairedDevice();
        const projectId = await insertProject({ hostWorktrees: true });
        const noProject = await startIn(device, undefined);

        expect(await fieldOf("acpSessions", { threadId: noProject.threadId }, "worktreeId")).toBeUndefined();

        await clearCalls();

        const declined = await startIn(device, projectId, { worktree: false });

        expect(await fieldOf("acpSessions", { threadId: declined.threadId }, "worktreeId")).toBeUndefined();
    });

    it("can be changed by its owner only: anyone else is told the project does not exist, and nothing is written", async () => {
        const stranger = await insertUser();
        const projectId = await insertProject();

        await expect(setOption(stranger, projectId, true)).rejects.toThrow("Project not found");
        expect(await optionOf(stranger, projectId)).toBe(false);
        expect(await fieldOf("projects", {}, "hostWorktrees")).toBeUndefined();
        expect(await rows("userSettings")).toHaveLength(0);
    });

    it("is turned off by a move into an organization, and stays off when the project comes back, so it never carries across a move", async () => {
        const projectId = await insertProject({ hostWorktrees: true });
        const move = async (organizationId: string) =>
            await run(async (ctx) => await ctx.runMutation(updateProject, { patch: { organizationId }, projectId: projectId as never }));

        expect(await optionOf(ownerId, projectId)).toBe(true);

        await move("org-a");
        expect(await fieldOf("projects", {}, "hostWorktrees")).toBe(false);

        await move("");
        expect(await fieldOf("projects", {}, "hostWorktrees")).toBe(false);
        expect(await optionOf(ownerId, projectId)).toBe(false);
    });

    it("is hidden from the other members of an organization, and read from the row only while the project is personal", async () => {
        const projectId = await insertProject({ hostWorktrees: true });
        const row = (await rowOf("projects")) as Row;

        expect(forViewer(row, "someone-else")).not.toHaveProperty("hostWorktrees");
        expect(forViewer(row, ownerId)).toHaveProperty("hostWorktrees", true);
        expect(worktreeOptionOf({ _id: projectId, hostWorktrees: true, organizationId: "org-a" }, null)).toBe(false);
        // A project moved out of an organization keeps "" and reads as personal, by `||`.
        expect(worktreeOptionOf({ _id: projectId, hostWorktrees: true, organizationId: "" }, null)).toBe(true);
    });

    it("is exported with the owner's projects, only while it is on", async () => {
        const on = await insertProject({ hostWorktrees: true, title: "On" });
        const off = await insertProject({ title: "Off" });
        const exported = (await run(async (ctx) => await ctx.runQuery(collectOwnedProjectsForExport, { userId: ownerId }))) as { projects: Row[] };
        const optionIn = (projectId: string) => exported.projects.find((project) => project.projectId === projectId)?.hostWorktrees;

        expect(optionIn(on)).toBe(true);
        expect(optionIn(off)).toBeUndefined();
    });
});

describe("an organization project's option", () => {
    const setup = async () => {
        const device = await pairedDevice();

        await joinOrganization(ownerId);
        await allowAgents();

        const projectId = await insertProject({ organizationId: "org-a" });

        return { device, projectId };
    };

    it("is each member's own entry, never the project row, and only the member who chose it starts in a worktree", async () => {
        const { device, projectId } = await setup();
        const colleague = await insertUser();

        await joinOrganization(colleague);
        await setOption(colleague, projectId, true);

        // The colleague's choice is theirs: the owner reads and starts as before, and the row is untouched.
        expect(await optionOf(colleague, projectId)).toBe(true);
        expect(await optionOf(ownerId, projectId)).toBe(false);
        expect(await fieldOf("projects", {}, "hostWorktrees")).toBeUndefined();

        const first = await startIn(device, projectId);

        expect(await fieldOf("acpSessions", { threadId: first.threadId }, "worktreeId")).toBeUndefined();

        await setOption(ownerId, projectId, true);

        const settings = await rowOf("userSettings", { userId: ownerId });

        expect(settings?.projectWorktrees).toEqual({ [projectId]: "org-a" });
        expect(await fieldOf("projects", {}, "hostWorktrees")).toBeUndefined();
        expect(await optionOf(colleague, projectId)).toBe(true);
    });

    it("starts in a worktree for the member who chose it, and stops once they turn it off", async () => {
        const { device, projectId } = await setup();

        await setOption(ownerId, projectId, true);

        const started = await startIn(device, projectId);

        expect(await fieldOf("acpSessions", { threadId: started.threadId }, "worktreeId")).toBe(await worktreeIdOf(started.threadId as never));

        await setOption(ownerId, projectId, false);
        expect(await fieldOf("userSettings", { userId: ownerId }, "projectWorktrees")).toEqual({});
        expect(await optionOf(ownerId, projectId)).toBe(false);
    });

    it("stops applying when the project is in another organization, and again after it returns to the one it was chosen in", () => {
        const entries = { projectWorktrees: { p1: "org-a" } };

        expect(worktreeOptionOf({ _id: "p1", organizationId: "org-a" }, entries)).toBe(true);
        expect(worktreeOptionOf({ _id: "p1", organizationId: "org-b" }, entries)).toBe(false);
        // Out of every organization: the row decides, and an entry is not the row.
        expect(worktreeOptionOf({ _id: "p1", organizationId: "" }, entries)).toBe(false);
        expect(worktreeOptionOf({ _id: "p1", organizationId: undefined }, entries)).toBe(false);
        expect(worktreeOptionOf({ _id: "p1", hostWorktrees: true, organizationId: "org-b" }, entries)).toBe(false);
        expect(worktreeOptionOf({ _id: "p1", organizationId: "org-a" }, entries)).toBe(true);
    });

    it("is refused to someone who is not a member, and nothing is written", async () => {
        const { projectId } = await setup();
        const outsider = await insertUser();

        await expect(setOption(outsider, projectId, true)).rejects.toThrow("Project not found");
        expect(await rows("userSettings", { userId: outsider })).toHaveLength(0);
    });

    it("keeps a bounded number of entries: past the cap a new one is refused and none is dropped", async () => {
        const { projectId } = await setup();
        const full = Object.fromEntries(Array.from({ length: MAX_PROJECT_WORKTREE_OPTIONS }, (_unused, index) => [`other-${String(index)}`, "org-a"]));

        await run(async (ctx) => {
            await ctx.db.insert("userSettings", { projectWorktrees: full, userId: ownerId });
        });

        await expect(setOption(ownerId, projectId, true)).rejects.toThrow("Too many projects");
        expect(await fieldOf("userSettings", { userId: ownerId }, "projectWorktrees")).toEqual(full);

        // An entry already there can still be changed or removed at the cap.
        await run(async (ctx) => {
            const { page } = await ctx.db.userSettings.findMany({ where: { userId: ownerId } });

            await ctx.db.patch("userSettings", page[0]._id, { projectWorktrees: { ...full, [projectId]: "org-a" } });
        });
        await setOption(ownerId, projectId, false);
        const kept = (await fieldOf("userSettings", { userId: ownerId }, "projectWorktrees")) as Row;

        expect(Object.keys(kept)).toHaveLength(MAX_PROJECT_WORKTREE_OPTIONS);
    });

    it("writes no settings row to record a choice that is already off", async () => {
        const { projectId } = await setup();

        await setOption(ownerId, projectId, false);
        expect(await rows("userSettings", { userId: ownerId })).toHaveLength(0);
    });
});

describe("the session read", () => {
    it("names a thread's worktree: branch, state and the fixed reason, never a path", async () => {
        const device = await pairedDevice();
        const projectId = await insertProject({ hostWorktrees: true });
        const started = await startIn(device, projectId);
        const [session] = await sessionsOf(started.threadId);

        const read = async (): Promise<Row> => {
            const answer = await as(ownerId).query(functions.getHostSession as never, { threadId: started.threadId } as never);

            return answer as Row;
        };
        const worktreeNow = async (): Promise<unknown> => {
            const detail = await read();

            return detail.worktree;
        };

        expect(await worktreeNow()).toEqual({});

        await run(async (ctx) => {
            await ctx.db.patch("acpSessions", session?._id as never, { worktreeBranch: "neore/0a1b2c3d", worktreeState: "active" });
        });
        expect(await worktreeNow()).toEqual({ branch: "neore/0a1b2c3d", state: "active" });

        await run(async (ctx) => {
            await ctx.db.patch("acpSessions", session?._id as never, { worktreeReason: "worktrees are off for that folder", worktreeState: "failed" });
        });
        expect(await worktreeNow()).toEqual({ branch: "neore/0a1b2c3d", reason: "worktrees are off for that folder", state: "failed" });
    });

    it("has no worktree for a thread that never asked for one", async () => {
        const device = await pairedDevice();
        const started = await startIn(device, undefined);

        expect(((await as(ownerId).query(functions.getHostSession as never, { threadId: started.threadId } as never)) as Row).worktree).toBeUndefined();
    });
});

describe("the project's default branches", () => {
    const withBranches = async () => {
        const projectId = await insertProject({ hostWorktrees: true });

        await run(async (ctx) => {
            await ctx.db.insert("projectRepositories", { createdAt: 0, defaultBranch: "develop", projectId, url: "https://github.com/acme/app" });
            // One without a branch of its own says nothing, as does one whose branch was cleared.
            await ctx.db.insert("projectRepositories", { createdAt: 0, projectId, url: "https://github.com/acme/docs" });
            await ctx.db.insert("projectRepositories", { createdAt: 0, defaultBranch: "", projectId, url: "https://github.com/acme/site" });
        });

        return projectId;
    };
    const worktreeSent = async (): Promise<Row | undefined> => {
        const call = await lastStartCall();
        const { worktree } = JSON.parse(call?.input as string) as { worktree?: Row };

        return worktree;
    };

    it("go with a new thread's worktree, for the computer to start from", async () => {
        const device = await pairedDevice(MIN_START_BRANCH_PROTOCOL);
        const { threadId } = await startIn(device, await withBranches());

        expect(await worktreeSent()).toEqual({
            id: await worktreeIdOf(threadId as never),
            startBranches: [{ branch: "develop", repository: "https://github.com/acme/app" }],
        });
    });

    it("are left out for a computer that would refuse the key, which then starts as before", async () => {
        const device = await pairedDevice(MIN_START_BRANCH_PROTOCOL - 1);
        const { started, threadId } = await startIn(device, await withBranches());

        expect(started).toBe(true);
        expect(await worktreeSent()).toEqual({ id: await worktreeIdOf(threadId as never) });
    });

    it("go with the next start as well when the first one failed before it had made a worktree, and not once there is a branch", async () => {
        const device = await pairedDevice(MIN_START_BRANCH_PROTOCOL);
        const { threadId } = await startIn(device, await withBranches());
        const live = await rowOf("devices", { _id: device.deviceId });
        const plan = async () => await run(async (ctx) => await worktreeStartFor(ctx, { device: live as never, folderId: "f1", threadId: threadId as never }));

        await run(async (ctx) => {
            const { page } = await ctx.db.acpSessions.findMany({ where: { threadId } });

            await ctx.db.patch("acpSessions", page[0]._id, { status: "ended", worktreeState: "failed" });
        });
        expect(await plan()).toMatchObject({ startBranches: [{ branch: "develop", repository: "https://github.com/acme/app" }] });

        await run(async (ctx) => {
            const { page } = await ctx.db.acpSessions.findMany({ where: { threadId } });

            await ctx.db.patch("acpSessions", page[0]._id, { worktreeBranch: "neore/0a1b2c3d", worktreeState: "active" });
        });
        expect(await plan()).not.toHaveProperty("startBranches");
    });
});
