/**
 * Remote control of a coding agent against the in-memory harness (acp-agent-host.md §4.1, §4.4, §4.6, S4):
 * the offers a manifest carries, starting a session, sending into one (`sendToHost`), the lease and the clock on
 * a command, the prompt that is cleared, Stop and the permission answers.
 *
 * Time is the real clock moved with `vi.setSystemTime`; the scheduler is not run, so each scheduled check
 * (`checkAcpCall`) is called by the test at the moment it would have fired.
 */
import { lunoraTest } from "@lunora/testing";
import type { Device, Harness, Row } from "../../test/acp-host-fixtures";
import { hostFixtures, OFFER, SESSION_OPEN } from "../../test/acp-host-fixtures";
import { signedIn, signedInNotOwn, signedInWith } from "../../test/signed-in";
import { DatabaseSync } from "node:sqlite";
import { MIN_ASKING_START_PROTOCOL, MIN_DEVICE_PROTOCOL, MIN_WORKTREE_PROTOCOL } from "../devices/lib/constants";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { checkRateLimit } from "../lib/rate-limiter";
import { hashPasscode, mintUnlockProof, newPasscodeEpoch } from "../lib/thread-lock";
import { LEFT_ORGANIZATION_MESSAGE } from "../auth/lib/organization-policy";
import { purgeExpiredClaims } from "../lib/claim-once";
import { FORK_RESERVATION_TTL_MS } from "./lib/constants";
import { HOST_NOT_UNDER_AUTO } from "./lib/organization-cap";
import { FORK_FALLBACK_MAX_PAGES } from "./lib/fork-fallback";
import { queueHostTurn } from "./lib/send-turn";
import { endHostSessionsOfDevice } from "./lib/revoke";
import { releaseForkHoldReservation, reserveForkHold } from "./lib/fork-reservation";

const { activeOrganization, impersonation, sessionFrom } = vi.hoisted(() => {
    /** The admin who acts as the caller, if one does. */
    const acting = { by: undefined as string | undefined };
    /** The caller's verified active organization, as `getSessionUser` resolves it; `null` is the personal space. */
    const active = { current: null as null | { id: string; name: string; role: string; slug: null } };

    return {
        activeOrganization: active,
        impersonation: acting,
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId
                ? { activeOrganization: active.current, id: context.auth.userId, impersonatedBy: acting.by, isAdmin: false, userId: context.auth.userId }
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

// A read replica that still holds a project row the primary has changed: a project read that does not ask for the primary
// gets `replica.project` while it is set, the way a lagging replica answers just after the project moved organization.
// `replica.readable` is a project a replica still admits the caller to, the way it answers just after their membership was revoked.
const { replica } = vi.hoisted(() => {
    return { replica: {} as { project?: Record<string, unknown>; readable?: Record<string, unknown> } };
});

vi.mock("../projects/functions", async (importOriginal) => {
    const original = await importOriginal<typeof import("../projects/functions")>();

    return {
        ...original,
        readableProject: async (...args: Parameters<typeof original.readableProject>) =>
            args[3]?.primary !== true && replica.readable?._id === args[1] ? (replica.readable as never) : await original.readableProject(...args),
        writableProject: async (...args: Parameters<typeof original.writableProject>) =>
            args[3]?.primary !== true && replica.project?._id === args[1] ? (replica.project as never) : await original.writableProject(...args),
    };
});

// The bounds the fork's scan for the chat's last settled message runs under, when a test narrows them (the real scan otherwise).
const { scanBounds } = vi.hoisted(() => {
    return { scanBounds: {} as { maxPages?: number; pageSize?: number } };
});

vi.mock("../agent/settled-scan-paged", async (importOriginal) => {
    const original = await importOriginal<typeof import("../agent/settled-scan-paged")>();

    return {
        ...original,
        settledMessageIdByPaging: async (...args: Parameters<typeof original.settledMessageIdByPaging>) =>
            await original.settledMessageIdByPaging(args[0], { ...args[1], ...scanBounds }),
    };
});

// The step ceiling of the leaf descent `forkEndsPath` makes (the one `remote.ts` imports; the fork-end paging keeps its own, real one).
const { leafBounds } = vi.hoisted(() => {
    return { leafBounds: {} as { maxSteps?: number } };
});

vi.mock("../agent/branch-rows", async (importOriginal) => {
    const original = await importOriginal<typeof import("../agent/branch-rows")>();

    return {
        ...original,
        resolveLeafRowBounded: async (...args: Parameters<typeof original.resolveLeafRowBounded>) =>
            await original.resolveLeafRowBounded(args[0], args[1], args[2], args[3] ?? leafBounds.maxSteps, args[4]),
    };
});

// The shard each scheduled job is named onto, seen through the real helper (`runAfterOnShard` still schedules it).
const { runAfterOnShard } = vi.hoisted(() => {
    return { runAfterOnShard: vi.fn() };
});

vi.mock("../lib/shard-scheduler", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../lib/shard-scheduler")>();

    runAfterOnShard.mockImplementation(actual.runAfterOnShard);

    return { ...actual, runAfterOnShard };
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
const agentProjects = await import("../agent/projects");
const projectsGdpr = await import("../projects/gdpr");
const projectRunner = await import("./lib/project-runner");
const { signDevicePayload } = await import("../devices/lib/signing");
const { ACP_CLAIM_LEASE_MS, ACP_CLAIM_WINDOW_MS, DEVICE_CALL_DEADLINE_MS, MAX_OPEN_ACP_CALLS_PER_DEVICE } = await import("../devices/lib/constants");
const { FORK_CLAIM_TTL_MS, START_GRACE_MS } = await import("./lib/constants");

/** A clock moved past ten years: no time window, however long, may lose a fork attempt's record while its chat is still there. */
const PAST_TEN_YEARS_MS = 11 * 365 * 24 * 60 * 60 * 1000;
const { parseAcpOffers } = await import("../devices/lib/manifest");
const { applyHostEvents, recordOpenedRunner } = await import("./ingest");
const { routeSchedule } = await import("../lib/shard-scheduler");
const { internal } = await import("../_generated/internal");
const { createAcpCall, createAcpCancelCall } = await import("../devices/lib/acp-call");
const calls = await import("./calls");
const remote = await import("./remote");
const { isOutOfScopeStart } = await import("./lib/start");
const send = await import("./send");
const { getHostSession } = await import("./functions");
const { internalAction, internalMutation, internalQuery } = await import("../_generated/server");
const { authAction } = await import("../lib/crpc");
const agentBranches = await import("../agent/branches");
const agentThreads = await import("../agent/threads");
const { insertAgentSwitchRow, insertContextResetRow } = await import("../agent/table-writes");
const { endHostThread, restoreHostThread } = await import("./lib/thread-removed");
const { sendHostRunTurn } = await import("../sub-agents/host-runs");
const { hasUndecidedFork, PENDING_FORKS_MAX_PAGES } = await import("./lib/undecided-fork");
const { v } = await import("lunorash/server");
const agentMessages = await import("../agent/messages");
const { pendingHandoffOf } = await import("./lib/pending-handoff");
const { FORK_HANDOFF_MAX_BYTES } = await import("./lib/fork-fallback");
const { jsonBytes } = await import("../agent/handoff");
const { agentSwitchOf, agentSwitchRowContent } = await import("../agent/agent-switch-logic");
const streaming = await import("../chat/streaming/index");
const { reapExpiredHostStreams } = await import("./lib/reap");

registerModule(registry, "acp_calls", calls);
registerModule(registry, "acp_ingest", await import("./ingest"));
registerModule(registry, "acp_remote", remote);
registerModule(registry, "agent_branches", await import("../agent/branches"));
registerModule(registry, "agent_messages", await import("../agent/messages"));
registerModule(registry, "agent_threads", await import("../agent/threads"));
registerModule(registry, "chat_context_reset", await import("../chat/context-reset"));
registerModule(registry, "agent_sharing", await import("../agent/sharing"));
registerModule(registry, "agent_streams", await import("../agent/streams"));
registerModule(registry, "chat_streaming_persistent_library", await import("../chat/streaming/persistent/library"));
registerModule(registry, "lib_shard_routes", await import("../lib/shard-routes"));
registerModule(registry, "lib_shard_housekeeping", await import("../lib/shard-housekeeping"));
// Left as a path reference, so the harness scheduler dispatches the job an open schedules by its path (`functions` below).
registry.delete("acp_ingest:recordOpenedRunner");

let harness: Harness;
let ownerId: string;

const { addRequest, as, insertUser, manifest, openSession, pairedDevice, rows, run, sendText, streamOf } = hostFixtures({
    harness: () => harness,
    ownerId: () => ownerId,
});

const EIGHT_HEX = /^[0-9a-f]{8}$/u;
const NOT_APPROVED = /not approved/u;
const NOT_ONLINE = /not online/u;
const NOT_OFFERED = /did not offer/u;
const ONLY_ON_THE_COMPUTER = /only be allowed on your computer/u;
const NOT_FOUND = /not found/u;
const PLAN_ONLY_WHERE_SHOWN = /proposes a plan/u;
const COMMAND_ONLY_WHERE_SHOWN = /only the chat or your computer shows/u;
const ANOTHER_PROJECT = /another project/u;
const NOT_IN_PROJECT = /not allowed in this project/u;
const SOME_PROJECTS_ONLY = /only be used in some projects/u;
const ACCESS_DENIED = /access denied/u;

/** A fixed instant for cases that compare a thread's time to a stored one, so neither comes from the real clock. */
const FIXED = Date.UTC(2026, 0, 1);

/** Freezes `Date` at {@link FIXED}; `afterEach` restores the real clock. */
const pinClock = (): void => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(FIXED);
};

const OUT_OF_DATE = /out of date/;
const NOT_ALLOWED = /does not allow agents on your computer/u;

const findRow = async (table: string, where: Row, matches: (candidate: Row) => boolean): Promise<Row | undefined> => {
    const found = await rows(table, where);

    return found.find((candidate) => matches(candidate));
};

const fieldOf = async (id: string, key: string): Promise<unknown> => {
    const found = await row(id);

    return found?.[key];
};

const sessionStatus = async (): Promise<unknown> => {
    const [session] = await rows("acpSessions");

    return session?.status;
};

const sessionStatusOf = async (threadId: string): Promise<unknown> => {
    const [session] = await rows("acpSessions", { threadId });

    return session?.status;
};

const row = async (id: string): Promise<Row | null> =>
    await run(
        async (ctx) =>
            (await ctx.db.get("devices", id as never)) ??
            (await ctx.db.get("threads", id as never)) ??
            (await ctx.db.get("deviceCalls", id as never)) ??
            (await ctx.db.get("acpSessions", id as never)),
    );

const outcomeOfSend = async (...args: Parameters<typeof sendText>): Promise<unknown> => {
    const result = await sendText(...args);

    return result.outcome;
};

const claim = async (device: Device, callId: string) =>
    await as(ownerId).mutation(devices.claimDeviceCall as never, { callId, deviceId: device.deviceId } as never);

const accept = async (device: Device, callId: string, fields: Record<string, unknown> = {}) => {
    const payload = JSON.stringify({
        callId,
        decision: "rule",
        deviceId: device.deviceId,
        kind: "result",
        output: "accepted",
        status: "completed",
        v: 1,
        ...fields,
    });

    return await as(ownerId).mutation(
        devices.completeDeviceCall as never,
        { callId, deviceId: device.deviceId, payload, signature: await signDevicePayload(device.secret, "result", payload) } as never,
    );
};

const check = async (callId: string) => await run(async (ctx) => await ctx.runMutation(calls.checkAcpCall, { callId }));

const sendCall = async (): Promise<Row> => {
    const [call] = await rows("deviceCalls", { toolName: "acp_send" });

    return call as Row;
};

const streamField = async (threadId: string, key: string): Promise<unknown> => {
    const stream = await streamOf(threadId);

    return stream[key];
};

/** Several requests waiting at once on one stream. */
const addRequests = async (streamId: string, ids: string[]) => {
    for (const [seq, id] of ids.entries()) {
        await addRequest(streamId, seq, id);
    }

    await run(async (ctx) => await ctx.db.patch("persistentStreams", streamId as never, { hostPendingPermissions: ids }));
};

beforeEach(async () => {
    harness = lunoraTest(schema as never, { functions: { "acp_ingest:recordOpenedRunner": recordOpenedRunner } } as never);
    ownerId = await insertUser();
    runAfterOnShard.mockClear();
    activeOrganization.current = null;
    delete replica.project;
    delete replica.readable;
});

afterEach(() => {
    vi.useRealTimers();
    harness.close();
});

describe("the offers in a manifest", () => {
    it("stores the pairs a signed manifest offers, labels and ids only", async () => {
        const { deviceId } = await pairedDevice(ownerId);
        const device = await row(deviceId);

        expect(device?.acpOffers).toEqual([OFFER]);
    });

    it("shows them on the owner's device list, with the time each command was claimed in the audit list", async () => {
        const device = await pairedDevice(ownerId);
        const listed = (await as(ownerId).query(devices.listDevices as never, {} as never)) as Row[];

        // This computer reported no protocol, so it is not known to take several agents (`fan-out.ts`).
        expect(listed[0]?.acpOffers).toEqual([{ ...OFFER, othersRefusal: "outdated", unattendedRefusal: "outdated", worktreeRefusal: "outdated" }]);

        const threadId = await openSession(device);

        await sendText(threadId);

        const call = await sendCall();

        await claim(device, call._id);

        const audit = (await as(ownerId).query(devices.listDeviceCalls as never, {} as never)) as Row[];

        expect(audit.find((entry) => entry._id === call._id)?.claimedAt).toEqual(expect.any(Number));
    });

    it("clears them when a later manifest offers none, and keeps none for a shell that predates coding agents", async () => {
        const { deviceId, secret } = await pairedDevice(ownerId);

        await as(ownerId).mutation(devices.updateDeviceManifest as never, (await manifest(deviceId, secret, { acpOffers: [] })) as never);
        expect(await fieldOf(deviceId, "acpOffers")).toEqual([]);

        await as(ownerId).mutation(devices.updateDeviceManifest as never, (await manifest(deviceId, secret, {})) as never);
        expect(await fieldOf(deviceId, "acpOffers")).toEqual([]);
    });

    it("refuses a malformed list whole and bounds every field", () => {
        expect(parseAcpOffers([{ ...OFFER, agentKey: "" }])).toBeNull();
        // A label is only shown, so a long one is cut; an id too long to match is still refused.
        expect(parseAcpOffers([{ ...OFFER, folderLabel: "x".repeat(201) }])?.[0]?.folderLabel).toBe("x".repeat(200));
        expect(parseAcpOffers([{ ...OFFER, folderId: "x".repeat(129) }])).toBeNull();
        expect(parseAcpOffers([{ agentKey: "claude" }])).toBeNull();
        expect(parseAcpOffers("claude")).toBeNull();
        const tooMany = Array.from({ length: 51 }, (_, index) => {
            return { ...OFFER, folderId: `f${String(index)}` };
        });

        expect(parseAcpOffers(tooMany)).toBeNull();
        expect(parseAcpOffers([OFFER, OFFER])).toEqual([OFFER]);
    });
});

describe("forkHostThread", () => {
    const report = (fork: Row) => {
        return { groups: { sessions: { fork } }, reportedAt: 1, version: 1 };
    };
    const FORKABLE = report({ degradation: "none", supported: true });
    // A started thread whose agent reported an id of its own and what it can do, as `session_open` leaves it.
    const started = async (capabilities: Row | undefined = FORKABLE, nativeSessionId: string | null = "native-1") => {
        const device = await pairedDevice(ownerId);
        const first = (await as(ownerId).mutation(
            remote.startHostSession as never,
            { agentKey: "claude", clientId: "tap-src", deviceId: device.deviceId, folderId: "f1" } as never,
        )) as {
            threadId: string;
        };
        const [session] = await rows("acpSessions");

        await run(async (ctx) => {
            await ctx.db.patch("acpSessions", session!._id, { capabilities, ...(nativeSessionId !== null && { nativeSessionId }), status: "idle" });
        });

        return { device, threadId: first.threadId };
    };
    const fork = async (threadId: string, clientId = "fork-1", userId = ownerId) =>
        await as(userId).action(remote.forkHostThread as never, { clientId, threadId } as never);

    it("starts a new chat on the same computer, folder and agent, asking the computer to fork the agent's own session", async () => {
        const { device, threadId } = await started();
        const result = (await fork(threadId)) as { started: boolean; threadId: string };

        expect(result.started).toBe(true);
        expect(result.threadId).not.toBe(threadId);

        const startCalls = await rows("deviceCalls", { toolName: "acp_start" });
        const input = (JSON.parse(startCalls.at(-1)?.envelope as string) as Row).input as Row;

        expect(startCalls).toHaveLength(2);
        expect(input).toMatchObject({ agentKey: "claude", folderId: "f1", forkSessionId: "native-1", threadId: result.threadId });
        expect(input).not.toHaveProperty("nativeSessionId");

        const [forked] = await rows("acpSessions", { threadId: result.threadId });
        const [source] = await rows("acpSessions", { threadId });

        expect(forked).toMatchObject({ deviceId: device.deviceId, status: "starting" });
        // The source is untouched, and the new chat is linked to it.
        expect(source).toMatchObject({ nativeSessionId: "native-1", status: "idle" });
        expect(await rows("threadRelationships", { threadId: result.threadId })).toMatchObject([{ branchType: "branch", parentThreadId: threadId }]);
    });

    it("opens in the mode in which its agent asks when the source had to, and in the agent's own when not", async () => {
        const { device, threadId } = await started();
        const [session] = await rows("acpSessions", { threadId });
        const asksOfFork = async (clientId: string): Promise<unknown> => {
            const result = (await fork(threadId, clientId)) as { threadId: string };
            const [forked] = await rows("acpSessions", { threadId: result.threadId });

            return forked?.asks;
        };

        await expect(asksOfFork("fork-1")).resolves.toBeUndefined();

        await run(async (ctx) => {
            await ctx.db.patch("devices", device.deviceId, { hostProtocol: MIN_ASKING_START_PROTOCOL });
            await ctx.db.patch("acpSessions", session!._id, { asks: true });
        });

        await expect(asksOfFork("fork-2")).resolves.toBe(true);
    });

    describe("of a thread that runs in a worktree", () => {
        const lastStartInput = async (): Promise<Row> => {
            const open = await rows("deviceCalls", { toolName: "acp_start" });

            return (JSON.parse(open.at(-1)?.envelope as string) as Row).input as Row;
        };
        const withWorktree = async (fields: Row, protocol = MIN_WORKTREE_PROTOCOL) => {
            const { device, threadId } = await started();
            const [session] = await rows("acpSessions", { threadId });

            await run(async (ctx) => {
                await ctx.db.patch("devices", device.deviceId, { hostProtocol: protocol });
                await ctx.db.patch("acpSessions", session!._id, fields);
            });

            return { device, threadId };
        };

        it("asks for a worktree of its own, starting from the source's branch while the source's worktree is live", async () => {
            const { threadId } = await withWorktree({ worktreeBranch: "neore/0a1b2c3d", worktreeId: "0a1b2c3d", worktreeState: "active" });
            const result = (await fork(threadId)) as { threadId: string };
            const input = await lastStartInput();
            const [forked] = await rows("acpSessions", { threadId: result.threadId });

            expect(input.worktree).toEqual({ baseBranch: "neore/0a1b2c3d", id: expect.stringMatching(EIGHT_HEX) });
            expect(input.worktree.id).not.toBe("0a1b2c3d");
            expect(forked).toMatchObject({ worktreeId: input.worktree.id });
        });

        it("names no base when the source's worktree is not live, but still asks for one", async () => {
            const { threadId } = await withWorktree({ worktreeBranch: "neore/0a1b2c3d", worktreeId: "0a1b2c3d", worktreeState: "kept" });

            await fork(threadId);

            const input = await lastStartInput();

            expect(Object.keys(input.worktree)).toEqual(["id"]);
        });

        it("is refused on a computer that cannot make one, and nothing is queued or written", async () => {
            const { threadId } = await withWorktree({ worktreeId: "0a1b2c3d", worktreeState: "active" }, MIN_WORKTREE_PROTOCOL - 1);

            await expect(fork(threadId)).rejects.toThrow("worktree");
            expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
            expect(await rows("acpSessions")).toHaveLength(1);
        });

        it("asks for none when the source never had one", async () => {
            const { threadId } = await started();

            await fork(threadId);

            const input = await lastStartInput();

            expect(input).not.toHaveProperty("worktree");
        });
    });

    it("forks once for a double tap", async () => {
        const { threadId } = await started();
        const first = (await fork(threadId)) as { threadId: string };
        const second = (await fork(threadId)) as { started: boolean; threadId?: string };

        expect(second).toEqual({ started: false, threadId: first.threadId });
        expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(2);
        expect(await rows("threadRelationships", { parentThreadId: threadId })).toHaveLength(1);
    });

    it("refuses an agent that did not say it forks sessions, before anything is written", async () => {
        const { threadId } = await started(report({ reason: "not_offered", supported: false }));

        await expect(fork(threadId)).rejects.toThrow("This agent cannot fork a session.");
        expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
        expect(await rows("acpSessions")).toHaveLength(1);
    });

    it("refuses a chat whose session has no saved agent session id yet", async () => {
        const { threadId } = await started(FORKABLE, null);

        await expect(fork(threadId)).rejects.toThrow("no saved agent session");
    });

    it("files the new chat under the source chat's own organization, not the caller's active one", async () => {
        const { threadId } = await started();

        await run(async (ctx) => {
            await ctx.db.insert("member", { createdAt: 0, organizationId: "org-a", role: "member", userId: ownerId });
            await ctx.db.insert("member", { createdAt: 0, organizationId: "org-b", role: "member", userId: ownerId });
            await ctx.db.insert("organizationPolicies", {
                document: JSON.stringify({ permissionCap: "auto", schemaVersion: 1 }),
                organizationId: "org-a",
                revision: 1,
                schemaVersion: 1,
                updatedAt: Date.now(),
            });
            await ctx.db.patch("threads", threadId, { organizationId: "org-a" });
        });
        activeOrganization.current = { id: "org-b", name: "Other", role: "member", slug: null };

        const result = (await fork(threadId)) as { threadId: string };

        expect(await fieldOf(result.threadId, "organizationId")).toBe("org-a");
    });

    it("files the fork under the source chat's team", async () => {
        const { threadId } = await started();

        await run(async (ctx) => {
            await ctx.db.insert("teamMember", { createdAt: 0, teamId: "team-1", userId: ownerId });
            await ctx.db.patch("threads", threadId, { teamId: "team-1" });
        });

        const result = (await fork(threadId)) as { threadId: string };

        expect(await fieldOf(result.threadId, "teamId")).toBe("team-1");
    });

    it("refuses to fork a team's chat for an owner who has left the team, creating no chat and queuing no start", async () => {
        const { threadId } = await started();

        await run(async (ctx) => {
            await ctx.db.patch("threads", threadId, { teamId: "team-1" });
        });

        const threadsBefore = await rows("threads");

        await expect(fork(threadId)).rejects.toThrow("no longer a member");
        expect(await rows("threads")).toHaveLength(threadsBefore.length);
        expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
        expect(await rows("acpSessions")).toHaveLength(1);
    });

    it("leaves a fork of an unteamed chat unteamed", async () => {
        const { threadId } = await started();
        const result = (await fork(threadId)) as { threadId: string };

        expect(await fieldOf(threadId, "teamId")).toBeUndefined();
        expect(await fieldOf(result.threadId, "teamId")).toBeUndefined();
    });

    it("refuses a chat of an organization the caller is not in now, and one whose cap no longer allows an agent on a computer, whichever organization is active", async () => {
        const { threadId } = await started();

        await run(async (ctx) => {
            await ctx.db.patch("threads", threadId, { organizationId: "org-a" });
        });
        // No longer a member of the chat's organization, in a space of their own.
        activeOrganization.current = { id: "org-b", name: "Other", role: "member", slug: null };
        await expect(fork(threadId, "fork-gone")).rejects.toMatchObject({
            code: "FORBIDDEN",
            message:
                "You are no longer a member of the organization this was created in, so it has been stopped. Create it again in your personal space to keep it running.",
        });

        // A member again, but the organization's cap is below `auto`.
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
        activeOrganization.current = null;
        await expect(fork(threadId, "fork-capped")).rejects.toThrow("Your organization does not allow agents on your computer.");
        expect(await rows("acpSessions")).toHaveLength(1);
    });

    it("forks an unrestricted chat for its owner whatever space they have active", async () => {
        const { threadId } = await started();

        await run(async (ctx) => {
            await ctx.db.insert("member", { createdAt: 0, organizationId: "org-b", role: "member", userId: ownerId });
        });
        activeOrganization.current = { id: "org-b", name: "Other", role: "member", slug: null };

        const result = (await fork(threadId)) as { started: boolean; threadId: string };

        expect(result.started).toBe(true);
        expect(await fieldOf(result.threadId, "organizationId")).toBeUndefined();
    });

    it("treats an id reused for another chat as another fork, and still replays it for the same chat", async () => {
        const { threadId } = await started();
        const otherDevice = await pairedDevice(ownerId);
        const second = (await as(ownerId).mutation(
            remote.startHostSession as never,
            { agentKey: "claude", clientId: "tap-src-2", deviceId: otherDevice.deviceId, folderId: "f1" } as never,
        )) as {
            threadId: string;
        };
        const [secondSession] = await rows("acpSessions", { threadId: second.threadId });

        await run(async (ctx) => {
            await ctx.db.patch("acpSessions", secondSession!._id, { capabilities: FORKABLE, nativeSessionId: "native-2", status: "idle" });
        });

        const first = (await fork(threadId, "same-tap")) as { started: boolean; threadId: string };
        const other = (await fork(second.threadId, "same-tap")) as { started: boolean; threadId: string };
        const again = (await fork(threadId, "same-tap")) as { started: boolean; threadId: string };

        expect(other.started).toBe(true);
        expect(other.threadId).not.toBe(first.threadId);
        expect(again).toEqual({ started: false, threadId: first.threadId });
        expect(await rows("threadRelationships", { threadId: other.threadId })).toMatchObject([{ parentThreadId: second.threadId }]);
    });

    it.each([
        ["forked", { forked: true }, 1],
        ["not forked by an agent that cannot", { forked: false, reason: "fork_unsupported" }, 0],
        ["not forked, the agent failing", { forked: false, reason: "fork_failed" }, 0],
    ])("keeps the link to the source only when the agent reports the session %s", async (_name, reported, links) => {
        const { device, threadId } = await started();
        const result = (await fork(threadId)) as { threadId: string };
        const [opening] = await rows("acpSessions", { threadId: result.threadId });

        await run(
            async (ctx) =>
                await ctx.runMutation(applyHostEvents, {
                    deviceId: device.deviceId,
                    events: [{ ...SESSION_OPEN, fork: reported }],
                    sessionId: opening?.hostSessionId as string,
                }),
        );

        expect(await rows("threadRelationships", { threadId: result.threadId })).toHaveLength(links);
    });

    /** The messages of a chat in reading order: what the person sees, as text. */
    const textOf = async (threadId: string): Promise<string[]> => {
        const found = await rows("messages", { threadId });

        return found.toSorted((a, b) => (a.order as number) - (b.order as number)).map((message) => (message.message as { content: string }).content);
    };

    const rowsWithDividers = async (threadId: string) => {
        const found = await rows("messages", { threadId });

        return found.filter((message) => agentSwitchOf(message as never) !== undefined);
    };

    const say = async (threadId: string, rowsToAdd: [string, string, number][]) => {
        // One transaction each: a long chat in one would meet the harness's limit on trigger recursion.
        for (const [content, status, order] of rowsToAdd) {
            await run(async (ctx) => {
                await ctx.db.insert("messages", {
                    message: { content, role: order % 2 === 0 ? "user" : "assistant" },
                    order,
                    status,
                    stepOrder: 0,
                    threadId,
                    tool: false,
                    userId: ownerId,
                });
            });
        }
    };

    it("forks a branched chat along its displayed path, with the abandoned replies left behind", async () => {
        const { threadId } = await started();
        const ids: string[] = [];

        // u0 → a1 → u2 → a3 is the displayed path; 120 sibling replies to u0 were abandoned.
        await run(async (ctx) => {
            const add = async (content: string, role: string, order: number, stepOrder: number, extra: Row = {}) =>
                await ctx.db.insert("messages", {
                    message: { content, role },
                    order,
                    status: "success",
                    stepOrder,
                    threadId,
                    tool: false,
                    userId: ownerId,
                    ...extra,
                });

            ids.push(
                await add("question", "user", 0, 0),
                await add("answer", "assistant", 1, 0),
                await add("follow up", "user", 2, 0),
                await add("final", "assistant", 3, 0),
            );

            for (let index = 0; index < 120; index += 1) {
                await add(`abandoned ${index}`, "assistant", 1, index + 1, { parentMessageId: ids[0] });
            }

            // The follow-up names its parent: by storage order it would hang under the last abandoned reply.
            await ctx.db.patch("messages", ids[2] as never, { parentMessageId: ids[1] });
            await ctx.db.patch("threads", threadId, { activeLeafMessageId: ids[3] });
        });

        const result = (await fork(threadId)) as { started: boolean; threadId: string };

        expect(result.started).toBe(true);
        expect(await textOf(result.threadId)).toEqual(["question", "answer", "follow up", "final"]);
    });

    it("forks a chat longer than one scan page, copying every row in order", async () => {
        const { threadId } = await started();
        const expected: string[] = [];
        const turns: [string, string, number][] = [];

        // 460 rows: the scan for the last settled message and the fork end each take three pages of 200, the copy 46 batches of 10.
        for (let order = 0; order < 460; order += 1) {
            const text = `${order % 2 === 0 ? "question" : "answer"} ${order}`;

            expected.push(text);
            turns.push([text, "success", order]);
        }

        await say(threadId, turns);

        const result = (await fork(threadId)) as { started: boolean; threadId: string };

        expect(result.started).toBe(true);
        expect(await textOf(result.threadId)).toEqual(expected);
    });

    it("forks an unbranched settled chat of more than 1,024 rows whole, tool rows included and an unsettled row left out", async () => {
        const { threadId } = await started();
        const expected: string[] = [];

        // 1,100 settled rows and one failed row among them. Every fiftieth row is a tool row, so both sides of the (status, tool) merge the list
        // used to make hold rows, and the non-tool side holds more than 1,024: its read bound cut the copy there with no error.
        for (let order = 0; order < 1101; order += 1) {
            const failed = order === 500;
            const text = `${order % 2 === 0 ? "question" : "answer"} ${order}`;

            if (!failed) {
                expected.push(text);
            }

            await run(
                async (ctx) =>
                    await ctx.db.insert("messages", {
                        message: { content: text, role: order % 2 === 0 ? "user" : "assistant" },
                        order,
                        status: failed ? "failed" : "success",
                        stepOrder: 0,
                        threadId,
                        tool: order % 50 === 3,
                        userId: ownerId,
                    }),
            );
        }

        const result = (await fork(threadId)) as { started: boolean; threadId: string };

        expect(result.started).toBe(true);

        const copied = await textOf(result.threadId);

        expect(copied).toHaveLength(1100);
        expect(copied).toEqual(expected);
    });

    it("forks a long branched chat whose stored leaf is gone, along the displayed path and none of the abandoned side", async () => {
        const { threadId } = await started();
        const expected: string[] = [];
        let deletedLeaf = "";

        // An abandoned first prompt with 30 turns, then the edited first prompt (a top-level sibling, so the latest) with 110 turns,
        // which are 220 rows: more than one page of the scan and the fork end. The stored leaf points at a row that was deleted.
        const put = async (text: string, role: string, order: number, stepOrder: number, extra: Row = {}) =>
            await run(
                async (ctx) =>
                    await ctx.db.insert("messages", {
                        message: { content: text, role },
                        order,
                        status: "success",
                        stepOrder,
                        threadId,
                        tool: false,
                        userId: ownerId,
                        ...extra,
                    }),
            );

        // Each row has an `order` of its own, which is what `textOf` sorts by.
        let order = 0;

        for (let turn = 0; turn < 30; turn += 1) {
            await put(`abandoned question ${turn}`, "user", order, 0);
            await put(`abandoned answer ${turn}`, "assistant", order + 1, 0);
            order += 2;
        }

        await put("edited question", "user", order, 0, { parentMessageId: "root" });
        await put("edited answer", "assistant", order + 1, 0);
        expected.push("edited question", "edited answer");
        order += 2;

        for (let turn = 1; turn < 110; turn += 1) {
            await put(`question ${turn}`, "user", order, 0);
            await put(`answer ${turn}`, "assistant", order + 1, 0);
            expected.push(`question ${turn}`, `answer ${turn}`);
            order += 2;
        }

        deletedLeaf = await put("gone", "assistant", order, 0);
        await run(async (ctx) => {
            await ctx.db.delete("messages", deletedLeaf as never);
            await ctx.db.patch("threads", threadId, { activeLeafMessageId: deletedLeaf });
        });

        const result = (await fork(threadId)) as { started: boolean; threadId: string };

        expect(result.started).toBe(true);
        expect(await textOf(result.threadId)).toEqual(expected);
    });

    it("refuses a chat whose gone stored leaf is deeper than the leaf descent reaches, with the too-long error, and copies nothing", async () => {
        const { threadId } = await started();
        let deletedLeaf = "";

        await say(threadId, [
            ["q1", "success", 0],
            ["a1", "success", 1],
            ["q2", "success", 2],
            ["a2", "success", 3],
            ["q3", "success", 4],
            ["a3", "success", 5],
        ]);
        await run(async (ctx) => {
            deletedLeaf = await ctx.db.insert("messages", {
                message: { content: "gone", role: "assistant" },
                order: 6,
                status: "success",
                stepOrder: 0,
                threadId,
                tool: false,
                userId: ownerId,
            });
            await ctx.db.delete("messages", deletedLeaf as never);
            await ctx.db.patch("threads", threadId, { activeLeafMessageId: deletedLeaf });
        });
        // Found from the top, the six rows take more steps than this ceiling: the whole tree is not loaded to answer instead.
        leafBounds.maxSteps = 2;

        try {
            await expect(fork(threadId, "too-deep")).rejects.toMatchObject({
                code: "PAYLOAD_TOO_LARGE",
                message: expect.stringContaining("too long to be forked or copied"),
            });
            expect(await rows("acpSessions")).toHaveLength(1);
            expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
            expect(await rows("threads", { createdBy: ownerId })).toHaveLength(1);
            expect(await rows("threadRelationships", { parentThreadId: threadId })).toHaveLength(0);

            // The same chat under the real ceiling forks, so the refusal came from the ceiling and not the chat.
            delete leafBounds.maxSteps;

            const result = (await fork(threadId, "deep-enough")) as { started: boolean; threadId: string };

            expect(result.started).toBe(true);
            expect(await textOf(result.threadId)).toEqual(["q1", "a1", "q2", "a2", "q3", "a3"]);
        } finally {
            delete leafBounds.maxSteps;
        }
    });

    describe("the byte budget of the leaf descent", () => {
        // Near the 2 MB row maximum: a few of them read in one query pass the 16 MiB the descent may spend, far before its step ceiling.
        const BIG = "x".repeat(1_900_000);

        const sayWith = async (threadId: string, count: number, content: string) => {
            const ids: string[] = [];

            for (let order = 0; order < count; order += 1) {
                await run(async (ctx) => {
                    ids.push(
                        await ctx.db.insert("messages", {
                            message: { content, role: order % 2 === 0 ? "user" : "assistant" },
                            order,
                            status: "success",
                            stepOrder: 0,
                            threadId,
                            tool: false,
                            userId: ownerId,
                        }),
                    );
                });
            }

            return ids;
        };

        // The stored leaf points at a row that was deleted, so the descent is found from the top of the chat.
        const withGoneLeaf = async (threadId: string, count: number) => {
            let gone = "";

            await run(async (ctx) => {
                gone = await ctx.db.insert("messages", {
                    message: { content: "gone", role: "assistant" },
                    order: count,
                    status: "success",
                    stepOrder: 0,
                    threadId,
                    tool: false,
                    userId: ownerId,
                });
                await ctx.db.delete("messages", gone as never);
                await ctx.db.patch("threads", threadId, { activeLeafMessageId: gone });
            });
        };

        const tooLong = () => {
            return { code: "PAYLOAD_TOO_LARGE", message: expect.stringContaining("too long to be forked or copied") };
        };

        // The history copy, probed: `probe.sessions` gets one entry each time `cloneThread` starts, so a refusal that came before the copy
        // is told from one that came after it, where the failed fork's cleanup also leaves no copied row behind.
        const withCopyProbe = async (work: (probe: { queued: number[]; sessions: number[] }) => Promise<void>) => {
            const probe = { fail: false, queued: [] as number[], sessions: [] as number[] };

            probeCopy(probe);

            try {
                await work(probe);
            } finally {
                registerModule(registry, "agent_messages", agentMessages);
            }
        };

        const expectNothingCopied = async (threadId: string, probe: { sessions: number[] }) => {
            // The copy never started: not made and taken back, which would leave the rows below empty as well.
            expect(probe.sessions).toHaveLength(0);
            expect(await rows("acpSessions")).toHaveLength(1);
            expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
            expect(await rows("threads", { createdBy: ownerId })).toHaveLength(1);
            expect(await rows("threadRelationships", { parentThreadId: threadId })).toHaveLength(0);

            const everyMessage = await rows("messages");

            expect(everyMessage.filter((message) => message.threadId !== threadId)).toHaveLength(0);
        };

        it("refuses a chat whose gone stored leaf is found through rows that together pass the budget, and copies nothing", async () => {
            const { threadId } = await started();

            // 12 rows of 1.9 MB, about 22 MiB read one by one on the way down from the top: more than the 16 MiB budget.
            await sayWith(threadId, 12, BIG);
            await withGoneLeaf(threadId, 12);
            await withCopyProbe(async (probe) => {
                await expect(fork(threadId, "too-big")).rejects.toMatchObject(tooLong());
                await expectNothingCopied(threadId, probe);
            });
        });

        it("refuses a stale stored leaf with large rows below it the same way", async () => {
            const { threadId } = await started();
            const ids = await sayWith(threadId, 12, BIG);

            // The stored leaf exists but is the first row, not the newest: the descent goes down eleven large rows to the displayed one.
            await run(async (ctx) => {
                await ctx.db.patch("threads", threadId, { activeLeafMessageId: ids[0] });
            });
            await withCopyProbe(async (probe) => {
                await expect(fork(threadId, "too-big")).rejects.toMatchObject(tooLong());
                await expectNothingCopied(threadId, probe);
            });
        });

        it("refuses a chat that switched to another branch after the fork began with the conflict, not the size error of descending it", async () => {
            const { threadId } = await started();
            const ids = await sayWith(threadId, 12, "row");
            let switched = false;

            // The chat moves to another branch between the settled read and the fork-end check, onto the first row: descending from there takes
            // eleven steps, past the ceiling set below, which would answer the size error before the branch was compared.
            registry.set(
                "agent_branches:settledPage",
                internalQuery
                    .input({ fromMessageId: v.optional(v.id("messages")), pageSize: v.optional(v.number()), threadId: v.id("threads") })
                    .output(v.any())
                    .query(async ({ args }) => {
                        const settled = await run(async (inner) => await inner.runQuery(agentBranches.settledPage, args));

                        if (!switched) {
                            switched = true;
                            await run(async (ctx) => {
                                await ctx.db.patch("threads", threadId, { activeLeafMessageId: ids[0] });
                            });
                        }

                        return settled;
                    }),
            );
            leafBounds.maxSteps = 2;

            try {
                await withCopyProbe(async (probe) => {
                    await expect(fork(threadId, "branch-switch")).rejects.toMatchObject({
                        code: "CONFLICT",
                        message: expect.stringContaining("switched branch"),
                    });
                    await expectNothingCopied(threadId, probe);
                });
            } finally {
                delete leafBounds.maxSteps;
                registerModule(registry, "agent_branches", agentBranches);
            }
        });

        it("refuses a settled message followed by many large failed rows with the typed error, without reading the whole tail", async () => {
            const { threadId } = await started();

            await say(threadId, [
                ["asked", "success", 0],
                ["answered", "success", 1],
            ]);

            const [answered] = (await rows("messages", { order: 1, threadId })) as { _id: string }[];

            // 19 failed rows of 1.9 MB after the settled reply, about 34 MiB: a read of the whole tail passes the 32 MiB a transaction may read.
            for (let order = 2; order < 21; order += 1) {
                await run(async (ctx) => {
                    await ctx.db.insert("messages", {
                        message: { content: BIG, role: "assistant" },
                        order,
                        status: "failed",
                        stepOrder: 0,
                        threadId,
                        tool: false,
                        userId: ownerId,
                    });
                });
            }

            // One query, as the fork makes it: the unmetered tail read passes the transaction's read limit (`TRANSACTION_LIMIT_EXCEEDED`),
            // the metered one stops at its budget and answers the typed error.
            await expect(
                run(async (ctx) => await ctx.runQuery(remote.forkEndsPath as never, { endId: answered!._id, threadId } as never)),
            ).rejects.toMatchObject(tooLong());
        });

        it("still passes a short tail of agent-switch dividers after the settled message", async () => {
            const { threadId } = await started();

            await say(threadId, [
                ["asked", "success", 0],
                ["answered", "success", 1],
            ]);

            const [answered] = (await rows("messages", { order: 1, threadId })) as { _id: string }[];
            const divider = agentSwitchRowContent({
                from: { kind: "model", model: "a" },
                mode: "full",
                startMessageId: "m1",
                to: { kind: "model", model: "b" },
            });

            await run(async (ctx) => {
                await ctx.db.insert("messages", { ...divider, order: 2, status: "success", stepOrder: 0, threadId, tool: false, userId: ownerId });
            });

            await expect(run(async (ctx) => await ctx.runQuery(remote.forkEndsPath as never, { endId: answered!._id, threadId } as never))).resolves.toBe("ok");
        });

        it("forks the same chat with the same leaf when its rows fit the budget", async () => {
            const { threadId } = await started();
            const content = Array.from({ length: 12 }, (_, order) => `row ${order}`);

            await say(
                threadId,
                content.map((text, order) => [text, "success", order]),
            );
            await withGoneLeaf(threadId, 12);

            const result = (await fork(threadId, "fits")) as { started: boolean; threadId: string };

            expect(result.started).toBe(true);
            expect(await textOf(result.threadId)).toEqual(content);
        });
    });

    it("leaves the owner's typed mark on the source's prompt, not on its copy", async () => {
        const { threadId } = await started();

        await say(threadId, [
            ["first question", "success", 0],
            ["first answer", "success", 1],
        ]);

        const [prompt] = await rows("messages", { order: 0, threadId });

        await run(async (ctx) => await ctx.db.patch("messages", prompt?._id as never, { typedHere: true }));

        const result = (await fork(threadId)) as { threadId: string };
        const [copy] = await rows("messages", { order: 0, threadId: result.threadId });

        expect(copy).toMatchObject({ copiedFromMessageId: prompt?._id });
        expect(copy).not.toHaveProperty("typedHere");
    });

    it("copies the source chat's settled messages into the new chat, in order", async () => {
        const { threadId } = await started();

        await say(threadId, [
            ["first question", "success", 0],
            ["first answer", "success", 1],
            ["second question", "success", 2],
            ["second answer", "success", 3],
        ]);

        const result = (await fork(threadId)) as { started: boolean; threadId: string };

        expect(await textOf(result.threadId)).toEqual(["first question", "first answer", "second question", "second answer"]);
        // The source is as it was.
        expect(await textOf(threadId)).toEqual(["first question", "first answer", "second question", "second answer"]);
    });

    it("refuses a source whose newest message is not the last one copied, though no reply is live, and copies nothing", async () => {
        const { threadId } = await started();

        await say(threadId, [
            ["asked", "success", 0],
            ["answered", "success", 1],
            ["asked again", "success", 2],
            ["half an answer", "pending", 3],
        ]);
        await expect(fork(threadId)).rejects.toThrow("cannot be forked yet");
        expect(await rows("acpSessions")).toHaveLength(1);
        expect(await rows("threads", { createdBy: ownerId })).toHaveLength(1);
    });

    describe("a newest reply that did not finish", () => {
        // The fork's last message, read raw.
        const lastOf = async (forkId: string) => {
            const copies = await rows("messages", { threadId: forkId });

            return copies.toSorted((a, b) => (b.order as number) - (a.order as number)).at(0);
        };

        it("copies a failed newest reply as the fork's last message, still failed", async () => {
            const { threadId } = await started();

            // An older failed reply, mid-history, is left out as before: only the chat's newest reply may be copied failed.
            await say(threadId, [
                ["asked", "success", 0],
                ["older failed answer", "failed", 1],
                ["asked again", "success", 2],
                ["half an answer", "failed", 3],
            ]);

            const [failed] = await rows("messages", { order: 3, threadId });
            const result = (await fork(threadId)) as { started: boolean; threadId: string };

            expect(result.started).toBe(true);
            expect(await textOf(result.threadId)).toEqual(["asked", "asked again", "half an answer"]);
            expect(await lastOf(result.threadId)).toMatchObject({ copiedFromMessageId: failed!._id, status: "failed" });
            expect(await rows("messages", { status: "failed", threadId: result.threadId })).toHaveLength(1);
            // The source is as it was.
            expect(await rows("messages", { status: "failed", threadId })).toHaveLength(2);
        });

        it("copies an interrupted newest reply as the fork's last message, with the error it was saved with", async () => {
            const { threadId } = await started();

            await say(threadId, [["asked", "success", 0]]);
            await run(async (ctx) => {
                await ctx.db.insert("messages", {
                    error: "The turn was interrupted when the app restarted. Anything the agent started in the background was stopped with it.",
                    message: { content: [{ text: "partial", type: "text" }], role: "assistant" },
                    order: 1,
                    status: "failed",
                    stepOrder: 0,
                    threadId,
                    tool: false,
                    userId: ownerId,
                });
            });

            const [interrupted] = await rows("messages", { order: 1, threadId });
            const result = (await fork(threadId)) as { started: boolean; threadId: string };

            expect(result.started).toBe(true);
            expect(await lastOf(result.threadId)).toMatchObject({
                copiedFromMessageId: interrupted!._id,
                error: interrupted!.error,
                status: "failed",
            });
        });

        it("copies a failed newest reply of a branched chat along the displayed path", async () => {
            const { threadId } = await started();

            await run(async (ctx) => {
                const add = async (content: string, role: string, order: number, status: string, extra: Row = {}) =>
                    await ctx.db.insert("messages", {
                        message: { content, role },
                        order,
                        status,
                        stepOrder: 0,
                        threadId,
                        tool: false,
                        userId: ownerId,
                        ...extra,
                    });
                const question = await add("question", "user", 0, "success");
                // Its parent is named: beside "abandoned", made in the same millisecond, storage order would be decided by their ids.
                const answer = await add("answer", "assistant", 1, "success", { parentMessageId: question });
                const followUp = await add("follow up", "user", 2, "success", { parentMessageId: answer });
                const failedReply = await add("cut short", "assistant", 3, "failed", { parentMessageId: followUp });

                await add("abandoned", "assistant", 1, "success", { parentMessageId: question });
                await ctx.db.patch("threads", threadId, { activeLeafMessageId: failedReply });
            });

            const result = (await fork(threadId)) as { started: boolean; threadId: string };

            expect(await textOf(result.threadId)).toEqual(["question", "answer", "follow up", "cut short"]);
            expect(await lastOf(result.threadId)).toMatchObject({ status: "failed" });
        });

        it("refuses a failed newest reply that holds a tool call, and a reply being written after a later question", async () => {
            const { threadId } = await started();

            await say(threadId, [["asked", "success", 0]]);
            await run(async (ctx) => {
                await ctx.db.insert("messages", {
                    message: { content: [{ input: {}, toolCallId: "c1", toolName: "x", type: "tool-call" }], role: "assistant" },
                    order: 1,
                    status: "failed",
                    stepOrder: 0,
                    threadId,
                    tool: false,
                    userId: ownerId,
                });
            });
            await expect(fork(threadId)).rejects.toThrow("last reply did not finish");

            // The failed reply is then mid-history and left out as before; a reply being written after the next question is still refused.
            await say(threadId, [
                ["asked once more", "success", 2],
                ["being written", "pending", 3],
            ]);
            await expect(fork(threadId, "fork-2")).rejects.toThrow("cannot be forked yet");
        });

        it("still leaves out a reply that is being written, whatever came before it", async () => {
            const { threadId } = await started();

            await say(threadId, [
                ["asked", "success", 0],
                ["half an answer", "pending", 1],
            ]);
            await expect(fork(threadId)).rejects.toThrow("cannot be forked yet");
            expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
        });

        it("forks a finished newest reply as before", async () => {
            const { threadId } = await started();

            await say(threadId, [
                ["asked", "success", 0],
                ["answered", "success", 1],
            ]);

            const result = (await fork(threadId)) as { started: boolean; threadId: string };

            expect(await textOf(result.threadId)).toEqual(["asked", "answered"]);
            expect(await rows("messages", { status: "failed", threadId: result.threadId })).toHaveLength(0);
        });
    });

    it("refuses a trashed source, and starts nothing", async () => {
        const { threadId } = await started();

        await say(threadId, [["asked", "success", 0]]);
        await run(async (ctx) => {
            await ctx.db.patch("threads", threadId, { deleted: true });
        });
        await expect(fork(threadId)).rejects.toThrow("Chat not found");
        expect(await rows("acpSessions")).toHaveLength(1);
        expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
    });

    it("does not copy the history again for a retry of the same fork", async () => {
        const { threadId } = await started();

        await say(threadId, [["asked", "success", 0]]);

        const first = (await fork(threadId, "again")) as { threadId: string };
        const retry = (await fork(threadId, "again")) as { started: boolean; threadId: string };

        expect(retry).toEqual({ started: false, threadId: first.threadId });
        expect(await textOf(first.threadId)).toEqual(["asked"]);
    });

    it("carries what the source session was handed over, and nothing when it was handed nothing", async () => {
        const { threadId } = await started();
        const [source] = await rows("acpSessions", { threadId });

        const clean = (await fork(threadId, "clean")) as { threadId: string };

        const [cleanSession] = await rows("acpSessions", { threadId: clean.threadId });

        expect(cleanSession?.taintedBy).toBeUndefined();

        await run(async (ctx) => {
            await ctx.db.patch("acpSessions", source!._id, { taintedBy: ["web", "mcp"] });
        });

        const warned = (await fork(threadId, "warned")) as { threadId: string };

        const [warnedSession] = await rows("acpSessions", { threadId: warned.threadId });
        const [sourceSession] = await rows("acpSessions", { threadId });

        expect(warnedSession?.taintedBy).toEqual(["web", "mcp"]);
        // The source's own is untouched.
        expect(sourceSession?.taintedBy).toEqual(["web", "mcp"]);
    });

    it("marks the new chat as the source is marked for a context reset and a handed-over conversation", async () => {
        const { threadId } = await started();

        await run(async (ctx) => {
            await ctx.db.patch("threads", threadId, { hasContextReset: true, hasHandoff: true });
        });

        const result = (await fork(threadId)) as { threadId: string };

        expect(await fieldOf(result.threadId, "hasHandoff")).toBe(true);
        expect(await fieldOf(result.threadId, "hasContextReset")).toBe(true);
    });

    it("does not let a start and a fork replay each other's id", async () => {
        const { device, threadId } = await started();
        const ordinary = (await as(ownerId).mutation(
            remote.startHostSession as never,
            {
                agentKey: "claude",
                clientId: `fork:${threadId}:shared`,
                deviceId: device.deviceId,
                folderId: "f1",
            } as never,
        )) as { started: boolean; threadId: string };

        // A start that happens to carry the id a fork once prefixed itself with is not the fork's.
        const forked = (await fork(threadId, "shared")) as { started: boolean; threadId: string };

        expect(ordinary.started).toBe(true);
        expect(forked.started).toBe(true);
        expect(forked.threadId).not.toBe(ordinary.threadId);
        expect(await rows("threadRelationships", { threadId: forked.threadId })).toHaveLength(1);
    });

    it("answers a retry with the fork it made even after the source's session changed", async () => {
        const { threadId } = await started();
        const first = (await fork(threadId, "kept")) as { started: boolean; threadId: string };
        const [source] = await rows("acpSessions", { threadId });

        // The source's agent no longer forks: a new fork would be refused.
        await run(async (ctx) => {
            await ctx.db.patch("acpSessions", source!._id, { capabilities: report({ reason: "not_offered", supported: false }) });
        });
        await expect(fork(threadId, "new")).rejects.toMatchObject({ code: "BAD_REQUEST", message: "This agent cannot fork a session." });

        expect(await fork(threadId, "kept")).toEqual({ started: false, threadId: first.threadId });
    });

    it("gives the fork the source's worker policy: its restricted sources and its hourly dispatch cap", async () => {
        const { threadId } = await started();
        const workerPolicy = { allowedSources: ["user", "lead"], hostDispatch: "ask", maxDispatchesPerHour: 3 };

        await run(async (ctx) => {
            await ctx.db.patch("threads", threadId, { workerPolicy } as never);
        });

        const result = (await fork(threadId)) as { threadId: string };

        expect(await fieldOf(result.threadId, "workerPolicy")).toEqual(workerPolicy);
    });

    it("leaves a fork of a chat with no worker policy without one", async () => {
        const { threadId } = await started();
        const result = (await fork(threadId)) as { threadId: string };

        expect(await fieldOf(result.threadId, "workerPolicy")).toBeUndefined();
    });

    it("answers a retry of a finished fork after the source was deleted, and refuses another click", async () => {
        const { threadId } = await started();
        const first = (await fork(threadId, "lost-answer")) as { threadId: string };

        await run(async (ctx) => {
            await ctx.db.patch("threads", threadId, { deleted: true });
        });

        expect(await fork(threadId, "lost-answer")).toEqual({ started: false, threadId: first.threadId });
        await expect(fork(threadId, "another-click")).rejects.toThrow("Chat not found");
    });

    it("answers a retry of a finished fork after the source was locked, and refuses another click", async () => {
        const { threadId } = await started();
        const first = (await fork(threadId, "lost-answer")) as { threadId: string };

        await run(async (ctx) => {
            await ctx.db.patch("threads", threadId, { lockedAt: Date.now() });
        });

        expect(await fork(threadId, "lost-answer")).toEqual({ started: false, threadId: first.threadId });
        await expect(fork(threadId, "another-click")).rejects.toThrow("Unlock this chat to fork it.");
    });

    it("takes the link back for a failed fork reported after the new chat was deleted and restored", async () => {
        const { device, threadId } = await started();
        const result = (await fork(threadId)) as { threadId: string };
        const [opening] = await rows("acpSessions", { threadId: result.threadId });

        await run(async (ctx) => {
            // Deleting the chat ends its session; restoring it leaves the session ended.
            await ctx.db.patch("threads", result.threadId, { deleted: true });
            await ctx.db.patch("acpSessions", opening!._id, { status: "ended" });
            await ctx.db.patch("threads", result.threadId, { deleted: false });
        });
        await run(
            async (ctx) =>
                await ctx.runMutation(applyHostEvents, {
                    deviceId: device.deviceId,
                    events: [{ ...SESSION_OPEN, fork: { forked: false, reason: "fork_failed" } }],
                    sessionId: opening?.hostSessionId as string,
                }),
        );

        expect(await rows("threadRelationships", { threadId: result.threadId })).toHaveLength(0);
    });

    /**
     * The history copy, wrapped: what the new chat has when the copy runs (a session, a queued `acp_start`) is recorded, the copy can be made
     * to fail, and the real copy runs in between. Put back by the caller (`registerModule(registry, "agent_messages", agentMessages)`).
     */
    const probeCopy = (probe: {
        after?: () => Promise<void>;
        /** Runs between two copy batches (the copy then takes 10 rows a batch, as the fork does), so an edit lands with half the history copied. */
        between?: () => Promise<void>;
        during?: () => Promise<void>;
        fail: boolean;
        queued: number[];
        sessions: number[];
    }) => {
        registry.set(
            "agent_messages:cloneThread",
            internalAction
                .input({
                    copyUserIdForVectorSearch: v.optional(v.boolean()),
                    refuseTrashedSource: v.optional(v.boolean()),
                    sourceThreadId: v.id("threads"),
                    statuses: v.optional(v.array(v.string())),
                    targetThreadId: v.id("threads"),
                    upToAndIncludingMessageId: v.optional(v.id("messages")),
                })
                .output(v.number())
                .action(async ({ args }) => {
                    const childSessions = await rows("acpSessions", { threadId: args.targetThreadId });
                    const queuedStarts = await rows("deviceCalls", { toolName: "acp_start" });

                    probe.sessions.push(childSessions.length);
                    probe.queued.push(queuedStarts.length);
                    // Whatever changes while the history is being copied.
                    await probe.during?.();

                    if (probe.fail) {
                        throw new Error("copy failed");
                    }

                    // The real copy, as `cloneThread` does it: a branched source's path is paged once and copied in slices, any other by cursor.
                    let copied = 0;
                    const slicePage = async (fromMessageId?: string) =>
                        (await run(
                            async (inner) =>
                                await inner.runQuery(agentBranches.forkPathSlice, {
                                    fromMessageId,
                                    limit: 50,
                                    threadId: args.sourceThreadId,
                                    upToAndIncludingMessageId: args.upToAndIncludingMessageId,
                                } as never),
                        )) as { branched?: boolean; ids: string[]; next: null | string };
                    const first = await slicePage();

                    if (first.branched) {
                        const pathIds = [...first.ids];

                        for (let { next } = first; next !== null;) {
                            const page = await slicePage(next);

                            pathIds.push(...page.ids);
                            ({ next } = page);
                        }

                        for (let at = 0; at < pathIds.length; at += 50) {
                            const slice = pathIds.slice(at, at + 50);
                            const batch: { numCopied: number } = await run(
                                async (inner) =>
                                    await inner.runMutation(agentMessages.cloneMessageBatch, {
                                        ...args,
                                        paginationOpts: { cursor: null, numItems: slice.length },
                                        pathMessageIds: slice,
                                    } as never),
                            );

                            copied += batch.numCopied;
                        }
                    } else {
                        let cursor: string | null = null;

                        for (let guard = 0; guard < 5; guard += 1) {
                            const batch: { continueCursor: null | string; isDone: boolean; numCopied: number } = await run(
                                async (inner) =>
                                    await inner.runMutation(agentMessages.cloneMessageBatch, {
                                        ...args,
                                        paginationOpts: { cursor, numItems: probe.between ? 10 : 50 },
                                    } as never),
                            );

                            copied += batch.numCopied;
                            cursor = batch.continueCursor;

                            if (batch.isDone) {
                                break;
                            }

                            await probe.between?.();
                        }
                    }

                    // Whatever changes once the history is in the new chat, before its session is queued.
                    await probe.after?.();

                    return copied;
                }),
        );
    };

    it("copies the history before it queues the new chat's session, so a turn that starts at once finds the prompts in place", async () => {
        const { device, threadId } = await started();
        const probe = { fail: false, queued: [] as number[], sessions: [] as number[] };

        await say(threadId, [
            ["first question", "success", 0],
            ["first answer", "success", 1],
        ]);
        probeCopy(probe);

        try {
            const result = (await fork(threadId)) as { threadId: string };

            // When the copy ran, the new chat had no session and no `acp_start` of its own was queued yet (the source's is the one).
            expect(probe.sessions).toEqual([0]);
            expect(probe.queued).toEqual([1]);
            // After the fork, the session is queued and the copied prompts are all there.
            expect(await rows("acpSessions", { threadId: result.threadId })).toHaveLength(1);
            expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(2);
            expect(await textOf(result.threadId)).toEqual(["first question", "first answer"]);

            // A turn arriving as soon as the session opens (its `session_open`) leaves the copied prompts as they are.
            const [opening] = await rows("acpSessions", { threadId: result.threadId });

            await run(
                async (ctx) =>
                    await ctx.runMutation(applyHostEvents, {
                        deviceId: device.deviceId,
                        events: [{ ...SESSION_OPEN, fork: { forked: true } }],
                        sessionId: opening?.hostSessionId as string,
                    }),
            );
            expect(await textOf(result.threadId)).toEqual(["first question", "first answer"]);
        } finally {
            registerModule(registry, "agent_messages", agentMessages);
        }
    });

    it("queues no session when the copy fails, takes the new chat back, and lets the same click fork again", async () => {
        const { threadId } = await started();
        const probe = { fail: true, queued: [] as number[], sessions: [] as number[] };

        await say(threadId, [["asked", "success", 0]]);
        probeCopy(probe);

        try {
            await expect(fork(threadId, "again")).rejects.toThrow("copy failed");

            expect(await rows("acpSessions")).toHaveLength(1);
            expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
            expect(await rows("threadRelationships", { parentThreadId: threadId })).toHaveLength(0);

            // The claim was given back: the same click, once the copy works, forks.
            probe.fail = false;

            const retry = (await fork(threadId, "again")) as { started: boolean; threadId: string };

            expect(retry.started).toBe(true);
            expect(await textOf(retry.threadId)).toEqual(["asked"]);
        } finally {
            registerModule(registry, "agent_messages", agentMessages);
        }
    });

    describe("what changes while the history is copied", () => {
        const refuses = async (
            change: () => Promise<void>,
            refusal: { code: string; message: string },
            shape: (threadId: string) => Promise<void> = async () => {},
            when: "after" | "between" | "during" = "during",
        ) => {
            const { threadId } = await started();
            const hook = { after: { after: change }, between: { between: change }, during: { during: change } }[when];
            const probe = { fail: false, queued: [] as number[], sessions: [] as number[], ...hook };

            await say(threadId, [["asked", "success", 0]]);
            await shape(threadId);
            probeCopy(probe);

            try {
                const error = await fork(threadId, "moving")
                    .then(() => null)
                    .catch((error_: unknown) => error_);

                // The exact refusal, so a success or another refusal cannot pass for it.
                expect(error).toMatchObject(refusal);
                // Nothing was queued for the new chat, it was taken back, and its link and claim with it.
                expect(await rows("acpSessions")).toHaveLength(1);
                expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
                expect(await rows("threadRelationships", { parentThreadId: threadId })).toHaveLength(0);
            } finally {
                registerModule(registry, "agent_messages", agentMessages);
            }
        };

        it("refuses a member whose membership was revoked meanwhile, and queues nothing", async () => {
            await run(async (ctx) => {
                await ctx.db.insert("member", { createdAt: 0, organizationId: "org-a", role: "member", userId: ownerId });
                await ctx.db.insert("organizationPolicies", {
                    document: JSON.stringify({ permissionCap: "auto", schemaVersion: 1 }),
                    organizationId: "org-a",
                    revision: 1,
                    schemaVersion: 1,
                    updatedAt: Date.now(),
                });
            });
            await refuses(
                async () => {
                    await run(async (ctx) => {
                        const { page } = await ctx.db.member.findMany({ where: { organizationId: "org-a", userId: ownerId } });

                        for (const found of page) {
                            await ctx.db.delete("member", found._id);
                        }
                    });
                },
                { code: "FORBIDDEN", message: LEFT_ORGANIZATION_MESSAGE },
                async (threadId) => {
                    await run(async (ctx) => {
                        await ctx.db.patch("threads", threadId, { organizationId: "org-a" });
                    });
                },
            );

            // The chat it refused to fork is as it was: no other chat was made from it.
            expect(await rows("threads", { createdBy: ownerId })).toHaveLength(1);
        });

        it("refuses a chat whose organization lowered its cap meanwhile", async () => {
            await run(async (ctx) => {
                await ctx.db.insert("member", { createdAt: 0, organizationId: "org-a", role: "member", userId: ownerId });
                await ctx.db.insert("organizationPolicies", {
                    document: JSON.stringify({ permissionCap: "auto", schemaVersion: 1 }),
                    organizationId: "org-a",
                    revision: 1,
                    schemaVersion: 1,
                    updatedAt: Date.now(),
                });
            });
            await refuses(
                async () => {
                    await run(async (ctx) => {
                        const { page } = await ctx.db.organizationPolicies.findMany({ where: { organizationId: "org-a" } });

                        await ctx.db.patch("organizationPolicies", page[0]!._id, { document: JSON.stringify({ permissionCap: "ask", schemaVersion: 1 }) });
                    });
                },
                { code: "FORBIDDEN", message: HOST_NOT_UNDER_AUTO },
                async (threadId) => {
                    await run(async (ctx) => {
                        await ctx.db.patch("threads", threadId, { organizationId: "org-a" });
                    });
                },
            );

            // The chat it refused to fork is as it was: no other chat was made from it.
            expect(await rows("threads", { createdBy: ownerId })).toHaveLength(1);
        });

        it("refuses a source locked after the copy", async () => {
            let source = "";

            await refuses(
                async () => {
                    await run(async (ctx) => {
                        await ctx.db.patch("threads", source, { lockedAt: Date.now() });
                    });
                },
                { code: "FORBIDDEN", message: "Unlock this chat to fork it." },
                async (threadId) => {
                    source = threadId;
                },
                // After the history is in the new chat: the copy itself refuses a locked source, so only the check made when the session is queued can catch this.
                "after",
            );

            // The chat it refused to fork is as it was: no other chat was made from it.
            expect(await rows("threads", { createdBy: ownerId })).toHaveLength(1);
        });

        // Twelve settled rows with the "asked" one `refuses` adds at order 0: more than one copy batch (10), so the edited reply is not the one the first batch ends on.
        const longHistory = async (threadId: string) => {
            await run(async (ctx) => {
                for (let order = 1; order <= 11; order += 1) {
                    await ctx.db.insert("messages", {
                        message: { content: `${order % 2 === 0 ? "question" : "answer"} ${String(order)}`, role: order % 2 === 0 ? "user" : "assistant" },
                        order,
                        status: "success",
                        stepOrder: 0,
                        threadId,
                        tool: false,
                        userId: ownerId,
                    });
                }
            });
        };
        const CHANGED = { code: "CONFLICT", message: "This chat changed while it was being forked. Fork it again once its reply has finished." };

        it.each([["during"], ["after"]] as const)(
            "refuses an OLDER reply edited in place %s the copy through the edit entry point, which keeps its id and so leaves the newest message and the leaf as they were",
            async (when) => {
                let source = "";

                await refuses(
                    async () => {
                        const [reply] = await rows("messages", { order: 1, threadId: source });

                        await run(async (ctx) => {
                            await agentBranches.editAssistantReplyHandler(ctx as never, {
                                messageId: reply!._id as string,
                                text: "an answer edited in place",
                                threadId: source as never,
                                userId: ownerId,
                            });
                        });
                    },
                    CHANGED,
                    async (threadId) => {
                        source = threadId;
                        await longHistory(threadId);
                    },
                    when,
                );
            },
        );

        it.each([["during"], ["after"]] as const)(
            "refuses the last settled reply rewritten in place %s the copy by a writer that does not move the edit count",
            async (when) => {
                let source = "";

                await refuses(
                    async () => {
                        const [reply] = await rows("messages", { order: 11, threadId: source });

                        await run(async (ctx) => {
                            await ctx.runMutation(agentMessages.updateMessage, {
                                messageId: reply!._id,
                                patch: { message: { content: "an answer rewritten in place", role: "assistant" } },
                            } as never);
                        });
                    },
                    CHANGED,
                    async (threadId) => {
                        source = threadId;
                        await longHistory(threadId);
                    },
                    when,
                );
            },
        );

        it.each([["during"], ["between"], ["after"]] as const)(
            "refuses an EARLIER copied message rewritten in place %s the copy by a writer that moves neither the edit count nor the last message",
            async (when) => {
                let source = "";

                await refuses(
                    async () => {
                        // Order 3 is neither the last settled message nor the one the first batch ends on.
                        const [early] = await rows("messages", { order: 3, threadId: source });

                        await run(async (ctx) => {
                            await ctx.runMutation(agentMessages.updateMessage, {
                                messageId: early!._id,
                                patch: { message: { content: "an earlier answer rewritten in place", role: "assistant" } },
                            } as never);
                        });
                    },
                    CHANGED,
                    async (threadId) => {
                        source = threadId;
                        await longHistory(threadId);
                    },
                    when,
                );
            },
        );

        it("refuses a new chat locked after the copy, and queues no session for it", async () => {
            let source = "";

            await refuses(
                async () => {
                    const made = await rows("threads", { createdBy: ownerId });
                    const child = made.find((candidate) => candidate._id !== source);

                    await run(async (ctx) => {
                        await ctx.db.patch("threads", child?._id as string, { lockedAt: Date.now() });
                    });
                },
                { code: "FORBIDDEN", message: "Unlock this chat to start an agent in it." },
                async (threadId) => {
                    source = threadId;
                },
                // After the history is in the new chat: the chat is visible by then, and the person can lock it before its session is queued.
                "after",
            );

            // `refuses` also checks that no `acp_start` was queued and no session or link was left; the locked new chat is taken back too.
            expect(await rows("threads", { createdBy: ownerId })).toHaveLength(1);
        });

        it("refuses an empty source trashed after the fork began, which has nothing to copy and so no copy to refuse it", async () => {
            const { threadId } = await started();
            const begun = (await run(
                async (ctx) => await ctx.runMutation(remote.beginHostFork, { clientId: "empty", threadId, userId: ownerId } as never),
            )) as {
                open: Record<string, unknown>;
                threadId: string;
            };

            await run(async (ctx) => {
                await ctx.db.patch("threads", threadId, { deleted: true });
            });
            // The session is queued last, by `openHostFork`: it reads the source again, and the trashed one refuses it.
            await expect(
                run(
                    async (ctx) =>
                        await ctx.runMutation(remote.openHostFork, {
                            ...begun.open,
                            clientId: "empty",
                            forkOfThreadId: threadId,
                            threadId: begun.threadId,
                            userId: ownerId,
                        } as never),
                ),
            ).rejects.toThrow("Chat not found");
            expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
        });
    });

    describe("a fork the agent could not make", () => {
        const open = async (device: { deviceId: string }, threadId: string, reported: Row) => {
            const [opening] = await rows("acpSessions", { threadId });

            await run(
                async (ctx) =>
                    await ctx.runMutation(applyHostEvents, {
                        deviceId: device.deviceId,
                        events: [{ ...SESSION_OPEN, fork: reported }],
                        sessionId: opening?.hostSessionId as string,
                    }),
            );
        };
        const dividersOf = async (threadId: string) => await rowsWithDividers(threadId);
        const handoffOf = async (threadId: string) => await run(async (ctx) => await pendingHandoffOf(ctx, (await ctx.db.get("threads", threadId)) as never));

        it("marks the copied history with a divider and carries a summary of it into the first turn", async () => {
            const { device, threadId } = await started();

            await say(threadId, [
                ["first question", "success", 0],
                ["first answer", "success", 1],
            ]);

            const result = (await fork(threadId)) as { threadId: string };

            await open(device, result.threadId, { forked: false, reason: "fork_unsupported" });

            const dividers = await dividersOf(result.threadId);
            const handoff = await handoffOf(result.threadId);

            expect(dividers).toHaveLength(1);
            expect(agentSwitchOf(dividers[0] as never)).toMatchObject({ mode: "portable" });
            // The divider is the newest row, after the copied history, and the first turn carries what came before.
            expect(handoff).toContain("first question");
            expect(handoff).toContain("first answer");
            expect(await fieldOf(result.threadId, "hasHandoff")).toBe(true);
        });

        it("leaves a copied failed last reply out of the summary it carries, as it is no turn of the conversation", async () => {
            const { device, threadId } = await started();

            await say(threadId, [
                ["first question", "success", 0],
                ["first answer", "success", 1],
                ["second question", "success", 2],
                ["cut short reply", "failed", 3],
            ]);

            const result = (await fork(threadId)) as { threadId: string };

            await open(device, result.threadId, { forked: false, reason: "fork_unsupported" });

            const handoff = await handoffOf(result.threadId);

            expect(handoff).toContain("second question");
            expect(handoff).not.toContain("cut short reply");
            expect(await textOf(result.threadId)).toContain("cut short reply");
        });

        it("reads a bounded part of a chat of images and files, and still marks the fork with a note that earlier turns are not included", async () => {
            const { device, threadId } = await started();

            await say(threadId, [["an old question", "success", 0]]);

            const result = (await fork(threadId)) as { threadId: string };
            // More rows with no text than the fallback reads, after the copied question: the walk has no text to reach the summary's limit.
            const mediaRows = (FORK_FALLBACK_MAX_PAGES + 1) * 100;

            // One transaction each: a long chat in one would meet the harness's limit on trigger recursion.
            for (let order = 1; order <= mediaRows; order += 1) {
                await run(async (ctx) => {
                    await ctx.db.insert("messages", {
                        message: { content: [{ image: "https://example.test/a.png", type: "image" }], role: order % 2 === 0 ? "user" : "assistant" },
                        order,
                        status: "success",
                        stepOrder: 0,
                        threadId: result.threadId,
                        tool: false,
                        userId: ownerId,
                    });
                });
            }

            await open(device, result.threadId, { forked: false, reason: "fork_unsupported" });

            const dividers = await dividersOf(result.threadId);
            const handoff = await handoffOf(result.threadId);

            // The report went through and the chat says it started fresh; what lay beyond the rows read is not carried, and the note says so.
            expect(dividers).toHaveLength(1);
            expect(await fieldOf(result.threadId, "hasHandoff")).toBe(true);

            const [opened] = await rows("acpSessions", { threadId: result.threadId });

            // The open report itself was kept: the session left its waiting state and carries the fallback mark.
            expect(opened?.awaitingForkResult).toBeUndefined();
            expect(opened?.forkFallbackAt).toBeDefined();
            expect(opened?.status).toBe("idle");
            expect(handoff).toContain("Earlier turns are not included.");
            expect(handoff).not.toContain("an old question");
        });

        // The divider is the newest row. Read it alone: a read of every row, or of the 20 `pendingHandoffOf` looks at, is more than a chat of 2 MB rows allows.
        const newestDividerOf = async (threadId: string) =>
            await run(async (ctx) => {
                const newest = await ctx.db.messages.findFirst({ orderBy: [{ order: "desc" }], where: { threadId } });

                return newest ? agentSwitchOf(newest as never) : undefined;
            });
        const storedHandoffOf = async (threadId: string) => {
            const divider = await newestDividerOf(threadId);

            return divider?.handoff ?? "";
        };

        // Rows with no text and an image of `chars` characters: they weigh `chars` stored bytes and give the summary nothing to stop the walk at.
        const addImageRows = async (threadId: string, count: number, chars: number) => {
            const image = `data:image/png;base64,${"A".repeat(chars)}`;

            // One transaction each: a long chat in one would meet the harness's limit on trigger recursion.
            for (let order = 1; order <= count; order += 1) {
                await run(async (ctx) => {
                    await ctx.db.insert("messages", {
                        message: { content: [{ image, type: "image" }], role: order % 2 === 0 ? "user" : "assistant" },
                        order,
                        status: "success",
                        stepOrder: 0,
                        threadId,
                        tool: false,
                        userId: ownerId,
                    });
                });
            }
        };

        it("commits the open report and writes the handoff for a chat of rows near the size maximum", async () => {
            const { device, threadId } = await started();

            await say(threadId, [["an old question", "success", 0]]);

            const result = (await fork(threadId)) as { threadId: string };

            // 18 rows of about 1.9 MB: 34 MB, past the 32 MiB a transaction may read, so five unmetered pages could not all be read.
            await addImageRows(result.threadId, 18, 1_900_000);
            await open(device, result.threadId, { forked: false, reason: "fork_unsupported" });

            const [opened] = await rows("acpSessions", { threadId: result.threadId });
            const handoff = await storedHandoffOf(result.threadId);

            expect(opened?.awaitingForkResult).toBeUndefined();
            expect(opened?.forkFallbackAt).toBeDefined();
            expect(opened?.status).toBe("idle");
            expect(await newestDividerOf(result.threadId)).toMatchObject({ mode: "portable" });
            expect(await fieldOf(result.threadId, "hasHandoff")).toBe(true);
            // The scan stopped on its byte budget, long before the question at the top of the chat.
            expect(handoff).toContain("Earlier turns are not included.");
            expect(handoff).not.toContain("an old question");
        });

        it("notes the earlier turns as left out when the byte budget stops the scan, and the older turn is not carried", async () => {
            const { device, threadId } = await started();

            await say(threadId, [["an old question", "success", 0]]);

            const result = (await fork(threadId)) as { threadId: string };

            // 6 rows of about 1.9 MB: 11 MB, over the 8 MiB the scan may read, though far fewer than a page of rows.
            await addImageRows(result.threadId, 6, 1_900_000);
            await open(device, result.threadId, { forked: false, reason: "fork_unsupported" });

            const handoff = await storedHandoffOf(result.threadId);

            expect(await newestDividerOf(result.threadId)).toMatchObject({ mode: "portable" });
            expect(handoff).toContain("Earlier turns are not included.");
            expect(handoff).not.toContain("an old question");
        });

        it("carries a small chat as before: the whole history is read and nothing is noted as left out", async () => {
            const { device, threadId } = await started();

            await say(threadId, [["an old question", "success", 0]]);

            const result = (await fork(threadId)) as { threadId: string };

            // A few small rows with no text after the question: far under the budget.
            await addImageRows(result.threadId, 3, 1000);
            await open(device, result.threadId, { forked: false, reason: "fork_unsupported" });

            const handoff = await storedHandoffOf(result.threadId);

            expect(await dividersOf(result.threadId)).toHaveLength(1);
            expect(await fieldOf(result.threadId, "hasHandoff")).toBe(true);
            expect(handoff).toContain("an old question");
            expect(handoff).not.toContain("Earlier turns are not included.");
        });

        it("marks it once when the report arrives twice", async () => {
            const { device, threadId } = await started();

            await say(threadId, [["asked", "success", 0]]);

            const result = (await fork(threadId)) as { threadId: string };

            await open(device, result.threadId, { forked: false, reason: "fork_failed" });
            await open(device, result.threadId, { forked: false, reason: "fork_failed" });
            expect(await dividersOf(result.threadId)).toHaveLength(1);
        });

        it("warns the fresh session like a takeover from another agent, keeping what the source carried, and signs its first turn with it", async () => {
            const { device, threadId } = await started();
            const [source] = await rows("acpSessions", { threadId });

            await run(async (ctx) => {
                await ctx.db.patch("acpSessions", source!._id, { taintedBy: ["mcp"] });
            });
            await say(threadId, [["asked", "success", 0]]);

            const result = (await fork(threadId, "warned")) as { threadId: string };

            await open(device, result.threadId, { forked: false, reason: "fork_unsupported" });

            const [opened] = await rows("acpSessions", { threadId: result.threadId });

            expect(opened?.taintedBy).toEqual(["web", "mcp", "device"]);
            // The same write ended the wait, and the source session's own mark is untouched.
            expect(opened?.forkFallbackAt).toBeDefined();
            const [sourceAfter] = await rows("acpSessions", { threadId });

            expect(sourceAfter?.taintedBy).toEqual(["mcp"]);

            expect(await outcomeOfSend(result.threadId)).toBe("sent");

            const [call] = (await rows("deviceCalls", { threadId: result.threadId, toolName: "acp_send" })) as Row[];

            expect(call?.taintedBy).toEqual(["web", "mcp", "device"]);
        });

        it("marks a fresh session that carried nothing with the takeover taint alone", async () => {
            const { device, threadId } = await started();

            await say(threadId, [["asked", "success", 0]]);

            const result = (await fork(threadId, "plain")) as { threadId: string };

            const [before] = await rows("acpSessions", { threadId: result.threadId });

            expect(before?.taintedBy).toBeUndefined();
            await open(device, result.threadId, { forked: false, reason: "fork_failed" });

            const [after] = await rows("acpSessions", { threadId: result.threadId });

            expect(after?.taintedBy).toEqual(["web", "device"]);
        });

        it("lets only the computer's window allow a clean fork's requests: an allow is neither offered nor queued, a decline still goes", async () => {
            const { device, threadId } = await started();

            await say(threadId, [["asked", "success", 0]]);

            const forked = (await fork(threadId, "clean")) as { threadId: string };

            await open(device, forked.threadId, { forked: true });

            const [session] = await rows("acpSessions", { threadId: forked.threadId });
            const [source] = await rows("acpSessions", { threadId });

            // The fork made a clean copy: no taint. The computer still treats a forked or restored start as one it cannot vouch for.
            expect(session?.taintedBy).toBeUndefined();
            expect(session).toMatchObject({ restored: true });
            expect(source?.restored).toBeUndefined();

            expect(await outcomeOfSend(forked.threadId)).toBe("sent");

            // The two starts have been carried out: they no longer count against the computer's three open commands.
            const starts = await rows("deviceCalls", { toolName: "acp_start" });

            for (const start of starts) {
                await run(async (ctx) => await ctx.db.patch("deviceCalls", start._id, { status: "completed" }));
            }

            const stream = await streamOf(forked.threadId);

            await addRequests(stream._id, ["r1", "r2"]);

            const pending = (await as(ownerId).query(remote.getHostPendingPermissions as never, { threadId: forked.threadId } as never)) as Row[];

            expect(pending).toHaveLength(2);

            for (const request of pending) {
                // Said as a restored session, not as one that received outside content.
                expect(request).toMatchObject({ restored: true });
                expect(request.tainted).toBeUndefined();
                expect(request.options.map((option: Row) => option.kind)).toEqual(["reject_once"]);
            }

            await expect(
                signedIn(harness, ownerId).mutation(
                    remote.answerHostPermission as never,
                    { optionId: "r1-allow_once", requestId: "r1", threadId: forked.threadId } as never,
                ),
            ).rejects.toThrow(ONLY_ON_THE_COMPUTER);
            expect(await rows("deviceCalls", { toolName: "acp_permission_answer" })).toHaveLength(0);

            await expect(
                signedIn(harness, ownerId).mutation(
                    remote.answerHostPermission as never,
                    { optionId: "r1-reject_once", requestId: "r1", threadId: forked.threadId } as never,
                ),
            ).resolves.toEqual({ sent: true });
            await expect(
                signedIn(harness, ownerId).mutation(
                    remote.answerHostPermission as never,
                    { decline: true, requestId: "r2", threadId: forked.threadId } as never,
                ),
            ).resolves.toEqual({ sent: true });
        });

        it("leaves a fork the agent made unmarked", async () => {
            const { device, threadId } = await started();

            await say(threadId, [["asked", "success", 0]]);

            const forked = (await fork(threadId, "real")) as { threadId: string };

            await open(device, forked.threadId, { forked: true });

            const [session] = await rows("acpSessions", { threadId: forked.threadId });

            expect(session?.taintedBy).toBeUndefined();
        });

        it("leaves a fallback with no history to hand over unmarked, as it has no divider or handoff", async () => {
            const { device, threadId } = await started();
            const empty = (await fork(threadId, "empty")) as { threadId: string };

            await open(device, empty.threadId, { forked: false, reason: "fork_unsupported" });
            expect(await dividersOf(empty.threadId)).toHaveLength(0);

            const [session] = await rows("acpSessions", { threadId: empty.threadId });

            expect(session?.taintedBy).toBeUndefined();
        });

        it("marks it once when the report arrives again after a prompt, though the newest row is then no divider", async () => {
            const { device, threadId } = await started();

            await say(threadId, [["asked", "success", 0]]);

            const result = (await fork(threadId)) as { threadId: string };

            await open(device, result.threadId, { forked: false, reason: "fork_failed" });
            // A prompt after the divider: the leaf is a plain message now, which the leaf check alone would take for an unmarked chat.
            await say(result.threadId, [["a later prompt", "success", 10]]);
            await open(device, result.threadId, { forked: false, reason: "fork_failed" });
            expect(await dividersOf(result.threadId)).toHaveLength(1);
        });

        it("takes no turn until the agent says whether it forked, and takes them once it has, whichever way", async () => {
            const { device, threadId } = await started();

            await say(threadId, [["asked", "success", 0]]);

            const result = (await fork(threadId)) as { threadId: string };

            // The prompt that arrives while the session is `starting` would be saved ahead of the divider and lose the summary.
            expect(await outcomeOfSend(result.threadId)).toBe("session_starting");

            // The page reads the session while it waits, and again after the fallback: the added marks do not break the read.
            const waiting = (await as(ownerId).query(getHostSession as never, { threadId: result.threadId } as never)) as Row;

            expect(waiting).toMatchObject({ status: "starting" });
            expect(waiting).not.toHaveProperty("awaitingForkResult");

            await open(device, result.threadId, { forked: false, reason: "fork_unsupported" });
            expect(await as(ownerId).query(getHostSession as never, { threadId: result.threadId } as never)).toMatchObject({ status: "idle" });

            const [opened] = await rows("acpSessions", { threadId: result.threadId });

            expect(opened?.awaitingForkResult).toBeUndefined();
            expect(opened?.forkFallbackAt).toBeDefined();
            // The first turn will carry the summary, since the divider was in place before it was taken.
            expect(await handoffOf(result.threadId)).toContain("asked");
            expect(await outcomeOfSend(result.threadId)).toBe("sent");
        });

        it("takes turns again when an older desktop opens the session with no fork report", async () => {
            const { device, threadId } = await started();
            const result = (await fork(threadId)) as { threadId: string };

            expect(await outcomeOfSend(result.threadId)).toBe("session_starting");

            const [opening] = await rows("acpSessions", { threadId: result.threadId });

            await run(
                async (ctx) =>
                    await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [SESSION_OPEN], sessionId: opening?.hostSessionId as string }),
            );
            expect(await outcomeOfSend(result.threadId)).toBe("sent");
        });

        it("hands an older desktop's fresh session the copied history too, since it opened with no fork report", async () => {
            const { device, threadId } = await started();

            await say(threadId, [["asked", "success", 0]]);

            const result = (await fork(threadId)) as { threadId: string };
            const [opening] = await rows("acpSessions", { threadId: result.threadId });

            await run(
                async (ctx) =>
                    await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [SESSION_OPEN], sessionId: opening?.hostSessionId as string }),
            );
            expect(await dividersOf(result.threadId)).toHaveLength(1);
            expect(await handoffOf(result.threadId)).toContain("asked");
            expect(await rows("threadRelationships", { threadId: result.threadId })).toHaveLength(0);
        });

        it("does not mark an ordinary session that opens with no fork report", async () => {
            const { device, threadId } = await started();
            const [opening] = await rows("acpSessions", { threadId });

            await say(threadId, [["asked", "success", 0]]);
            await run(
                async (ctx) =>
                    await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [SESSION_OPEN], sessionId: opening?.hostSessionId as string }),
            );
            expect(await dividersOf(threadId)).toHaveLength(0);
        });

        it("hands the fallback to the thread's current session only, after a switch opened a newer one", async () => {
            pinClock();

            const { device, threadId } = await started();

            await say(threadId, [["asked", "success", 0]]);

            const result = (await fork(threadId)) as { threadId: string };
            const [older] = await rows("acpSessions", { threadId: result.threadId });

            // The current session is the newest by `_creationTime`, a millisecond clock: the clock is fixed and set strictly past the fork's session, so the two rows never tie.
            vi.setSystemTime(FIXED + 1000);

            // A switch opened the next session of the chat while the older one's report was still on its way.
            await run(async (ctx) => {
                await ctx.db.insert("acpSessions", {
                    agentKey: "claude",
                    agentLabel: "Claude Code",
                    createdAt: Date.now() + 1,
                    deviceId: device.deviceId,
                    folderId: "f1",
                    folderLabel: "neore",
                    hostSessionId: "host-next",
                    status: "idle",
                    threadId: result.threadId,
                    updatedAt: Date.now() + 1,
                    userId: ownerId,
                } as never);
            });
            await run(
                async (ctx) =>
                    await ctx.runMutation(applyHostEvents, {
                        deviceId: device.deviceId,
                        events: [{ ...SESSION_OPEN, fork: { forked: false, reason: "fork_failed" } }],
                        sessionId: older?.hostSessionId as string,
                    }),
            );
            expect(await dividersOf(result.threadId)).toHaveLength(0);
            expect(await handoffOf(result.threadId)).toBeUndefined();
        });

        it("still hands the fallback over when the copied history ends in a native switch divider", async () => {
            const { device, threadId } = await started();

            await say(threadId, [
                ["asked", "success", 0],
                ["answered", "success", 1],
            ]);

            const result = (await fork(threadId)) as { threadId: string };

            await run(async (ctx) => {
                const agent = { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore", hostId: "h", kind: "host" as const };

                await insertAgentSwitchRow(ctx.db, {
                    order: 2,
                    part: { from: agent, mode: "native", startMessageId: "first", to: agent },
                    threadId: result.threadId,
                    userId: ownerId,
                } as never);
            });
            await open(device, result.threadId, { forked: false, reason: "fork_unsupported" });
            expect(await dividersOf(result.threadId)).toHaveLength(2);
            expect(await handoffOf(result.threadId)).toContain("asked");
        });

        it("adds no divider and no summary when the agent forked its own session", async () => {
            const { device, threadId } = await started();

            await say(threadId, [["asked", "success", 0]]);

            const result = (await fork(threadId)) as { threadId: string };

            await open(device, result.threadId, { forked: true });
            expect(await dividersOf(result.threadId)).toHaveLength(0);
            expect(await handoffOf(result.threadId)).toBeUndefined();
        });

        it("marks a copied history that holds no text, so the chat says the agent started fresh and the first turn says why", async () => {
            const { device, threadId } = await started();

            await run(async (ctx) => {
                await ctx.db.insert("messages", {
                    message: { content: [{ image: "https://example.com/a.png", type: "image" }], role: "user" },
                    order: 0,
                    status: "success",
                    stepOrder: 0,
                    threadId,
                    tool: false,
                    userId: ownerId,
                });
            });

            const result = (await fork(threadId)) as { threadId: string };

            await open(device, result.threadId, { forked: false, reason: "fork_unsupported" });
            expect(await dividersOf(result.threadId)).toHaveLength(1);
            expect(await fieldOf(result.threadId, "hasHandoff")).toBe(true);
            expect(await handoffOf(result.threadId)).toContain("Earlier turns are not included");
        });

        it("adds nothing to a fork's chat that is being deleted for good when its agent reports it fresh", async () => {
            const { device, threadId } = await started();

            await say(threadId, [["asked", "success", 0]]);

            const result = (await fork(threadId)) as { threadId: string };

            await run(async (ctx) => {
                await ctx.db.patch("threads", result.threadId, { deletingAt: Date.now() });
            });
            await open(device, result.threadId, { forked: false, reason: "fork_failed" });
            expect(await dividersOf(result.threadId)).toHaveLength(0);
        });

        it("adds nothing when the copied history ends in a context reset, which leaves the new agent nothing to be told", async () => {
            const { device, threadId } = await started();

            await run(async (ctx) => {
                await ctx.db.insert("messages", {
                    message: { content: [{ image: "https://example.com/a.png", type: "image" }], role: "user" },
                    order: 0,
                    status: "success",
                    stepOrder: 0,
                    threadId,
                    tool: false,
                    userId: ownerId,
                });
                await insertContextResetRow(ctx.db, { order: 1, threadId, userId: ownerId } as never);
            });

            const result = (await fork(threadId)) as { threadId: string };

            await open(device, result.threadId, { forked: false, reason: "fork_unsupported" });
            expect(await dividersOf(result.threadId)).toHaveLength(0);
        });

        it("marks a fork's chat that was deleted when its agent reported it fresh, so a restore does not run with none of the history", async () => {
            const { device, threadId } = await started();

            await say(threadId, [["asked", "success", 0]]);

            const result = (await fork(threadId)) as { threadId: string };

            await run(async (ctx) => {
                await ctx.db.patch("threads", result.threadId, { deleted: true });
            });
            await open(device, result.threadId, { forked: false, reason: "fork_failed" });
            await run(async (ctx) => {
                await ctx.db.patch("threads", result.threadId, { deleted: false });
                await restoreHostThread(ctx, (await ctx.db.get("threads", result.threadId)) as never, Date.now());
            });

            const [opened] = await rows("acpSessions", { threadId: result.threadId });

            expect(opened?.forkFallbackAt).toBeDefined();
            expect(await dividersOf(result.threadId)).toHaveLength(1);
            expect(await handoffOf(result.threadId)).toContain("asked");
            expect(await sessionStatusOf(result.threadId)).toBe("offline");
        });

        it("still marks the copied history and carries a note when the newest turn alone is too large to summarise", async () => {
            const { device, threadId } = await started();

            await say(threadId, [
                ["x".repeat(FORK_HANDOFF_MAX_BYTES * 2), "success", 0],
                ["an answer", "success", 1],
            ]);

            const result = (await fork(threadId)) as { threadId: string };

            await open(device, result.threadId, { forked: false, reason: "fork_failed" });
            expect(await dividersOf(result.threadId)).toHaveLength(1);
            expect(await fieldOf(result.threadId, "hasHandoff")).toBe(true);
            expect(jsonBytes((await handoffOf(result.threadId)) as string)).toBeLessThanOrEqual(FORK_HANDOFF_MAX_BYTES);
        });

        it("caps the summary at the newest whole turns that fit, and says how many earlier ones are left out", async () => {
            const { device, threadId } = await started();
            const long = "word ".repeat(120);

            await say(
                threadId,
                Array.from({ length: 24 }, (_item, index): [string, string, number] => [`turn ${String(index)} ${long}`, "success", index]),
            );

            const result = (await fork(threadId)) as { threadId: string };

            await open(device, result.threadId, { forked: false, reason: "fork_unsupported" });

            const handoff = (await handoffOf(result.threadId)) as string;

            expect(jsonBytes(handoff)).toBeLessThanOrEqual(FORK_HANDOFF_MAX_BYTES);
            expect(handoff).toContain("turn 23");
            expect(handoff).not.toContain("turn 0 ");
            // All 24 were copied; the summary is the newest of them only.
            expect(await textOf(result.threadId)).toHaveLength(25);
        });
    });

    describe("a fork cut short or raced", () => {
        const forkHostThreadRunOf = () => async (args: { clientId: string; threadId: never; userId: string }) =>
            await remote.forkHostThreadRun(
                {
                    log: { event: vi.fn() },
                    runAction: async () => 0,
                    runMutation: async () => {
                        return { started: false };
                    },
                    runQuery: async () => null,
                } as never,
                args,
            );
        const begin = async (threadId: string, clientId: string) =>
            (await run(async (ctx) => await ctx.runMutation(remote.beginHostFork, { clientId, threadId, userId: ownerId } as never))) as {
                open: Record<string, unknown>;
                started: boolean;
                threadId: string;
            };

        it("refuses a fork whose source chat switched agent while the history was copied, and queues nothing", async () => {
            const { threadId } = await started();
            const [source] = await rows("acpSessions", { threadId });
            const probe = {
                during: async () => {
                    // The source's agent session is no longer the one the fork was made from.
                    await run(async (ctx) => {
                        await ctx.db.patch("acpSessions", source!._id, { nativeSessionId: "native-after-switch" });
                    });
                },
                fail: false,
                queued: [] as number[],
                sessions: [] as number[],
            };

            await say(threadId, [["asked", "success", 0]]);
            probeCopy(probe);

            try {
                await expect(fork(threadId, "switch")).rejects.toThrow("agent changed while it was being forked");
                expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
                expect(await rows("acpSessions")).toHaveLength(1);
            } finally {
                registerModule(registry, "agent_messages", agentMessages);
            }
        });

        it("does not queue a session for a new chat that is being deleted", async () => {
            const { threadId } = await started();
            const begun = await begin(threadId, "deleting");

            await run(async (ctx) => {
                await ctx.db.patch("threads", begun.threadId, { deletingAt: Date.now() });
            });
            await expect(
                run(
                    async (ctx) =>
                        await ctx.runMutation(remote.openHostFork, {
                            ...begun.open,
                            clientId: "deleting",
                            forkOfThreadId: threadId,
                            threadId: begun.threadId,
                            userId: ownerId,
                        } as never),
                ),
            ).rejects.toMatchObject({
                code: "BAD_REQUEST",
                message: "That agent is not approved for that folder on this computer. Approve it in the desktop app first.",
            });
            expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
        });

        describe("a prompt typed on the computer that the backend answered clear", () => {
            const reserve = async (threadId: string) => await run(async (ctx) => await reserveForkHold(ctx, threadId as never, ownerId));
            const release = async (threadId: string, reservationId: string) =>
                await run(async (ctx) => {
                    await releaseForkHoldReservation(ctx, threadId as never, reservationId);
                });
            /** The computer was heard from at the moved clock, so the start is not refused as an offline computer. */
            const advance = async (deviceId: string, ms: number) => {
                vi.setSystemTime(Date.now() + ms);
                await run(async (ctx) => {
                    await ctx.db.patch("devices", deviceId, { lastSeenAt: Date.now() });
                });
            };

            it("refuses a fork start while the prompt is reserved, and queues nothing", async () => {
                const { threadId } = await started();

                await reserve(threadId);
                await expect(fork(threadId, "reserved")).rejects.toThrow("prompt is being sent to this chat");
                expect(await rows("acpSessions")).toHaveLength(1);
                expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
            });

            it("refuses the queuing of a fork that began before the prompt was reserved", async () => {
                const { threadId } = await started();
                const begun = await begin(threadId, "begun-first");

                await reserve(threadId);
                await expect(
                    run(
                        async (ctx) =>
                            await ctx.runMutation(remote.openHostFork, {
                                ...begun.open,
                                clientId: "begun-first",
                                forkOfThreadId: threadId,
                                threadId: begun.threadId,
                                userId: ownerId,
                            } as never),
                    ),
                ).rejects.toThrow("prompt is being sent to this chat");
                expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
            });

            it("lets the fork proceed once the reservation is released, and holds only for the chat it names", async () => {
                const { threadId } = await started();
                const reservationId = await reserve(threadId);

                // Another chat's, or an unknown, reservation id releases nothing of this one.
                await release(threadId, "not-the-id");
                await expect(fork(threadId, "still-held")).rejects.toThrow("prompt is being sent to this chat");

                await release(threadId, reservationId);
                expect(await fork(threadId, "released")).toMatchObject({ started: true });
            });

            it("holds the chat until every reservation of it is released", async () => {
                const { threadId } = await started();
                const first = await reserve(threadId);
                const second = await reserve(threadId);

                await release(threadId, first);
                await expect(fork(threadId, "one-left")).rejects.toThrow("prompt is being sent to this chat");
                await release(threadId, second);
                expect(await fork(threadId, "none-left")).toMatchObject({ started: true });
            });

            it("does not block once the lease has expired, so a dead computer cannot hold a fork up", async () => {
                const { device, threadId } = await started();

                await reserve(threadId);
                await advance(device.deviceId as string, FORK_RESERVATION_TTL_MS - 1000);
                await expect(fork(threadId, "inside-lease")).rejects.toThrow("prompt is being sent to this chat");

                await advance(device.deviceId as string, 2000);
                expect(await fork(threadId, "after-lease")).toMatchObject({ started: true });
            });
        });

        it("answers a retry of a fork still being made with a retryable conflict, never with no chat", async () => {
            const { threadId } = await started();
            const begun = await begin(threadId, "inflight");

            expect(begun.started).toBe(true);
            // The first run is between its two halves: the chat exists, its session is not queued yet.
            await expect(fork(threadId, "inflight")).rejects.toThrow("still being made");
            // Whatever changes in the source meanwhile (its agent no longer forks), the retry is still told the same, not a refusal to fork.
            const [source] = await rows("acpSessions", { threadId });

            await run(async (ctx) => {
                await ctx.db.patch("acpSessions", source!._id, { capabilities: report({ reason: "not_offered", supported: false }) });
            });
            await expect(fork(threadId, "inflight")).rejects.toThrow("still being made");
        });

        it("frees the key of a fork the action never finished once its short claim lapses, so a retry forks", async () => {
            const { device, threadId } = await started();

            await begin(threadId, "cut-off");
            await expect(fork(threadId, "cut-off")).rejects.toThrow("still being made");

            // Ten minutes on (the computer has been heard from since).
            vi.setSystemTime(Date.now() + 11 * 60_000);
            await run(async (ctx) => {
                await ctx.db.patch("devices", device.deviceId, { lastSeenAt: Date.now() });
            });

            const retry = (await fork(threadId, "cut-off")) as { started: boolean; threadId: string };

            expect(retry.started).toBe(true);
        });

        it("lets only the attempt that took a claim give it back, so a late failure does not clear a retry's claim", async () => {
            const { device, threadId } = await started();
            const first = await begin(threadId, "late");
            const retryAt = Date.now() + 11 * 60_000;

            vi.setSystemTime(retryAt);
            await run(async (ctx) => {
                await ctx.db.patch("devices", device.deviceId, { lastSeenAt: Date.now() });
            });

            // The first attempt's claim lapsed and a retry took the key, at the moment the clock was moved to.
            const retry = await begin(threadId, "late");

            expect(retry.open.claimedAt).toBe(retryAt);
            expect(retry.open.claimedAt).not.toBe(first.open.claimedAt);

            const release = async (claimedAt: unknown) =>
                await run(
                    async (ctx) =>
                        await ctx.runMutation(remote.releaseHostForkClaim, { claimedAt, clientId: "late", forkOfThreadId: threadId, userId: ownerId } as never),
                );

            // The first attempt fails late: its release finds the retry's claim and leaves it.
            await release(first.open.claimedAt);
            await expect(fork(threadId, "late")).rejects.toThrow("still being made");

            // The first attempt cannot queue its session under the retry's claim either.
            await expect(
                run(
                    async (ctx) =>
                        await ctx.runMutation(remote.openHostFork, {
                            ...first.open,
                            clientId: "late",
                            forkOfThreadId: threadId,
                            threadId: first.threadId,
                            userId: ownerId,
                        } as never),
                ),
            ).rejects.toThrow("took too long");
            expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);

            // The retry's own release does clear it.
            await release(retry.open.claimedAt);
            expect((await fork(threadId, "late")) as { started: boolean }).toMatchObject({ started: true });
        });

        it("answers a retry during the copy with a conflict, and takes no turn into the new chat until the copy is done", async () => {
            const { threadId } = await started();
            const seen: { retry?: string; send?: unknown } = {};
            const probe = {
                during: async () => {
                    const [link] = await rows("threadRelationships", { parentThreadId: threadId });

                    seen.retry = await fork(threadId, "mid")
                        .then(() => "answered")
                        .catch((error: Error) => error.message);

                    const sent = await sendText(link!.threadId as string);

                    seen.send = sent.outcome;
                },
                fail: false,
                queued: [] as number[],
                sessions: [] as number[],
            };

            await say(threadId, [["asked", "success", 0]]);
            probeCopy(probe);

            try {
                const first = (await fork(threadId, "mid")) as { threadId: string };

                expect(seen.retry).toContain("still being made");
                // The new chat has no session while its history is copied, so a turn into it is refused, not saved over the copy.
                expect(seen.send).toBe("session_starting");
                expect(await textOf(first.threadId)).toEqual(["asked"]);
                // Once the session is queued the retry gets the finished fork.
                expect(await fork(threadId, "mid")).toEqual({ started: false, threadId: first.threadId });
            } finally {
                registerModule(registry, "agent_messages", agentMessages);
            }
        });

        /** A fork run whose `openHostFork` commits and then fails to answer (a lost reply): the fork's session is queued, the caller sees an error. */
        const forkWithLostOpenAnswer = (seen: { child?: string }, failure: "answer" | "lookup" = "answer") =>
            authAction
                .input({ clientId: v.string(), threadId: v.id("threads") })
                .output(v.object({ started: v.boolean(), threadId: v.optional(v.string()) }))
                .action(
                    async ({ args, ctx }) =>
                        await remote.forkHostThreadRun(
                            {
                                log: ctx.log,
                                runAction: ctx.runAction,
                                runMutation: async (reference: never, mutationArgs: never) => {
                                    const out = await ctx.runMutation(reference, mutationArgs);

                                    if ((reference as unknown) === remote.beginHostFork) {
                                        seen.child = (out as { threadId?: string }).threadId;
                                    }

                                    if ((reference as unknown) === remote.openHostFork) {
                                        throw new Error("answer lost");
                                    }

                                    return out;
                                },
                                runQuery: async (reference: never, queryArgs: never) => {
                                    if (failure === "lookup" && (reference as unknown) === remote.hostForkOpened) {
                                        throw new Error("lookup failed");
                                    }

                                    return await ctx.runQuery(reference, queryArgs);
                                },
                            } as never,
                            { ...args, userId: ctx.user.userId },
                        ),
                );

        it("does not delete a fork's new chat when the open committed but its answer was lost, so a retry never returns a deleted chat", async () => {
            const { threadId } = await started();
            const seen: { child?: string } = {};

            await say(threadId, [["asked", "success", 0]]);

            const lossy = forkWithLostOpenAnswer(seen);
            const runLossy = async () => await as(ownerId).action(lossy as never, { clientId: "lost", threadId } as never);
            // The caller was told nothing went wrong only if the fork is kept: the committed open is the fork.
            const first = (await runLossy()) as { started: boolean; threadId: string };

            expect(first).toEqual({ started: true, threadId: seen.child });
            expect(await fieldOf(seen.child as string, "deleted")).not.toBe(true);
            expect(await rows("acpSessions", { threadId: seen.child })).toHaveLength(1);
            expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(2);
            // The same click again finds that chat, alive.
            expect(await fork(threadId, "lost")).toEqual({ started: false, threadId: seen.child });
            expect(await rows("threadRelationships", { parentThreadId: threadId })).toHaveLength(1);
        });

        it("keeps the new chat and the click when the open's outcome cannot be read, and deletes nothing", async () => {
            const { threadId } = await started();
            const seen: { child?: string } = {};

            await say(threadId, [["asked", "success", 0]]);
            await expect(as(ownerId).action(forkWithLostOpenAnswer(seen, "lookup") as never, { clientId: "unknown", threadId } as never)).rejects.toThrow(
                "answer lost",
            );
            expect(await fieldOf(seen.child as string, "deleted")).not.toBe(true);
            expect(await rows("acpSessions", { threadId: seen.child })).toHaveLength(1);
            expect(await rows("threadRelationships", { parentThreadId: threadId })).toHaveLength(1);
            // The kept chat is the fork's: a retry of the click replays it (the committed session) and is not handed a second chat.
            await expect(fork(threadId, "unknown")).resolves.toEqual({ started: false, threadId: seen.child });
        });

        it("does not hand a retry the chat of a fork that was deleted since", async () => {
            const { threadId } = await started();
            const first = (await fork(threadId, "gone")) as { threadId: string };

            await run(async (ctx) => {
                await ctx.db.patch("threads", first.threadId, { deleted: true });
            });
            await expect(fork(threadId, "gone")).rejects.toThrow("removed");
        });

        it("refuses a source the owner no longer holds, between the start of the fork and the queueing of its session", async () => {
            const { threadId } = await started();
            const begun = await begin(threadId, "taken");

            await run(async (ctx) => {
                await ctx.db.patch("threads", threadId, { userId: "someone-else" });
            });
            await expect(
                run(
                    async (ctx) =>
                        await ctx.runMutation(remote.openHostFork, {
                            ...begun.open,
                            clientId: "taken",
                            forkOfThreadId: threadId,
                            threadId: begun.threadId,
                            userId: ownerId,
                        } as never),
                ),
            ).rejects.toThrow("Chat not found");
            expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
        });

        it("does not queue a session for a new chat that was deleted while the fork was cut off", async () => {
            const { threadId } = await started();
            const begun = await begin(threadId, "gone-new");

            await run(async (ctx) => {
                await ctx.db.patch("threads", begun.threadId, { deleted: true });
            });
            await expect(
                run(
                    async (ctx) =>
                        await ctx.runMutation(remote.openHostFork, {
                            ...begun.open,
                            clientId: "gone-new",
                            forkOfThreadId: threadId,
                            threadId: begun.threadId,
                            userId: ownerId,
                        } as never),
                ),
            ).rejects.toMatchObject({
                code: "BAD_REQUEST",
                message: "That agent is not approved for that folder on this computer. Approve it in the desktop app first.",
            });
            expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
        });

        it("refuses a fork whose source switched branch while the history was copied", async () => {
            const { threadId } = await started();
            const probe = {
                during: async () => {
                    const [message] = await rows("messages", { threadId });

                    await run(async (ctx) => {
                        await ctx.db.patch("threads", threadId, { activeLeafMessageId: message!._id });
                    });
                },
                fail: false,
                queued: [] as number[],
                sessions: [] as number[],
            };

            await say(threadId, [["asked", "success", 0]]);
            probeCopy(probe);

            try {
                await expect(fork(threadId, "branch")).rejects.toThrow("switched branch");
                expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
            } finally {
                registerModule(registry, "agent_messages", agentMessages);
            }
        });

        describe("a branch switch of the source while a fork copies it", () => {
            /** A prompt with two sibling replies; the chat sits on the first. Returns the second, which a switch would move to. */
            const branched = async (threadId: string) => {
                const insert = async (fields: Row) =>
                    (await run(
                        async (ctx) => await ctx.db.insert("messages", { status: "success", stepOrder: 0, threadId, tool: false, userId: ownerId, ...fields }),
                    )) as string;
                const prompt = await insert({ message: { content: "asked", role: "user" }, order: 0 });
                const first = await insert({ message: { content: "one", role: "assistant" }, order: 1, parentMessageId: prompt });
                const second = await insert({ message: { content: "two", role: "assistant" }, order: 1, parentMessageId: prompt });

                await run(async (ctx) => {
                    await ctx.db.patch("threads", threadId, { activeLeafMessageId: first });
                });

                return { first, second };
            };
            const switchTo = async (threadId: string, messageId: string) =>
                await as(ownerId).mutation(agentBranches.switchBranch as never, { messageId, threadId } as never);
            const leafOf = async (threadId: string) => {
                const [thread] = await rows("threads", { _id: threadId });

                return thread?.activeLeafMessageId;
            };

            it("is refused with a typed error while the copy holds its claim, and the active leaf stays", async () => {
                const { threadId } = await started();
                const { first, second } = await branched(threadId);

                await begin(threadId, "copying");
                await expect(switchTo(threadId, second)).rejects.toMatchObject({ code: "CONFLICT", data: { code: "FORK_COPY_IN_PROGRESS" } });
                expect(await leafOf(threadId)).toBe(first);
            });

            it("succeeds once the fork has opened, though its claim is still held", async () => {
                vi.useFakeTimers({ toFake: ["Date"] });

                const { threadId } = await started();
                const { second } = await branched(threadId);
                const begun = await begin(threadId, "finishing");

                await run(
                    async (ctx) =>
                        await ctx.runMutation(remote.openHostFork, {
                            ...begun.open,
                            clientId: "finishing",
                            forkOfThreadId: threadId,
                            threadId: begun.threadId,
                            userId: ownerId,
                        } as never),
                );
                await switchTo(threadId, second);
                expect(await leafOf(threadId)).toBe(second);
            });

            it("succeeds once the claim of a fork that never opened has lapsed", async () => {
                vi.useFakeTimers({ toFake: ["Date"] });

                const { threadId } = await started();
                const { second } = await branched(threadId);

                await begin(threadId, "abandoned");
                await expect(switchTo(threadId, second)).rejects.toMatchObject({ code: "CONFLICT" });
                vi.setSystemTime(Date.now() + FORK_CLAIM_TTL_MS + 2000);
                await switchTo(threadId, second);
                expect(await leafOf(threadId)).toBe(second);
            });

            it("is unchanged when no fork is under way", async () => {
                const { threadId } = await started();
                const { second } = await branched(threadId);

                await switchTo(threadId, second);
                expect(await leafOf(threadId)).toBe(second);
            });
        });

        it("shows the error that failed the fork, and keeps the click held, when taking the new chat back fails too", async () => {
            const { threadId } = await started();
            const probe = { fail: true, queued: [] as number[], sessions: [] as number[] };

            await say(threadId, [["asked", "success", 0]]);
            probeCopy(probe);
            registry.set(
                "agent_threads:deleteThreadRelationship",
                internalMutation
                    .input({ threadId: v.id("threads") })
                    .output(v.null())
                    .mutation(async () => {
                        throw new Error("cleanup failed");
                    }),
            );

            try {
                await expect(fork(threadId, "cleanup")).rejects.toThrow("copy failed");
                // The new chat is gone although removing its link failed.
                expect(await rows("threads", { createdBy: ownerId })).toHaveLength(1);
            } finally {
                registerModule(registry, "agent_threads", agentThreads);
            }

            // A cleanup that failed leaves the click's claim held: the same click is told the fork is still being made, and makes no second chat.
            probe.fail = false;

            try {
                await expect(fork(threadId, "cleanup")).rejects.toThrow("still being made");
                expect(await rows("threads", { createdBy: ownerId })).toHaveLength(1);
                expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
                expect(await rows("acpSessions")).toHaveLength(1);

                // Once the claim's lease lapses the click can fork again, and is never handed the leftover as a fork.
                await run(async (ctx) => {
                    const { page } = await ctx.db.idempotencyClaims.findMany({ where: { scope: "host-fork" } });

                    for (const held of page) {
                        await ctx.db.patch("idempotencyClaims", held._id, { expiresAt: 1 });
                    }
                });

                const retry = (await fork(threadId, "cleanup")) as { started: boolean; threadId: string };

                expect(retry.started).toBe(true);
            } finally {
                registerModule(registry, "agent_messages", agentMessages);
            }
        });

        it("keeps the record of a failed fork while the discard has only scheduled the rest of the chat's deletion, until a later sweep finishes it", async () => {
            vi.useFakeTimers({ toFake: ["Date"] });

            const { threadId } = await started();
            const probe = { fail: true, queued: [] as number[], sessions: [] as number[] };

            await say(threadId, [["asked", "success", 0]]);
            probeCopy(probe);
            // A discard that returns with the thread row still there: its scheduled continuation has not run.
            registry.set(
                "agent_threads:_deletePageForThreadId",
                internalMutation
                    .input({ cursor: v.optional(v.string()), threadId: v.id("threads") })
                    .output(v.object({ cursor: v.union(v.string(), v.null()), isDone: v.boolean() }))
                    .mutation(async ({ args, ctx }) => {
                        await ctx.db.patch("threads", args.threadId, { deletingAt: ctx.now });

                        return { cursor: null, isDone: true };
                    }),
            );
            registry.set(
                "agent_threads:deleteAllForThreadIdAsync",
                internalMutation
                    .input({ threadId: v.id("threads") })
                    .output(v.object({ isDone: v.boolean() }))
                    .mutation(async () => {
                        return { isDone: false };
                    }),
            );

            try {
                await expect(fork(threadId, "scheduled")).rejects.toThrow("copy failed");
            } finally {
                registerModule(registry, "agent_threads", agentThreads);
                registerModule(registry, "agent_messages", agentMessages);
            }

            // The chat is still there, so the record and the click's claim stay.
            const [record] = await rows("idempotencyClaims", { scope: "host-fork-child" });

            expect(record).toBeDefined();
            expect(await rows("idempotencyClaims", { scope: "host-fork" })).toHaveLength(1);
            expect(await rows("threads", { createdBy: ownerId })).toHaveLength(2);

            // After the claim lapses, a sweep takes the chat back for good, and the record goes with it.
            vi.setSystemTime(Date.now() + FORK_CLAIM_TTL_MS + 2000);

            // The sweep finds the record and schedules the cleanup for exactly that attempt, on the shard of the person who made it.
            runAfterOnShard.mockClear();
            expect(await run(async (ctx) => await ctx.runMutation(remote.sweepAbandonedHostForks as never, {} as never))).toBe(1);

            const reaps = runAfterOnShard.mock.calls.filter((call) => call[2] === internal.acp.remote.reapAbandonedHostForkJob);

            expect(reaps).toHaveLength(1);

            const reapArgs = reaps[0]![3];
            const reapShard = reaps[0]![4];

            expect(reapArgs).toStrictEqual({ claimedAt: record!.claimedAt, key: record!.key });
            expect(reapShard).toBe(ownerId);

            // The cleanup finishes with the arguments the sweep sent, now that the deletion works.
            expect(await harness.action(async (ctx: any) => await remote.reapAbandonedHostFork(ctx, reapArgs as never))).toBe(true);
            expect(await rows("threads", { createdBy: ownerId })).toHaveLength(1);
            expect(await rows("idempotencyClaims", { scope: "host-fork-child" })).toHaveLength(0);
        });

        it("logs the fork on a replay too, not only when it made a new chat", async () => {
            const event = vi.fn();
            const replayed = await remote.forkHostThreadRun(
                {
                    log: { event },
                    runAction: async () => 0,
                    runMutation: async () => {
                        return { started: false, threadId: "t-old" };
                    },
                    runQuery: async () => null,
                } as never,
                { clientId: "c", threadId: "t" as never, userId: ownerId },
            );

            expect(replayed).toEqual({ started: false, threadId: "t-old" });
            expect(event).toHaveBeenCalledWith("acp.fork_host_thread", { started: false });
        });

        it("keeps a fork's source chat from taking a turn until the fork's agent has said whether it forked", async () => {
            const { device, threadId } = await started();
            const result = (await fork(threadId)) as { threadId: string };

            expect(await outcomeOfSend(threadId)).toBe("fork_pending");

            const [opening] = await rows("acpSessions", { threadId: result.threadId });

            await run(
                async (ctx) =>
                    await ctx.runMutation(applyHostEvents, {
                        deviceId: device.deviceId,
                        events: [{ ...SESSION_OPEN, fork: { forked: true } }],
                        sessionId: opening?.hostSessionId as string,
                    }),
            );
            expect(await outcomeOfSend(threadId)).toBe("sent");
        });

        describe("a fork that will never report", () => {
            const startCallOf = async (threadId: string): Promise<Row> => {
                const [call] = await rows("deviceCalls", { threadId, toolName: "acp_start" });

                return call as Row;
            };
            const startCallId = async (threadId: string): Promise<string> => {
                const call = await startCallOf(threadId);

                return call._id as string;
            };

            it("lets the source chat take a turn again once the computer never took the fork's start", async () => {
                vi.useFakeTimers({ toFake: ["Date"] });

                const { device, threadId } = await started();

                const result = (await fork(threadId)) as { threadId: string };

                expect(await outcomeOfSend(threadId)).toBe("fork_pending");

                // The start lapses unclaimed: its session ends, and the report that would have cleared the wait can no longer arrive.
                vi.setSystemTime(Date.now() + ACP_CLAIM_WINDOW_MS + 2000);
                await check(await startCallId(result.threadId));
                expect(await sessionStatusOf(result.threadId)).toBe("ended");
                await run(async (ctx) => {
                    await ctx.db.patch("devices", device.deviceId, { lastSeenAt: Date.now() });
                });

                expect(await outcomeOfSend(threadId)).toBe("sent");
            });

            it("takes the branch link back when the computer is revoked before the fork's agent opened", async () => {
                const { device, threadId } = await started();
                const pending = (await fork(threadId, "revoked")) as { threadId: string };

                expect(await rows("threadRelationships", { branchType: "branch", threadId: pending.threadId })).toHaveLength(1);

                await run(async (ctx) => {
                    await endHostSessionsOfDevice(ctx, device.deviceId as never, Date.now());
                });

                expect(await sessionStatusOf(pending.threadId)).toBe("ended");
                expect(await rows("threadRelationships", { branchType: "branch", threadId: pending.threadId })).toHaveLength(0);
                // The chat itself stays, as for a start that lapsed.
                expect(await fieldOf(pending.threadId, "deleted")).not.toBe(true);
            });

            it("hands a retry the chat of a fork whose start lapsed before its agent opened, as for one that opened and closed", async () => {
                vi.useFakeTimers({ toFake: ["Date"] });

                const { device, threadId } = await started();
                const lapsed = (await fork(threadId, "lapsed")) as { threadId: string };

                // Still waiting for the computer: a double tap replays the same chat.
                expect(await fork(threadId, "lapsed")).toEqual({ started: false, threadId: lapsed.threadId });

                vi.setSystemTime(Date.now() + ACP_CLAIM_WINDOW_MS + 2000);
                await check(await startCallId(lapsed.threadId));
                expect(await sessionStatusOf(lapsed.threadId)).toBe("ended");
                await run(async (ctx) => {
                    await ctx.db.patch("devices", device.deviceId, { lastSeenAt: Date.now() });
                });

                // Its agent never held the source's conversation, so the chat is no longer a branch of it.
                expect(await rows("threadRelationships", { branchType: "branch", threadId: lapsed.threadId })).toHaveLength(0);

                // The chat is not deleted and a message sent to it opens a fresh session (below): the retry finds it, as for any other fork.
                expect(await fork(threadId, "lapsed")).toEqual({ started: false, threadId: lapsed.threadId });

                // A fork whose agent opened and was closed since is a finished fork: its retry still finds it.
                const opened = (await fork(threadId, "opened")) as { threadId: string };
                const [opening] = await rows("acpSessions", { threadId: opened.threadId });

                await run(
                    async (ctx) =>
                        await ctx.runMutation(applyHostEvents, {
                            deviceId: device.deviceId,
                            events: [{ ...SESSION_OPEN, fork: { forked: true } }],
                            sessionId: opening?.hostSessionId as string,
                        }),
                );
                await run(
                    async (ctx) =>
                        await ctx.runMutation(applyHostEvents, {
                            close: true,
                            deviceId: device.deviceId,
                            events: [],
                            sessionId: opening?.hostSessionId as string,
                        }),
                );
                expect(await sessionStatusOf(opened.threadId)).toBe("ended");
                expect(await fork(threadId, "opened")).toEqual({ started: false, threadId: opened.threadId });
                // An agent that opened and forked keeps its lineage after it is closed.
                expect(await rows("threadRelationships", { branchType: "branch", threadId: opened.threadId })).toHaveLength(1);
            });

            describe("a message sent to a fork whose start failed", () => {
                const lapse = async (device: { deviceId: string }, forkThreadId: string) => {
                    vi.setSystemTime(Date.now() + ACP_CLAIM_WINDOW_MS + 2000);
                    await check(await startCallId(forkThreadId));
                    await run(async (ctx) => {
                        await ctx.db.patch("devices", device.deviceId, { lastSeenAt: Date.now() });
                    });
                };
                const startCalls = async (threadId: string) => await rows("deviceCalls", { threadId, toolName: "acp_start" });
                // A fork of a chat with history, whose start lapsed before its agent opened.
                const failedFork = async () => {
                    vi.useFakeTimers({ toFake: ["Date"] });

                    const { device, threadId } = await started();

                    await say(threadId, [
                        ["first question", "success", 0],
                        ["first answer", "success", 1],
                    ]);

                    const result = (await fork(threadId)) as { threadId: string };

                    await lapse(device, result.threadId);
                    expect(await sessionStatusOf(result.threadId)).toBe("ended");

                    return { device, forkThreadId: result.threadId };
                };

                it("opens a fresh session in the chat and carries the copied history on its first turn", async () => {
                    const { forkThreadId } = await failedFork();

                    // The start that failed took the branch link back and wrote no handoff: nothing yet says the chat started fresh.
                    expect(await rows("threadRelationships", { branchType: "branch", threadId: forkThreadId })).toHaveLength(0);
                    expect(await rowsWithDividers(forkThreadId)).toHaveLength(0);

                    const sent = await sendText(forkThreadId, "carry on");

                    expect(sent.outcome).toBe("sent");

                    const [old, fresh] = await rows("acpSessions", { threadId: forkThreadId });

                    // The old session stays as an ended row; the new one is the chat's own now, waiting for its agent, with no fork to wait on.
                    expect(old?.status).toBe("ended");
                    expect(old?.awaitingForkResult).toBeUndefined();
                    expect(old?.forkFallbackAt).toBeDefined();
                    expect(fresh).toMatchObject({ agentKey: "claude", deviceId: old?.deviceId, folderId: "f1", status: "starting" });
                    expect(fresh?.awaitingForkResult).toBeUndefined();
                    expect(fresh?.forkSourceThreadId).toBeUndefined();
                    expect(fresh?.hostSessionId).not.toBe(old?.hostSessionId);
                    expect(fresh?.taintedBy).toEqual(["web", "device"]);

                    // The start asks the computer for a plain session, not a fork of the source's.
                    // (The lapsed start's own envelope was cleared when it ended.)
                    const starts = await startCalls(forkThreadId);
                    const input = (JSON.parse(starts.at(-1)?.envelope as string) as Row).input as Row;

                    expect(starts).toHaveLength(2);
                    expect(input).toMatchObject({ agentKey: "claude", folderId: "f1", sessionId: fresh?.hostSessionId, threadId: forkThreadId });
                    expect(input).not.toHaveProperty("forkSessionId");

                    // The start itself is signed with the copied history's taint, so the computer marks the session before any prompt is typed there.
                    const signedStart = JSON.parse(starts.at(-1)?.envelope as string) as { taintedBy: string[] };

                    expect(starts.at(-1)?.taintedBy).toEqual(["web", "device"]);
                    expect(signedStart.taintedBy).toEqual(["web", "device"]);

                    // The divider marks where the agent started fresh, and the first turn carries what it was handed in front of the prompt.
                    expect(await rowsWithDividers(forkThreadId)).toHaveLength(1);
                    expect(await fieldOf(forkThreadId, "hasHandoff")).toBe(true);

                    const [call] = await rows("deviceCalls", { threadId: forkThreadId, toolName: "acp_send" });
                    const { text } = JSON.parse(call?.input as string) as { text: string };

                    expect(text).toContain("first question");
                    expect(text.endsWith("\n\ncarry on")).toBe(true);
                    expect(call?.taintedBy).toEqual(["web", "device"]);
                    expect(await streamField(forkThreadId, "carriesHandoff")).toBe(true);

                    // The saved message is the person's own words alone.
                    const everyRow = await rows("messages", { threadId: forkThreadId });
                    const saved = everyRow.filter((message) => (message.message as { role?: string } | undefined)?.role === "user" && message.order > 1);

                    expect(JSON.stringify(saved.map((message) => message.message))).not.toContain("first question");
                    expect(JSON.stringify(saved.map((message) => message.message))).toContain("carry on");
                });

                it.each([
                    ["agent", [{ ...OFFER, agentKey: "codex" }]],
                    ["folder", [{ ...OFFER, folderId: "f2" }]],
                    ["agent and folder", []],
                ])(
                    "refuses the message, writing nothing, while the computer no longer offers the %s, and opens the session once it does",
                    async (_what, offers) => {
                        const { device, forkThreadId } = await failedFork();

                        await run(async (ctx) => {
                            await ctx.db.patch("devices", device.deviceId, { acpOffers: offers });
                        });

                        expect(await outcomeOfSend(forkThreadId, "carry on")).toBe("session_ended");

                        // Refused as a start is: no session, no divider, no start call, no prompt saved; the chat can still be reopened.
                        const [still] = await rows("acpSessions", { threadId: forkThreadId });

                        expect(await rows("acpSessions", { threadId: forkThreadId })).toHaveLength(1);
                        expect(still).toMatchObject({ awaitingForkResult: true, status: "ended" });
                        expect(await rowsWithDividers(forkThreadId)).toHaveLength(0);
                        expect(await startCalls(forkThreadId)).toHaveLength(1);
                        expect(await rows("deviceCalls", { threadId: forkThreadId, toolName: "acp_send" })).toHaveLength(0);

                        await run(async (ctx) => {
                            await ctx.db.patch("devices", device.deviceId, { acpOffers: [OFFER], lastSeenAt: Date.now() });
                        });

                        expect(await outcomeOfSend(forkThreadId, "carry on")).toBe("sent");
                        expect(await rows("acpSessions", { threadId: forkThreadId })).toHaveLength(2);
                        expect(await rowsWithDividers(forkThreadId)).toHaveLength(1);
                    },
                );

                it("refuses the message, writing nothing, while the computer is offline", async () => {
                    const { device, forkThreadId } = await failedFork();

                    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
                    expect(await outcomeOfSend(forkThreadId, "carry on")).toBe("offline");
                    expect(await rows("acpSessions", { threadId: forkThreadId })).toHaveLength(1);
                    expect(await rowsWithDividers(forkThreadId)).toHaveLength(0);

                    await run(async (ctx) => {
                        await ctx.db.patch("devices", device.deviceId, { lastSeenAt: Date.now() });
                    });
                    expect(await outcomeOfSend(forkThreadId, "carry on")).toBe("sent");
                });

                it("answers turn_running for a turn already running, without opening a session, queueing a start or settling the fork", async () => {
                    const { forkThreadId } = await failedFork();
                    const streamId = await run(
                        async (ctx) =>
                            await ctx.db.insert("persistentStreams", {
                                expiresAt: Date.now() + 60_000,
                                hostTurnId: "running",
                                messageId: "m",
                                producer: "host",
                                status: "streaming",
                                streamingConfig: { contentType: "text", model: "host" },
                                threadId: forkThreadId,
                                userId: ownerId,
                            } as never),
                    );

                    expect(await outcomeOfSend(forkThreadId, "carry on")).toBe("turn_running");

                    const [still] = await rows("acpSessions", { threadId: forkThreadId });

                    expect(await rows("acpSessions", { threadId: forkThreadId })).toHaveLength(1);
                    expect(still).toMatchObject({ awaitingForkResult: true, status: "ended" });
                    expect(still?.forkFallbackAt).toBeUndefined();
                    expect(await rowsWithDividers(forkThreadId)).toHaveLength(0);
                    expect(await startCalls(forkThreadId)).toHaveLength(1);

                    // Once the turn is over the same chat reopens, so nothing was lost by the refusal.
                    await run(async (ctx) => {
                        await ctx.db.patch("persistentStreams", streamId as never, { status: "done" });
                    });
                    expect(await outcomeOfSend(forkThreadId, "carry on")).toBe("sent");
                    expect(await rows("acpSessions", { threadId: forkThreadId })).toHaveLength(2);
                });

                it("answers rate_limited for a send over the limit, without opening a session, queueing a start or settling the fork", async () => {
                    const { forkThreadId } = await failedFork();

                    await run(async (ctx) => {
                        for (let used = 0; used < 30; used += 1) {
                            await checkRateLimit(ctx, "hosts/send:free", { key: ownerId });
                        }
                    });

                    expect(await outcomeOfSend(forkThreadId, "carry on")).toBe("rate_limited");

                    const [still] = await rows("acpSessions", { threadId: forkThreadId });

                    expect(await rows("acpSessions", { threadId: forkThreadId })).toHaveLength(1);
                    expect(still).toMatchObject({ awaitingForkResult: true, status: "ended" });
                    expect(still?.forkFallbackAt).toBeUndefined();
                    expect(await rowsWithDividers(forkThreadId)).toHaveLength(0);
                    expect(await startCalls(forkThreadId)).toHaveLength(1);
                    expect(await rows("deviceCalls", { threadId: forkThreadId, toolName: "acp_send" })).toHaveLength(0);
                });

                it("takes back the new session when the computer refuses its start, so the chat can still be reopened by the next message", async () => {
                    const { device, forkThreadId } = await failedFork();

                    await run(async (ctx) => {
                        await ctx.db.patch("devices", device.deviceId, { hostProtocol: MIN_DEVICE_PROTOCOL - 1 });
                    });
                    expect(await outcomeOfSend(forkThreadId, "carry on")).toBe("outdated");
                    expect(await rows("acpSessions", { threadId: forkThreadId })).toHaveLength(1);
                    expect(await rowsWithDividers(forkThreadId)).toHaveLength(0);

                    await run(async (ctx) => {
                        await ctx.db.patch("devices", device.deviceId, { hostProtocol: MIN_DEVICE_PROTOCOL });
                    });
                    expect(await outcomeOfSend(forkThreadId, "carry on")).toBe("sent");
                    expect(await rows("acpSessions", { threadId: forkThreadId })).toHaveLength(2);
                    expect(await rowsWithDividers(forkThreadId)).toHaveLength(1);

                    const [call] = await rows("deviceCalls", { threadId: forkThreadId, toolName: "acp_send" });

                    const { text } = JSON.parse(call?.input as string) as { text: string };

                    expect(text).toContain("first question");
                });

                describe("whether the web is offered the resume", () => {
                    const readFork = async (threadId: string) => (await as(ownerId).query(getHostSession as never, { threadId } as never)) as Row;

                    it("reports it for an ended fork awaiting its result on a paired computer, and the send reopens it", async () => {
                        const { forkThreadId } = await failedFork();

                        expect(await readFork(forkThreadId)).toMatchObject({ canResumeFork: true, status: "ended" });
                        expect(await outcomeOfSend(forkThreadId, "carry on")).toBe("sent");
                        expect(await rows("acpSessions", { threadId: forkThreadId })).toHaveLength(2);
                    });

                    it("does not report it once the computer was removed, and refuses a message to it without reopening", async () => {
                        const { device, forkThreadId } = await failedFork();

                        await run(async (ctx) => {
                            await ctx.db.delete("devices", device.deviceId);
                        });

                        const view = await readFork(forkThreadId);

                        expect(view).toMatchObject({ status: "ended" });
                        expect(view).not.toHaveProperty("canResumeFork");
                        expect(await outcomeOfSend(forkThreadId, "carry on")).toBe("session_ended");
                        expect(await rows("acpSessions", { threadId: forkThreadId })).toHaveLength(1);
                        expect(await rowsWithDividers(forkThreadId)).toHaveLength(0);
                        expect(await rows("deviceCalls", { threadId: forkThreadId, toolName: "acp_send" })).toHaveLength(0);
                    });

                    it("does not report it for an ended ordinary chat", async () => {
                        const { device, threadId } = await started();

                        await run(async (ctx) => {
                            await endHostSessionsOfDevice(ctx, device.deviceId as never, Date.now());
                        });

                        const view = await readFork(threadId);

                        expect(view).toMatchObject({ status: "ended" });
                        expect(view).not.toHaveProperty("canResumeFork");
                        expect(await outcomeOfSend(threadId, "carry on")).toBe("session_ended");
                    });
                });

                it("leaves a fork that opened normally as it was: a closed one still refuses, and none is reopened", async () => {
                    const { device, threadId } = await started();

                    await say(threadId, [["asked", "success", 0]]);

                    const result = (await fork(threadId)) as { threadId: string };
                    const [opening] = await rows("acpSessions", { threadId: result.threadId });

                    await run(
                        async (ctx) =>
                            await ctx.runMutation(applyHostEvents, {
                                deviceId: device.deviceId,
                                events: [{ ...SESSION_OPEN, fork: { forked: true } }],
                                sessionId: opening?.hostSessionId as string,
                            }),
                    );
                    await run(
                        async (ctx) =>
                            await ctx.runMutation(applyHostEvents, {
                                close: true,
                                deviceId: device.deviceId,
                                events: [],
                                sessionId: opening?.hostSessionId as string,
                            }),
                    );
                    expect(await sessionStatusOf(result.threadId)).toBe("ended");

                    // The agent held the conversation and the session was closed since: that is not a failed start, so nothing is opened.
                    expect(await outcomeOfSend(result.threadId, "carry on")).toBe("session_ended");
                    expect(await rows("acpSessions", { threadId: result.threadId })).toHaveLength(1);
                    expect(await rowsWithDividers(result.threadId)).toHaveLength(0);
                    expect(await startCalls(result.threadId)).toHaveLength(1);
                });
            });

            it("lets the source chat take a turn again once the fork was deleted, and a restored fork stays ended", async () => {
                const { threadId } = await started();
                const result = (await fork(threadId)) as { threadId: string };

                expect(await outcomeOfSend(threadId)).toBe("fork_pending");

                await run(async (ctx) => {
                    await endHostThread(ctx, (await ctx.db.get("threads", result.threadId)) as never, Date.now());
                });
                expect(await outcomeOfSend(threadId)).toBe("sent");

                // The wait is not given back by restoring the chat: its start was never taken.
                await run(async (ctx) => {
                    await restoreHostThread(ctx, (await ctx.db.get("threads", result.threadId)) as never, Date.now());
                });
                expect(await sessionStatusOf(result.threadId)).toBe("ended");
            });

            it("brings a deleted fork back to life when the computer had already taken its start, so the agent's open report can still reach it", async () => {
                const { device, threadId } = await started();
                const result = (await fork(threadId)) as { threadId: string };

                await claim(device, await startCallId(result.threadId));
                await run(async (ctx) => {
                    await endHostThread(ctx, (await ctx.db.get("threads", result.threadId)) as never, Date.now());
                });
                expect(await sessionStatusOf(result.threadId)).toBe("ended");

                await run(async (ctx) => {
                    await restoreHostThread(ctx, (await ctx.db.get("threads", result.threadId)) as never, Date.now());
                });
                expect(await sessionStatusOf(result.threadId)).toBe("offline");

                // The agent's open report then reaches it and ends the wait, so neither the fork nor its source stays held.
                const [restored] = await rows("acpSessions", { threadId: result.threadId });

                await run(
                    async (ctx) =>
                        await ctx.runMutation(applyHostEvents, {
                            deviceId: device.deviceId,
                            events: [{ ...SESSION_OPEN, fork: { forked: true } }],
                            sessionId: restored?.hostSessionId as string,
                        }),
                );
                const [after] = await rows("acpSessions", { threadId: result.threadId });

                expect(after?.awaitingForkResult).toBeUndefined();
                expect(await sessionStatusOf(result.threadId)).toBe("offline");
                expect(await outcomeOfSend(threadId)).toBe("sent");
            });

            it("holds the source chat for a restored fork that still waits on its agent's report, and lets it go once that start lapsed", async () => {
                vi.useFakeTimers({ toFake: ["Date"] });

                const { device, threadId } = await started();
                const result = (await fork(threadId)) as { threadId: string };

                await claim(device, await startCallId(result.threadId));
                await run(async (ctx) => {
                    await endHostThread(ctx, (await ctx.db.get("threads", result.threadId)) as never, Date.now());
                    await restoreHostThread(ctx, (await ctx.db.get("threads", result.threadId)) as never, Date.now());
                });
                expect(await sessionStatusOf(result.threadId)).toBe("offline");
                // The agent may still open and fork the source's session: a turn sent into the source now would be in the fork, not in its chat.
                expect(await outcomeOfSend(threadId)).toBe("fork_pending");

                // The start's deadline passes with no open report: nothing will answer it, so the source is not held for it any more.
                const [start] = await rows("deviceCalls", { threadId: result.threadId, toolName: "acp_start" });

                vi.setSystemTime((start?.deadline as number) + 2000);
                await check(await startCallId(result.threadId));
                await run(async (ctx) => {
                    await ctx.db.patch("devices", device.deviceId, { lastSeenAt: Date.now() });
                });
                expect(await outcomeOfSend(threadId)).toBe("sent");
                expect(await rows("acpSessions", { threadId: result.threadId })).toEqual([
                    expect.not.objectContaining({ forkSourceThreadId: expect.anything() }),
                ]);
            });

            it("keeps holding the source while a trashed fork's claimed start can still run, through an undo, and releases it once that start lapses", async () => {
                vi.useFakeTimers({ toFake: ["Date"] });

                const { device, threadId } = await started();
                const result = (await fork(threadId)) as { threadId: string };

                await claim(device, await startCallId(result.threadId));
                await run(async (ctx) => {
                    await endHostThread(ctx, (await ctx.db.get("threads", result.threadId)) as never, Date.now());
                });
                expect(await sessionStatusOf(result.threadId)).toBe("ended");
                // The computer took the start: the agent may still open and fork the source's session, so the trash does not release the source.
                expect(await rows("acpSessions", { threadId: result.threadId })).toMatchObject([{ forkSourceThreadId: threadId }]);
                expect(await outcomeOfSend(threadId)).toBe("fork_pending");

                // The undo comes before the claim lapses: the source is still held, and a turn into it is refused.
                await run(async (ctx) => {
                    await restoreHostThread(ctx, (await ctx.db.get("threads", result.threadId)) as never, Date.now());
                });
                expect(await sessionStatusOf(result.threadId)).toBe("offline");
                expect(await rows("acpSessions", { threadId: result.threadId })).toMatchObject([{ forkSourceThreadId: threadId }]);
                expect(await outcomeOfSend(threadId)).toBe("fork_pending");

                // The claim lapses with no open report: nothing can fork the source any more, so it takes a turn.
                const [start] = await rows("deviceCalls", { threadId: result.threadId, toolName: "acp_start" });

                vi.setSystemTime((start?.deadline as number) + 2000);
                await check(await startCallId(result.threadId));
                await run(async (ctx) => {
                    await ctx.db.patch("devices", device.deviceId, { lastSeenAt: Date.now() });
                });
                expect(await outcomeOfSend(threadId)).toBe("sent");
            });

            it("releases the source of a trashed fork once its claimed start lapsed, with no undo", async () => {
                vi.useFakeTimers({ toFake: ["Date"] });

                const { device, threadId } = await started();
                const result = (await fork(threadId)) as { threadId: string };

                await claim(device, await startCallId(result.threadId));
                await run(async (ctx) => {
                    await endHostThread(ctx, (await ctx.db.get("threads", result.threadId)) as never, Date.now());
                });
                expect(await outcomeOfSend(threadId)).toBe("fork_pending");

                const [start] = await rows("deviceCalls", { threadId: result.threadId, toolName: "acp_start" });

                vi.setSystemTime((start?.deadline as number) + 2000);
                await check(await startCallId(result.threadId));
                await run(async (ctx) => {
                    await ctx.db.patch("devices", device.deviceId, { lastSeenAt: Date.now() });
                });
                expect(await outcomeOfSend(threadId)).toBe("sent");
                expect(await rows("acpSessions", { threadId: result.threadId })).toEqual([
                    expect.not.objectContaining({ forkSourceThreadId: expect.anything() }),
                ]);
            });

            it("keeps holding the source of a trashed fork when its claim lease lapsed back to pending before the start's deadline", async () => {
                vi.useFakeTimers({ toFake: ["Date"] });

                const { device, threadId } = await started();
                const result = (await fork(threadId)) as { threadId: string };
                const startId = await startCallId(result.threadId);

                await claim(device, startId);
                await run(async (ctx) => {
                    await endHostThread(ctx, (await ctx.db.get("threads", result.threadId)) as never, Date.now());
                });

                // The computer holds the start but never completed it: the lease lapses and the call goes back to the queue.
                vi.setSystemTime(Date.now() + ACP_CLAIM_LEASE_MS + 1000);
                await check(startId);
                await run(async (ctx) => {
                    await ctx.db.patch("devices", device.deviceId, { lastSeenAt: Date.now() });
                });
                expect(await rows("deviceCalls", { threadId: result.threadId, toolName: "acp_start" })).toMatchObject([{ status: "pending" }]);
                // It may still run, so the source is held until the deadline.
                expect(await outcomeOfSend(threadId)).toBe("fork_pending");

                const [start] = await rows("deviceCalls", { threadId: result.threadId, toolName: "acp_start" });

                vi.setSystemTime((start?.deadline as number) + 2000);
                await check(startId);
                await run(async (ctx) => {
                    await ctx.db.patch("devices", device.deviceId, { lastSeenAt: Date.now() });
                });
                expect(await outcomeOfSend(threadId)).toBe("sent");
            });

            it("stops answering session_starting for a chat whose fork was cut off between its halves, once its claim lapsed", async () => {
                vi.useFakeTimers({ toFake: ["Date"] });

                const { threadId } = await started();

                await say(threadId, [["asked", "success", 0]]);

                // The first half made the chat and its link; the action died before queueing the session.
                const begun = await run(
                    async (ctx) => await ctx.runMutation(remote.beginHostFork, { clientId: "cut-off", threadId, userId: ownerId } as never),
                );
                const child = (begun as { threadId: string }).threadId;

                expect(await outcomeOfSend(child)).toBe("session_starting");

                vi.setSystemTime(Date.now() + FORK_CLAIM_TTL_MS + 2000);
                // No session will ever be queued (`openHostFork` refuses once the claim lapsed): the chat answers as one with no session.
                expect(await outcomeOfSend(child)).toBe("session_ended");
            });

            describe("a fork whose action stopped between its halves", () => {
                const childrenOf = async (threadId: string) => await rows("threadRelationships", { parentThreadId: threadId });

                it("takes the abandoned chat back on the next fork of the chat, once its claim lapsed", async () => {
                    vi.useFakeTimers({ toFake: ["Date"] });

                    const { device, threadId } = await started();

                    await say(threadId, [["asked", "success", 0]]);

                    // The first half committed the chat, its link and the record of the attempt; the action died before queueing the session.
                    const begun = (await run(
                        async (ctx) => await ctx.runMutation(remote.beginHostFork, { clientId: "dead", threadId, userId: ownerId } as never),
                    )) as { threadId: string };

                    expect(await rows("idempotencyClaims", { scope: "host-fork-child" })).toHaveLength(1);

                    // Another click while the attempt still holds its claim leaves it alone: it may be copying.
                    const early = (await fork(threadId, "fork-early")) as { threadId: string };

                    expect(await rows("threads", { _id: begun.threadId })).toHaveLength(1);

                    vi.setSystemTime(Date.now() + FORK_CLAIM_TTL_MS + 2000);
                    await run(async (ctx) => {
                        await ctx.db.patch("devices", device.deviceId, { lastSeenAt: Date.now() });
                    });

                    const result = (await fork(threadId, "fork-2")) as { started: boolean; threadId: string };

                    expect(result.started).toBe(true);
                    expect(result.threadId).not.toBe(begun.threadId);
                    expect(await rows("threads", { _id: begun.threadId })).toHaveLength(0);
                    expect(await rows("threads", { _id: result.threadId })).toHaveLength(1);
                    // The abandoned chat's link went with it; the finished fork before it and the new one are left, and the record is gone.
                    const children = await childrenOf(threadId);
                    const links = children.map((link) => link.threadId as string);

                    expect(links.toSorted((a, b) => a.localeCompare(b))).toStrictEqual(
                        [early.threadId, result.threadId].toSorted((a, b) => a.localeCompare(b)),
                    );
                    expect(await rows("acpSessions", { threadId: result.threadId })).toHaveLength(1);
                    expect(await rows("idempotencyClaims", { scope: "host-fork-child" })).toHaveLength(0);
                });

                it("keeps a fork that opened but whose answer was lost", async () => {
                    vi.useFakeTimers({ toFake: ["Date"] });

                    const { threadId } = await started();

                    await say(threadId, [["asked", "success", 0]]);

                    const begun = (await run(
                        async (ctx) => await ctx.runMutation(remote.beginHostFork, { clientId: "lost", threadId, userId: ownerId } as never),
                    )) as { open: Record<string, unknown>; threadId: string };

                    await run(
                        async (ctx) =>
                            await ctx.runMutation(remote.openHostFork, {
                                ...begun.open,
                                clientId: "lost",
                                forkOfThreadId: threadId,
                                threadId: begun.threadId,
                                userId: ownerId,
                            } as never),
                    );

                    // The open dropped its own record; one that is left (a copy of an older attempt's) must still not take an opened chat back.
                    await run(async (ctx) => {
                        await ctx.db.insert("idempotencyClaims", {
                            claimedAt: 1,
                            expiresAt: Date.now() + 24 * 60 * 60 * 1000,
                            key: `${ownerId}:${threadId}:old:1`,
                            result: begun.threadId,
                            scope: "host-fork-child",
                            userId: ownerId,
                        });
                    });
                    vi.setSystemTime(Date.now() + FORK_CLAIM_TTL_MS + 2000);

                    await fork(threadId, "fork-2").catch(() => undefined);
                    await run(async (ctx) => {
                        await ctx.runMutation(remote.sweepAbandonedHostForks as never, {} as never);
                    });

                    expect(await rows("threads", { _id: begun.threadId })).toHaveLength(1);
                    expect(await rows("acpSessions", { threadId: begun.threadId })).toHaveLength(1);
                    // The record of a chat that is a finished fork is dropped, not kept for the next pass.
                    expect(await rows("idempotencyClaims", { key: `${ownerId}:${threadId}:old:1`, scope: "host-fork-child" })).toHaveLength(0);
                });

                it("keeps the record of an abandoned chat whose cleanup failed, through a retry of the same click, for the sweep", async () => {
                    vi.useFakeTimers({ toFake: ["Date"] });

                    const { device, threadId } = await started();

                    await say(threadId, [["asked", "success", 0]]);

                    const begun = (await run(
                        async (ctx) => await ctx.runMutation(remote.beginHostFork, { clientId: "same-click", threadId, userId: ownerId } as never),
                    )) as { threadId: string };

                    vi.setSystemTime(Date.now() + FORK_CLAIM_TTL_MS + 2000);
                    await run(async (ctx) => {
                        await ctx.db.patch("devices", device.deviceId, { lastSeenAt: Date.now() });
                    });
                    registry.set(
                        "agent_threads:deleteThreadRelationship",
                        internalMutation
                            .input({ threadId: v.id("threads") })
                            .output(v.null())
                            .mutation(async () => {
                                throw new Error("cleanup failed");
                            }),
                    );

                    let retried: { threadId: string };

                    try {
                        // The same click comes back after the lapse; its cleanup of the abandoned chat fails, and the fork goes on.
                        retried = (await fork(threadId, "same-click")) as { threadId: string };
                    } finally {
                        registerModule(registry, "agent_threads", agentThreads);
                    }

                    expect(retried.threadId).not.toBe(begun.threadId);
                    // The new attempt did not replace the pointer to the abandoned chat: its record is still there, and the finished fork's is gone.
                    const records = await rows("idempotencyClaims", { scope: "host-fork-child" });

                    expect(records.map((record) => record.result)).toStrictEqual([begun.threadId]);

                    const [record] = records;

                    expect(
                        await harness.action(async (ctx: any) => await remote.reapAbandonedHostFork(ctx, { claimedAt: record!.claimedAt, key: record!.key })),
                    ).toBe(true);
                    expect(await rows("threads", { _id: begun.threadId })).toHaveLength(0);

                    const links = await rows("threadRelationships", { parentThreadId: threadId });

                    expect(links.map((link) => link.threadId)).toStrictEqual([retried.threadId]);
                    expect(await rows("idempotencyClaims", { scope: "host-fork-child" })).toHaveLength(0);
                });

                it("keeps the record while the discard has only scheduled the rest of the chat's deletion, until a later sweep sees the chat gone", async () => {
                    vi.useFakeTimers({ toFake: ["Date"] });

                    const { threadId } = await started();

                    await say(threadId, [["asked", "success", 0]]);

                    const begun = (await run(
                        async (ctx) => await ctx.runMutation(remote.beginHostFork, { clientId: "scheduled", threadId, userId: ownerId } as never),
                    )) as { threadId: string };

                    vi.setSystemTime(Date.now() + FORK_CLAIM_TTL_MS + 2000);

                    const [record] = await rows("idempotencyClaims", { scope: "host-fork-child" });
                    const reap = async () =>
                        await harness.action(async (ctx: any) => await remote.reapAbandonedHostFork(ctx, { claimedAt: record!.claimedAt, key: record!.key }));

                    // A discard that returns with the thread row still there: its first page stamps `deletingAt` as the real one does, then
                    // reports done without removing the row, and the scheduled continuation has not run (or failed when it did).
                    registry.set(
                        "agent_threads:_deletePageForThreadId",
                        internalMutation
                            .input({ cursor: v.optional(v.string()), threadId: v.id("threads") })
                            .output(v.object({ cursor: v.union(v.string(), v.null()), isDone: v.boolean() }))
                            .mutation(async ({ args, ctx }) => {
                                await ctx.db.patch("threads", args.threadId, { deletingAt: ctx.now });

                                return { cursor: null, isDone: true };
                            }),
                    );
                    registry.set(
                        "agent_threads:deleteAllForThreadIdAsync",
                        internalMutation
                            .input({ threadId: v.id("threads") })
                            .output(v.object({ isDone: v.boolean() }))
                            .mutation(async () => {
                                return { isDone: false };
                            }),
                    );

                    try {
                        expect(await reap()).toBe(false);
                    } finally {
                        registerModule(registry, "agent_threads", agentThreads);
                    }

                    // The chat is still there, marked as deleting, so the record stays for the sweep.
                    const [remaining, ...others] = await rows("threads", { _id: begun.threadId });

                    expect(others).toHaveLength(0);
                    expect(remaining?.deletingAt).toBeDefined();
                    expect(await rows("idempotencyClaims", { scope: "host-fork-child" })).toHaveLength(1);

                    // A later sweep finds the record again and, the deletion working this time, the chat goes and the record with it.
                    const swept = (await run(async (ctx) => await ctx.runMutation(remote.sweepAbandonedHostForks as never, {} as never))) as number;

                    expect(swept).toBe(1);
                    expect(await reap()).toBe(true);
                    expect(await rows("threads", { _id: begun.threadId })).toHaveLength(0);
                    expect(await rows("idempotencyClaims", { scope: "host-fork-child" })).toHaveLength(0);
                });

                it("forgets the record when the discard removes the chat", async () => {
                    vi.useFakeTimers({ toFake: ["Date"] });

                    const { threadId } = await started();

                    await say(threadId, [["asked", "success", 0]]);

                    const begun = (await run(
                        async (ctx) => await ctx.runMutation(remote.beginHostFork, { clientId: "complete", threadId, userId: ownerId } as never),
                    )) as { threadId: string };

                    vi.setSystemTime(Date.now() + FORK_CLAIM_TTL_MS + 2000);

                    const [record] = await rows("idempotencyClaims", { scope: "host-fork-child" });

                    expect(
                        await harness.action(async (ctx: any) => await remote.reapAbandonedHostFork(ctx, { claimedAt: record!.claimedAt, key: record!.key })),
                    ).toBe(true);
                    expect(await rows("threads", { _id: begun.threadId })).toHaveLength(0);
                    expect(await rows("idempotencyClaims", { scope: "host-fork-child" })).toHaveLength(0);
                });

                it("takes the abandoned chat back from the housekeeping sweep when nobody forks the chat again", async () => {
                    vi.useFakeTimers({ toFake: ["Date"] });

                    const { threadId } = await started();

                    await say(threadId, [["asked", "success", 0]]);

                    const begun = (await run(
                        async (ctx) => await ctx.runMutation(remote.beginHostFork, { clientId: "dead", threadId, userId: ownerId } as never),
                    )) as { threadId: string };
                    const sweep = async () => (await run(async (ctx) => await ctx.runMutation(remote.sweepAbandonedHostForks as never, {} as never))) as number;

                    // The attempt is still within its claim: nothing is scheduled.
                    expect(await sweep()).toBe(0);

                    vi.setSystemTime(Date.now() + FORK_CLAIM_TTL_MS + 2000);

                    expect(await sweep()).toBe(1);

                    const [record] = await rows("idempotencyClaims", { scope: "host-fork-child" });

                    expect(
                        await harness.action(async (ctx: any) => await remote.reapAbandonedHostFork(ctx, { claimedAt: record!.claimedAt, key: record!.key })),
                    ).toBe(true);

                    expect(await rows("threads", { _id: begun.threadId })).toHaveLength(0);
                    expect(await childrenOf(threadId)).toHaveLength(0);
                    expect(await sweep()).toBe(0);
                });

                describe("paging the sweep over many records", () => {
                    const BATCH = 20;
                    const LIVE_MS = 60 * 60 * 1000;
                    const keyOf = (index: number) => `${ownerId}:thread:c${String(index).padStart(3, "0")}`;
                    const sweep = async () => (await run(async (ctx) => await ctx.runMutation(remote.sweepAbandonedHostForks as never, {} as never))) as number;
                    // `count` records of abandoned attempts; those at `live` indexes still hold their attempt's claim.
                    const seed = async (count: number, live: (index: number) => boolean) => {
                        await run(async (ctx) => {
                            for (let index = 0; index < count; index += 1) {
                                const claimedAt = 1000 + index;

                                await ctx.db.insert("idempotencyClaims", {
                                    claimedAt,
                                    expiresAt: Date.now() + 10 * LIVE_MS,
                                    key: `${keyOf(index)}:${claimedAt}`,
                                    result: "orphan",
                                    scope: "host-fork-child",
                                    userId: ownerId,
                                });

                                if (live(index)) {
                                    await ctx.db.insert("idempotencyClaims", {
                                        claimedAt,
                                        expiresAt: Date.now() + LIVE_MS,
                                        key: keyOf(index),
                                        scope: "host-fork",
                                        userId: ownerId,
                                    });
                                }
                            }
                        });
                    };

                    it("reaches an orphan behind a full batch of live attempts, and again after the live ones lapse", async () => {
                        vi.useFakeTimers({ toFake: ["Date"] });

                        // The first batch is all live; the five after it are orphans.
                        await seed(BATCH + 5, (index) => index < BATCH);

                        // The live batch schedules nothing and does not end the walk: the next run reaches the orphans.
                        expect(await sweep()).toBe(0);
                        expect(await sweep()).toBe(5);

                        // The walk wrapped: the live attempts lapse and the first batch is reached from the start.
                        vi.setSystemTime(Date.now() + LIVE_MS + 1000);

                        expect(await sweep()).toBe(BATCH);
                        expect(await sweep()).toBe(5);
                        expect(await sweep()).toBe(BATCH);
                    });

                    it("visits every record over the cycle, one page a run, and wraps", async () => {
                        vi.useFakeTimers({ toFake: ["Date"] });

                        // One orphan per page (and one on the last, short page), the rest live.
                        const orphans = new Set([3, 22, 44]);

                        await seed(45, (index) => !orphans.has(index));

                        expect(await sweep()).toBe(1);
                        expect(await sweep()).toBe(1);
                        expect(await sweep()).toBe(1);
                        // Past the last record the cursor is gone, so the next run starts again from the first.
                        expect(await rows("idempotencyClaims", { scope: "host-fork-sweep" })).toHaveLength(0);
                        expect(await sweep()).toBe(1);
                        expect(await rows("idempotencyClaims", { scope: "host-fork-sweep" })).toHaveLength(1);
                    });

                    it("takes up exactly one page when the records fill it, with no empty run before the wrap", async () => {
                        vi.useFakeTimers({ toFake: ["Date"] });

                        await seed(BATCH, () => false);

                        expect(await sweep()).toBe(BATCH);
                        expect(await rows("idempotencyClaims", { scope: "host-fork-sweep" })).toHaveLength(0);
                        expect(await sweep()).toBe(BATCH);
                    });

                    it("starts again from the first record when the cursor has expired", async () => {
                        vi.useFakeTimers({ toFake: ["Date"] });

                        await seed(BATCH + 5, (index) => index < BATCH);

                        expect(await sweep()).toBe(0);

                        // A week on the cursor is ignored and the walk begins at the first page again: still live there, so nothing is
                        // scheduled (a walk that went on would reach the five orphans).
                        vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);

                        const liveClaims = await rows("idempotencyClaims", { scope: "host-fork" });

                        await run(async (ctx) => {
                            for (const liveClaim of liveClaims) {
                                await ctx.db.patch("idempotencyClaims", liveClaim._id, { expiresAt: Date.now() + LIVE_MS });
                            }
                        });

                        expect(await sweep()).toBe(0);
                        expect(await rows("idempotencyClaims", { scope: "host-fork-sweep" })).toHaveLength(1);
                    });

                    it("does not schedule the record of a finished fork", async () => {
                        vi.useFakeTimers({ toFake: ["Date"] });

                        const { threadId } = await started();

                        await say(threadId, [["asked", "success", 0]]);

                        const begun = (await run(
                            async (ctx) => await ctx.runMutation(remote.beginHostFork, { clientId: "finished", threadId, userId: ownerId } as never),
                        )) as { open: Record<string, unknown>; threadId: string };

                        await run(
                            async (ctx) =>
                                await ctx.runMutation(remote.openHostFork, {
                                    ...begun.open,
                                    clientId: "finished",
                                    forkOfThreadId: threadId,
                                    threadId: begun.threadId,
                                    userId: ownerId,
                                } as never),
                        );
                        vi.setSystemTime(Date.now() + FORK_CLAIM_TTL_MS + 2000);

                        // The open dropped the record in its own transaction, and its claim has lapsed: there is nothing to schedule.
                        expect(await sweep()).toBe(0);
                        expect(await rows("threads", { _id: begun.threadId })).toHaveLength(1);
                    });
                });

                it("keeps the record through the claim purge on an idle shard until a later sweep cleans the chat up", async () => {
                    vi.useFakeTimers({ toFake: ["Date"] });

                    const { threadId } = await started();

                    await say(threadId, [["asked", "success", 0]]);

                    const begun = (await run(
                        async (ctx) => await ctx.runMutation(remote.beginHostFork, { clientId: "idle", threadId, userId: ownerId } as never),
                    )) as { threadId: string };
                    const sweep = async () => (await run(async (ctx) => await ctx.runMutation(remote.sweepAbandonedHostForks as never, {} as never))) as number;
                    const purge = async () => await run(async (ctx) => await ctx.runMutation(purgeExpiredClaims, {}));

                    // (a) A sweep inside the attempt's claim leaves the record alone.
                    expect(await sweep()).toBe(0);
                    expect(await rows("idempotencyClaims", { scope: "host-fork-child" })).toHaveLength(1);

                    // The shard then sits idle for over ten years; the purge runs before any sweep finds the lapsed claim.
                    vi.setSystemTime(Date.now() + PAST_TEN_YEARS_MS);
                    await purge();

                    expect(await rows("idempotencyClaims", { scope: "host-fork-child" })).toHaveLength(1);
                    // The record has no time to lapse at, so no clock selects it for the purge.
                    const kept = await rows("idempotencyClaims", { scope: "host-fork-child" });

                    expect(kept.map((entry) => entry.expiresAt)).toStrictEqual([Number.MAX_SAFE_INTEGER]);
                    // The attempt's own claim is purged, as any lapsed one is.
                    expect(await rows("idempotencyClaims", { scope: "host-fork" })).toHaveLength(0);

                    // (b) The later sweep still finds the record and takes the chat back with its link.
                    expect(await sweep()).toBe(1);

                    const [record] = await rows("idempotencyClaims", { scope: "host-fork-child" });

                    expect(
                        await harness.action(async (ctx: any) => await remote.reapAbandonedHostFork(ctx, { claimedAt: record!.claimedAt, key: record!.key })),
                    ).toBe(true);
                    expect(await rows("threads", { _id: begun.threadId })).toHaveLength(0);
                    expect(await childrenOf(threadId)).toHaveLength(0);
                    expect(await rows("idempotencyClaims", { scope: "host-fork-child" })).toHaveLength(0);
                });

                it("keeps the record through the purge when the cleanup fails, and does not keep that of a finished fork", async () => {
                    vi.useFakeTimers({ toFake: ["Date"] });

                    const { threadId } = await started();

                    await say(threadId, [["asked", "success", 0]]);

                    const dead = (await run(
                        async (ctx) => await ctx.runMutation(remote.beginHostFork, { clientId: "dead", threadId, userId: ownerId } as never),
                    )) as { threadId: string };
                    const finished = (await run(
                        async (ctx) => await ctx.runMutation(remote.beginHostFork, { clientId: "done", threadId, userId: ownerId } as never),
                    )) as { open: Record<string, unknown>; threadId: string };

                    // (c) The open of a finished fork drops its own record in its transaction.
                    await run(
                        async (ctx) =>
                            await ctx.runMutation(remote.openHostFork, {
                                ...finished.open,
                                clientId: "done",
                                forkOfThreadId: threadId,
                                threadId: finished.threadId,
                                userId: ownerId,
                            } as never),
                    );
                    const afterOpen = await rows("idempotencyClaims", { scope: "host-fork-child" });

                    expect(afterOpen.map((record) => record.result)).toStrictEqual([dead.threadId]);

                    vi.setSystemTime(Date.now() + PAST_TEN_YEARS_MS);
                    await run(async (ctx) => await ctx.runMutation(purgeExpiredClaims, {}));

                    const [record] = await rows("idempotencyClaims", { scope: "host-fork-child" });

                    registry.set(
                        "agent_threads:deleteThreadRelationship",
                        internalMutation
                            .input({ threadId: v.id("threads") })
                            .output(v.null())
                            .mutation(async () => {
                                throw new Error("cleanup failed");
                            }),
                    );

                    try {
                        await harness
                            .action(async (ctx: any) => await remote.reapAbandonedHostFork(ctx, { claimedAt: record!.claimedAt, key: record!.key }))
                            .catch(() => undefined);
                    } finally {
                        registerModule(registry, "agent_threads", agentThreads);
                    }

                    // A failed cleanup keeps the record for the next sweep, and the finished fork's chat is never touched.
                    const kept = await rows("idempotencyClaims", { scope: "host-fork-child" });

                    expect(kept.map((entry) => entry.result)).toStrictEqual([dead.threadId]);
                    expect(await rows("threads", { _id: finished.threadId })).toHaveLength(1);
                });
            });

            it("hands a restored fork whose start lapsed the copied history as its first turn's context, as a fork that did not fork is", async () => {
                vi.useFakeTimers({ toFake: ["Date"] });

                const { device, threadId } = await started();

                await say(threadId, [["asked", "success", 0]]);

                const result = (await fork(threadId)) as { threadId: string };

                await claim(device, await startCallId(result.threadId));
                await run(async (ctx) => {
                    await endHostThread(ctx, (await ctx.db.get("threads", result.threadId)) as never, Date.now());
                    await restoreHostThread(ctx, (await ctx.db.get("threads", result.threadId)) as never, Date.now());
                });

                const [start] = await rows("deviceCalls", { threadId: result.threadId, toolName: "acp_start" });

                vi.setSystemTime((start?.deadline as number) + 2000);
                await check(await startCallId(result.threadId));
                await run(async (ctx) => {
                    await ctx.db.patch("devices", device.deviceId, { lastSeenAt: Date.now() });
                });

                expect(await outcomeOfSend(result.threadId, "carry on")).toBe("sent");

                const [session] = await rows("acpSessions", { threadId: result.threadId });
                const [call] = await rows("deviceCalls", { threadId: result.threadId, toolName: "acp_send" });
                const { text } = JSON.parse(call?.input as string) as { text: string };

                // The agent never held the copied conversation, so the first turn carries it, and the chat says it started fresh.
                expect(text).toContain("asked");
                expect(text).toContain("carry on");
                // The call is signed with the taint the settlement wrote, not the session as it was read before.
                expect(call?.taintedBy).toEqual(["web", "device"]);
                expect(session?.awaitingForkResult).toBeUndefined();
                expect(session?.forkFallbackAt).toBeDefined();
                expect(session?.taintedBy).toEqual(["web", "device"]);
                expect(await fieldOf(result.threadId, "hasHandoff")).toBe(true);
                expect((await rows("threadRelationships", { branchType: "branch", threadId: result.threadId })) as Row[]).toHaveLength(0);
            });

            it("finds a deleted fork's start without walking the computer's call history, so an undo on a busy computer still restores", async () => {
                const { device, threadId } = await started();

                // A busy computer: many answered calls that sort ahead of the fork's start.
                await run(async (ctx) => {
                    for (let index = 0; index < 40; index += 1) {
                        await ctx.db.insert("deviceCalls", {
                            createdAt: 1 + index,
                            deadline: 2 + index,
                            deviceId: device.deviceId,
                            deviceName: "Laptop",
                            envelope: "",
                            input: "",
                            signature: "",
                            status: "completed",
                            taintedBy: [],
                            threadId,
                            toolName: "acp_send",
                            userId: ownerId,
                        });
                    }
                });

                const result = (await fork(threadId)) as { threadId: string };
                const startId = await startCallId(result.threadId);

                await claim(device, startId);
                await accept(device, startId);
                expect(await startCallOf(result.threadId)).toMatchObject({ status: "completed" });

                await run(async (ctx) => {
                    await endHostThread(ctx, (await ctx.db.get("threads", result.threadId)) as never, Date.now());
                });

                // The plan of every lookup of the start call: reading it off the computer's completed calls would scan all of them.
                const plans: string[] = [];
                const { prepare } = DatabaseSync.prototype;
                const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function planningPrepare(this: DatabaseSync, sql: string) {
                    if (sql.includes('FROM "deviceCalls"') && sql.includes("$.toolName") && sql.includes("$.threadId")) {
                        const plan = prepare.call(this, `EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[];

                        plans.push(plan.map((step) => step.detail).join(" | "));
                    }

                    return prepare.call(this, sql);
                });

                try {
                    await run(async (ctx) => {
                        await restoreHostThread(ctx, (await ctx.db.get("threads", result.threadId)) as never, Date.now());
                    });
                    // The restored fork waits on its answered start, which a send into it reads again.
                    expect(await outcomeOfSend(result.threadId)).toBe("session_starting");
                } finally {
                    spy.mockRestore();
                }

                expect(await sessionStatusOf(result.threadId)).toBe("offline");
                expect(plans.length).toBeGreaterThanOrEqual(2);

                for (const plan of plans) {
                    expect(plan).toContain("deviceCalls_by_userId_createdAt");
                    expect(plan).not.toContain("deviceCalls_by_deviceId_status");
                }
            });

            it("does not answer session_starting for good for a restored fork whose start expired without the agent opening", async () => {
                vi.useFakeTimers({ toFake: ["Date"] });

                const { device, threadId } = await started();
                const result = (await fork(threadId)) as { threadId: string };

                await claim(device, await startCallId(result.threadId));
                await run(async (ctx) => {
                    await endHostThread(ctx, (await ctx.db.get("threads", result.threadId)) as never, Date.now());
                    await restoreHostThread(ctx, (await ctx.db.get("threads", result.threadId)) as never, Date.now());
                });
                expect(await sessionStatusOf(result.threadId)).toBe("offline");
                // The start was taken and may still be answered: the chat waits for the agent's report.
                expect(await outcomeOfSend(result.threadId)).toBe("session_starting");

                // The start's deadline passes with no open report: nothing will answer it, so the wait is over.
                const [start] = await rows("deviceCalls", { threadId: result.threadId, toolName: "acp_start" });

                vi.setSystemTime((start?.deadline as number) + 2000);
                await check(await startCallId(result.threadId));
                await run(async (ctx) => {
                    await ctx.db.patch("devices", device.deviceId, { lastSeenAt: Date.now() });
                });

                // The wait is over (nothing will answer it), so the chat takes the turn.
                expect(await outcomeOfSend(result.threadId)).toBe("sent");
            });

            it("leaves a restored fork ended when its start was taken but had lapsed by the restore, and does not hold the source for it", async () => {
                vi.useFakeTimers({ toFake: ["Date"] });

                const { device, threadId } = await started();
                const result = (await fork(threadId)) as { threadId: string };
                const startId = await startCallId(result.threadId);

                // The computer took the start and answered it, then the chat was trashed before the agent opened.
                await claim(device, startId);
                await accept(device, startId);
                await run(async (ctx) => {
                    await endHostThread(ctx, (await ctx.db.get("threads", result.threadId)) as never, Date.now());
                });

                // The restore comes after the answer's grace: the agent can no longer open, so the session must not wait for it.
                vi.setSystemTime(Date.now() + START_GRACE_MS + DEVICE_CALL_DEADLINE_MS + 2000);
                await run(async (ctx) => {
                    await ctx.db.patch("devices", device.deviceId, { lastSeenAt: Date.now() });
                });
                await run(async (ctx) => {
                    await restoreHostThread(ctx, (await ctx.db.get("threads", result.threadId)) as never, Date.now());
                });

                expect(await sessionStatusOf(result.threadId)).toBe("ended");
                expect(await outcomeOfSend(result.threadId, "carry on")).not.toBe("session_starting");
                expect(await outcomeOfSend(threadId)).toBe("sent");
                // The message sent to the restored chat opened a fresh session beside the ended one: neither holds the source.
                expect(await rows("acpSessions", { threadId: result.threadId })).toEqual([
                    expect.not.objectContaining({ forkSourceThreadId: expect.anything() }),
                    expect.not.objectContaining({ forkSourceThreadId: expect.anything() }),
                ]);
            });

            it("takes back a fork's branch link when the computer closes it before its agent ever opened", async () => {
                const { device, threadId } = await started();
                const result = (await fork(threadId)) as { threadId: string };
                const [opening] = await rows("acpSessions", { threadId: result.threadId });

                expect(await rows("threadRelationships", { branchType: "branch", threadId: result.threadId })).toHaveLength(1);
                await run(
                    async (ctx) =>
                        await ctx.runMutation(applyHostEvents, {
                            close: true,
                            deviceId: device.deviceId,
                            events: [],
                            sessionId: opening?.hostSessionId as string,
                        }),
                );

                // Its agent never held the source's conversation, so the chat is not a branch of it.
                expect(await sessionStatusOf(result.threadId)).toBe("ended");
                expect(await rows("threadRelationships", { branchType: "branch", threadId: result.threadId })).toHaveLength(0);
            });

            // A session row to insert beside `opening`: the same computer, folder and agent, with none of its identity or fork wait.
            const newerSessionLike = (opening: Row): Row =>
                Object.fromEntries(
                    Object.entries(opening).filter(([key]) => !["_creationTime", "_id", "awaitingForkResult", "forkSourceThreadId"].includes(key)),
                );

            it("takes back a failed fork's branch link when its report comes after a newer session became the chat's own, so that session is not shown as a fork", async () => {
                const { device, threadId } = await started();
                const result = (await fork(threadId)) as { threadId: string };
                const [opening] = await rows("acpSessions", { threadId: result.threadId });

                expect(await rows("threadRelationships", { branchType: "branch", threadId: result.threadId })).toHaveLength(1);

                // A fresh agent session opened in the chat since (a switch of agent): it is the newest, so the fork's own session is not current.
                await run(async (ctx) => {
                    await ctx.db.insert("acpSessions", {
                        ...newerSessionLike(opening as Row),
                        hostSessionId: "fresh-after-failed-fork",
                        status: "idle",
                    } as never);
                });
                await run(
                    async (ctx) =>
                        await ctx.runMutation(applyHostEvents, {
                            deviceId: device.deviceId,
                            events: [{ ...SESSION_OPEN, fork: { forked: false, reason: "fork_failed" } }],
                            sessionId: opening?.hostSessionId as string,
                        }),
                );

                expect(await rows("threadRelationships", { branchType: "branch", threadId: result.threadId })).toHaveLength(0);
                // The wait is over as well, and the divider and handoff belong to the session the chat runs on, so none is written here.
                const [reported] = await rows("acpSessions", { hostSessionId: opening?.hostSessionId as string });

                expect(reported?.awaitingForkResult).toBeUndefined();
                expect(await fieldOf(result.threadId, "hasHandoff")).toBeUndefined();
            });

            it("keeps a fork's branch link when the agent did fork, whichever session is current by then", async () => {
                const { device, threadId } = await started();
                const result = (await fork(threadId)) as { threadId: string };
                const [opening] = await rows("acpSessions", { threadId: result.threadId });

                await run(async (ctx) => {
                    await ctx.db.insert("acpSessions", { ...newerSessionLike(opening as Row), hostSessionId: "after-fork", status: "idle" } as never);
                });
                await run(
                    async (ctx) =>
                        await ctx.runMutation(applyHostEvents, {
                            deviceId: device.deviceId,
                            events: [{ ...SESSION_OPEN, fork: { forked: true } }],
                            sessionId: opening?.hostSessionId as string,
                        }),
                );

                expect(await rows("threadRelationships", { branchType: "branch", threadId: result.threadId })).toHaveLength(1);
            });

            it("clears a fork's wait when its agent opened while the chat was deleted, so the restored chat is not held for it", async () => {
                const { device, threadId } = await started();
                const result = (await fork(threadId)) as { threadId: string };

                await claim(device, await startCallId(result.threadId));
                await run(async (ctx) => {
                    await endHostThread(ctx, (await ctx.db.get("threads", result.threadId)) as never, Date.now());
                });

                const [opening] = await rows("acpSessions", { threadId: result.threadId });

                await run(
                    async (ctx) =>
                        await ctx.runMutation(applyHostEvents, {
                            deviceId: device.deviceId,
                            events: [{ ...SESSION_OPEN, fork: { forked: true } }],
                            sessionId: opening?.hostSessionId as string,
                        }),
                );
                await run(async (ctx) => {
                    await restoreHostThread(ctx, (await ctx.db.get("threads", result.threadId)) as never, Date.now());
                });
                const [after] = await rows("acpSessions", { threadId: result.threadId });

                expect(after?.awaitingForkResult).toBeUndefined();
                expect(await sessionStatusOf(result.threadId)).toBe("offline");
                expect(await outcomeOfSend(threadId)).toBe("sent");
            });

            it("takes a fork's start back with its chat when the computer has not taken it, but not an ordinary chat's", async () => {
                const { device, threadId } = await started();
                const result = (await fork(threadId)) as { threadId: string };

                expect(await startCallOf(result.threadId)).toMatchObject({ status: "pending" });
                await run(async (ctx) => {
                    await endHostThread(ctx, (await ctx.db.get("threads", result.threadId)) as never, Date.now());
                });
                // A host that comes back finds nothing to claim for the deleted chat.
                expect(await startCallOf(result.threadId)).toMatchObject({ error: "The chat was deleted", status: "expired" });
                await expect(claim(device, await startCallId(result.threadId))).resolves.toEqual({ claimed: false });

                // The source chat's own start, still waiting for the computer, is left alone by a delete of another chat.
                expect(await startCallOf(threadId)).toMatchObject({ status: "pending" });
            });

            it("takes the start back when the chat is discarded after its queueing committed and its answer was lost, so the computer cannot start it", async () => {
                const { device, threadId } = await started();

                await say(threadId, [["asked", "success", 0]]);

                // The queueing committed; the action never heard (a timeout) and takes the new chat back, as `discardNewThread` does.
                const begun = (await run(
                    async (ctx) => await ctx.runMutation(remote.beginHostFork, { clientId: "lost-answer", threadId, userId: ownerId } as never),
                )) as { open: Record<string, unknown>; threadId: string };

                await run(
                    async (ctx) =>
                        await ctx.runMutation(remote.openHostFork, {
                            ...begun.open,
                            clientId: "lost-answer",
                            forkOfThreadId: threadId,
                            threadId: begun.threadId,
                            userId: ownerId,
                        } as never),
                );
                expect(await startCallOf(begun.threadId)).toMatchObject({ status: "pending" });

                await run(async (ctx) => await ctx.runMutation(agentThreads._deletePageForThreadId, { threadId: begun.threadId } as never));

                expect(await startCallOf(begun.threadId)).toMatchObject({ error: "The chat was deleted", status: "expired" });
                await expect(claim(device, await startCallId(begun.threadId))).resolves.toEqual({ claimed: false });
            });

            it("keeps the start of an ordinary chat that was deleted, which a restore may still need", async () => {
                const { threadId } = await started();

                await run(async (ctx) => {
                    await endHostThread(ctx, (await ctx.db.get("threads", threadId)) as never, Date.now());
                });
                expect(await startCallOf(threadId)).toMatchObject({ status: "pending" });
            });

            it("holds a worker's message to a chat while a fork of it is undecided, without counting it as a failed try", async () => {
                const { threadId } = await started();

                await fork(threadId);

                const refused = await run(
                    async (ctx) =>
                        await sendHostRunTurn(ctx, { childThreadId: threadId, clientId: "typed", task: "carry on", userId: ownerId } as never, Date.now()),
                );

                expect(refused).toMatchObject({ holdsSession: true, retry: true });
                expect(await rows("deviceCalls", { toolName: "acp_send" })).toHaveLength(0);
            });

            it("still waits on a fork whose start is yet to be taken", async () => {
                const { threadId } = await started();

                await fork(threadId);
                expect(await outcomeOfSend(threadId)).toBe("fork_pending");
            });

            // 25 forks of the chat, each with a session that has already said whether it forked.
            const insertDecidedForks = async (device: Device, threadId: string, count: number): Promise<void> => {
                await run(async (ctx) => {
                    for (let index = 0; index < count; index += 1) {
                        const child = await ctx.db.insert("threads", {
                            runner: "host",
                            status: "active",
                            title: `fork ${String(index)}`,
                            userId: ownerId,
                        } as never);

                        await ctx.db.insert("threadRelationships", {
                            branchType: "branch",
                            createdAt: 0,
                            parentThreadId: threadId,
                            threadId: child,
                            userId: ownerId,
                        } as never);
                        await ctx.db.insert("acpSessions", {
                            agentKey: "claude",
                            agentLabel: "Claude Code",
                            createdAt: 0,
                            deviceId: device.deviceId,
                            folderId: "f1",
                            folderLabel: "neore",
                            hostSessionId: `host-fork-${String(index)}`,
                            status: "idle",
                            threadId: child,
                            updatedAt: 0,
                            userId: ownerId,
                        } as never);
                    }
                });
            };

            it("still finds an undecided fork among many forks that have decided", async () => {
                const { device, threadId } = await started();

                await insertDecidedForks(device, threadId, 25);

                const result = (await fork(threadId)) as { threadId: string };

                expect(await outcomeOfSend(threadId)).toBe("fork_pending");
                expect(await rows("acpSessions", { threadId: result.threadId })).toMatchObject([{ forkSourceThreadId: threadId }]);
            });

            it("reads only the forks still waiting, never each fork a chat ever had", async () => {
                const { device, threadId } = await started();

                await insertDecidedForks(device, threadId, 25);

                const reads: string[] = [];
                const answer = await run(async (ctx) => {
                    // Counts every read of a fork's link or session: the check may read the waiting forks and nothing else.
                    const counted = (table: string, target: Row): Row =>
                        new Proxy(target, {
                            get: (inner, method) => {
                                const member = inner[method as string];

                                return typeof member === "function"
                                    ? (...args: unknown[]) => {
                                          reads.push(`${table}.${String(method)}`);

                                          return member.apply(inner, args);
                                      }
                                    : member;
                            },
                        });
                    const db = new Proxy(ctx.db, {
                        get: (inner, key) =>
                            key === "acpSessions" || key === "threadRelationships" ? counted(String(key), inner[key as string]) : inner[key as string],
                    });

                    return await hasUndecidedFork({ ...ctx, db } as never, threadId as never);
                });

                expect(answer).toBe(false);
                expect(reads).toEqual(["acpSessions.findMany"]);
            });

            it("clears the mark when the fork's agent reports, and when its session ends by any path", async () => {
                const { device, threadId } = await started();
                const decided = (await fork(threadId, "fork-a")) as { threadId: string };
                const [opening] = await rows("acpSessions", { threadId: decided.threadId });

                expect(opening).toMatchObject({ awaitingForkResult: true, forkSourceThreadId: threadId });
                await run(
                    async (ctx) =>
                        await ctx.runMutation(applyHostEvents, {
                            deviceId: device.deviceId,
                            events: [{ ...SESSION_OPEN, fork: { forked: true } }],
                            sessionId: opening?.hostSessionId as string,
                        }),
                );
                expect(await rows("acpSessions", { threadId: decided.threadId })).toEqual([
                    expect.not.objectContaining({ forkSourceThreadId: expect.anything() }),
                ]);

                // A fork's session ended by the desktop closing it: the source is no longer held for it, and the mark is gone.
                const closed = (await fork(threadId, "fork-b")) as { threadId: string };

                expect(await outcomeOfSend(threadId)).toBe("fork_pending");

                const [closing] = await rows("acpSessions", { threadId: closed.threadId });

                await run(
                    async (ctx) =>
                        await ctx.runMutation(applyHostEvents, {
                            close: true,
                            deviceId: device.deviceId,
                            events: [],
                            sessionId: closing?.hostSessionId as string,
                        }),
                );
                expect(await sessionStatusOf(closed.threadId)).toBe("ended");
                expect(await rows("acpSessions", { threadId: closed.threadId })).toEqual([
                    expect.not.objectContaining({ forkSourceThreadId: expect.anything() }),
                ]);
                // Not held for a fork: the send gets as far as queueing, where the computer's open-call budget (the three starts still waiting on it) refuses it.
                expect(await rows("deviceCalls", { status: "pending", toolName: "acp_start" })).toHaveLength(MAX_OPEN_ACP_CALLS_PER_DEVICE);
                expect(await outcomeOfSend(threadId)).toBe("busy");
            });

            it("does not let a fork whose ended session still carries the mark block its source, and clears the mark", async () => {
                const { threadId } = await started();
                const result = (await fork(threadId)) as { threadId: string };
                const [session] = await rows("acpSessions", { threadId: result.threadId });

                // An ending that left the mark behind (a row written before the mark was removed on every ending).
                await run(async (ctx) => {
                    await ctx.db.patch("acpSessions", session!._id, { status: "ended" });
                });
                expect(await outcomeOfSend(threadId)).toBe("sent");
                expect(await rows("acpSessions", { threadId: result.threadId })).toEqual([
                    expect.not.objectContaining({ forkSourceThreadId: expect.anything() }),
                ]);
            });
        });

        // Restored forks (`offline`, still waiting on their report) whose start call is gone: each one's wait has lapsed.
        const insertLapsedForks = async (device: { deviceId: string }, threadId: string, count: number) => {
            await run(async (ctx) => {
                for (let index = 0; index < count; index += 1) {
                    const child = await ctx.db.insert("threads", {
                        runner: "host",
                        status: "active",
                        title: `lapsed ${String(index)}`,
                        userId: ownerId,
                    } as never);

                    await ctx.db.insert("acpSessions", {
                        agentKey: "claude",
                        agentLabel: "Claude Code",
                        awaitingForkResult: true,
                        createdAt: 0,
                        deviceId: device.deviceId,
                        folderId: "f1",
                        folderLabel: "neore",
                        forkSourceThreadId: threadId,
                        hostSessionId: `host-lapsed-${String(index)}`,
                        status: "offline",
                        threadId: child,
                        updatedAt: 0,
                        userId: ownerId,
                    } as never);
                }
            });
        };
        const markedForks = async (threadId: string) => {
            const marked = await rows("acpSessions", { forkSourceThreadId: threadId });

            return marked.length;
        };
        const BATCH = PENDING_FORKS_MAX_PAGES * 20;

        it("drains many stale fork marks over a few prompts, refusing each one that left marks it did not examine, then accepts", async () => {
            const { device, threadId } = await started();
            const lapsed = BATCH * 2 + 50;

            await insertLapsedForks(device, threadId, lapsed);
            expect(await markedForks(threadId)).toBe(lapsed);

            // Each check clears one bounded batch and, with marks still left unexamined, answers pending rather than clear.
            expect(await outcomeOfSend(threadId)).toBe("fork_pending");
            expect(await markedForks(threadId)).toBe(lapsed - BATCH);
            expect(await outcomeOfSend(threadId)).toBe("fork_pending");
            expect(await markedForks(threadId)).toBe(lapsed - BATCH * 2);
            // The last batch reaches the end of the list: nothing is left unexamined, so the prompt is accepted.
            expect(await outcomeOfSend(threadId)).toBe("sent");
            expect(await markedForks(threadId)).toBe(0);
        });

        it("accepts a prompt when exactly one bounded batch of stale marks is all there is, without a refusal first", async () => {
            const { device, threadId } = await started();

            await insertLapsedForks(device, threadId, BATCH);
            expect(await outcomeOfSend(threadId)).toBe("sent");
            expect(await markedForks(threadId)).toBe(0);
        });

        it("refuses the source's prompt while a live undecided fork sits behind more stale marks than one check reads, until it is decided", async () => {
            const { device, threadId } = await started();

            await insertLapsedForks(device, threadId, BATCH + 1);

            const live = (await fork(threadId)) as { threadId: string };

            // 101 stale marks, then one live fork: the first check clears 100 stale marks and never reaches the live one.
            expect(await markedForks(threadId)).toBe(BATCH + 2);
            expect(await outcomeOfSend(threadId)).toBe("fork_pending");
            expect(await markedForks(threadId)).toBe(2);
            // The last stale mark is cleared and the live fork is found: still refused, and it stays marked.
            expect(await outcomeOfSend(threadId)).toBe("fork_pending");
            expect(await rows("acpSessions", { forkSourceThreadId: threadId })).toMatchObject([{ threadId: live.threadId }]);
            expect(await outcomeOfSend(threadId)).toBe("fork_pending");

            // Decided: the agent reports, the mark goes, and the source takes the prompt.
            const [opening] = await rows("acpSessions", { threadId: live.threadId });

            await run(
                async (ctx) =>
                    await ctx.runMutation(applyHostEvents, {
                        deviceId: device.deviceId,
                        events: [{ ...SESSION_OPEN, fork: { forked: true } }],
                        sessionId: opening?.hostSessionId as string,
                    }),
            );
            expect(await outcomeOfSend(threadId)).toBe("sent");
        });

        describe("where the source is filed when the fork's session is queued", () => {
            const joinOrganization = async (organizationId: string) => {
                await run(async (ctx) => {
                    await ctx.db.insert("member", { createdAt: 0, organizationId, role: "member", userId: ownerId });
                    await ctx.db.insert("organizationPolicies", {
                        document: JSON.stringify({ permissionCap: "auto", schemaVersion: 1 }),
                        organizationId,
                        revision: 1,
                        schemaVersion: 1,
                        updatedAt: Date.now(),
                    });
                });
            };
            const newProject = async (fields: Record<string, unknown>): Promise<string> =>
                (await run(async (ctx) => await ctx.db.insert("projects", { createdAt: 0, title: "Billing", userId: ownerId, ...fields }))) as string;
            const patchThread = async (id: string, fields: Record<string, unknown>) => {
                await run(async (ctx) => {
                    await ctx.db.patch("threads", id, fields);
                });
            };
            const openOf = async (begun: Awaited<ReturnType<typeof begin>>, threadId: string, clientId: string) =>
                await run(
                    async (ctx) =>
                        await ctx.runMutation(remote.openHostFork, {
                            ...begun.open,
                            clientId,
                            forkOfThreadId: threadId,
                            threadId: begun.threadId,
                            userId: ownerId,
                        } as never),
                );

            it.each([
                [
                    "no project and no organization",
                    async (): Promise<Record<string, unknown>> => {
                        return {};
                    },
                ],
                [
                    "only the organization that caps it",
                    async (): Promise<Record<string, unknown>> => {
                        await joinOrganization("org-a");

                        return { capOrganizationId: "org-a" };
                    },
                ],
                [
                    "a personal project",
                    async (): Promise<Record<string, unknown>> => {
                        return { projectId: await newProject({}) };
                    },
                ],
                [
                    "an organization's project",
                    async (): Promise<Record<string, unknown>> => {
                        await joinOrganization("org-a");

                        return { projectId: await newProject({ organizationId: "org-a" }) };
                    },
                ],
            ])("queues the session of a source filed under %s, which has not moved", async (_name, filing) => {
                const { threadId } = await started();

                await patchThread(threadId, await filing());

                const begun = await begin(threadId, "unmoved");

                await openOf(begun, threadId, "unmoved");
                expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(2);
            });

            it("keeps a chat that is only capped by an organization out of that organization's list when it is forked", async () => {
                const { threadId } = await started();

                await joinOrganization("org-a");
                await patchThread(threadId, { capOrganizationId: "org-a" });

                const result = (await fork(threadId, "capped")) as { threadId: string };
                const [child] = await rows("threads", { _id: result.threadId });

                expect(child?.organizationId).toBeUndefined();
                expect(child?.capOrganizationId).toBe("org-a");
            });

            it("still refuses a fork of a source capped by an organization whose cap no longer allows an agent on a computer", async () => {
                const { threadId } = await started();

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
                await patchThread(threadId, { capOrganizationId: "org-a" });
                await expect(fork(threadId, "cap-ask")).rejects.toThrow("does not allow agents");
            });

            it("files the fork of a chat filed under an organization under it, with no separate cap", async () => {
                const { threadId } = await started();

                await joinOrganization("org-a");
                await patchThread(threadId, { organizationId: "org-a" });

                const result = (await fork(threadId, "filed")) as { threadId: string };
                const [child] = await rows("threads", { _id: result.threadId });

                expect(child?.organizationId).toBe("org-a");
                expect(child?.capOrganizationId).toBeUndefined();
            });

            it("refuses a source moved to another project after the fork began, and queues nothing", async () => {
                const { threadId } = await started();
                const first = await newProject({});
                const second = await newProject({});

                await patchThread(threadId, { projectId: first });

                const begun = await begin(threadId, "moved");

                await patchThread(threadId, { projectId: second });
                await expect(openOf(begun, threadId, "moved")).rejects.toThrow("moved to another project");
                expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
            });

            it("refuses a source moved out of its project after the fork began", async () => {
                const { threadId } = await started();

                await patchThread(threadId, { projectId: await newProject({}) });

                const begun = await begin(threadId, "removed");

                await patchThread(threadId, { projectId: null });
                await expect(openOf(begun, threadId, "removed")).rejects.toThrow("moved to another project");
                expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
            });

            it("refuses a source moved to another organization after the fork began", async () => {
                const { threadId } = await started();

                await joinOrganization("org-a");
                await joinOrganization("org-b");
                await patchThread(threadId, { organizationId: "org-a" });

                const begun = await begin(threadId, "space");

                await patchThread(threadId, { organizationId: "org-b" });
                await expect(openOf(begun, threadId, "space")).rejects.toThrow("moved to another space");
                expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
            });

            it("refuses to begin a fork of a team chat for an owner who is not on the team, before anything is written", async () => {
                const { threadId } = await started();

                await patchThread(threadId, { teamId: "team-1" });

                const threadsBefore = await rows("threads");

                await expect(begin(threadId, "not-on-team")).rejects.toThrow("no longer a member");
                expect(await rows("threads")).toHaveLength(threadsBefore.length);
                expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
                expect(await rows("acpSessions")).toHaveLength(1);
            });

            it("refuses a team chat's fork whose owner left the team after the fork began, and queues nothing", async () => {
                const { threadId } = await started();
                const membership = (await run(async (ctx) => await ctx.db.insert("teamMember", { createdAt: 0, teamId: "team-1", userId: ownerId }))) as string;

                await patchThread(threadId, { teamId: "team-1" });

                const begun = await begin(threadId, "left-team");

                await run(async (ctx) => {
                    await ctx.db.delete("teamMember", membership);
                });
                await expect(openOf(begun, threadId, "left-team")).rejects.toThrow("no longer a member");
                expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
            });

            it("refuses a fork whose source moved to another team after the fork began", async () => {
                const { threadId } = await started();

                await run(async (ctx) => {
                    await ctx.db.insert("teamMember", { createdAt: 0, teamId: "team-1", userId: ownerId });
                    await ctx.db.insert("teamMember", { createdAt: 0, teamId: "team-2", userId: ownerId });
                });
                await patchThread(threadId, { teamId: "team-1" });

                const begun = await begin(threadId, "other-team");

                await patchThread(threadId, { teamId: "team-2" });
                await expect(openOf(begun, threadId, "other-team")).rejects.toThrow("moved to another team");
                expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
            });

            it("refuses a fork whose project left its organization after the fork began", async () => {
                const { threadId } = await started();

                await joinOrganization("org-a");

                const projectId = await newProject({ organizationId: "org-a" });

                await patchThread(threadId, { projectId });

                const begun = await begin(threadId, "left");

                await run(async (ctx) => {
                    await ctx.db.patch("projects", projectId, { organizationId: "" });
                });
                await expect(openOf(begun, threadId, "left")).rejects.toThrow("moved to another space");
                expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
            });
        });

        it("does not leave the new chat's link behind when removing it fails once and the chat is then deleted", async () => {
            const { threadId } = await started();
            const probe = { fail: true, queued: [] as number[], sessions: [] as number[] };
            let attempts = 0;

            await say(threadId, [["asked", "success", 0]]);
            probeCopy(probe);
            registry.set(
                "agent_threads:deleteThreadRelationship",
                internalMutation
                    .input({ threadId: v.id("threads") })
                    .output(v.null())
                    .mutation(async ({ args, ctx }) => {
                        attempts += 1;

                        if (attempts === 1) {
                            throw new Error("link removal failed");
                        }

                        const link = await ctx.db.threadRelationships.findFirst({ where: { threadId: args.threadId } });

                        if (link) {
                            await ctx.db.delete("threadRelationships", link._id);
                        }

                        return null;
                    }),
            );

            try {
                await expect(fork(threadId, "dangling")).rejects.toThrow("copy failed");
                // The chat is gone, and so is the link that named it: a second removal went in after the first failed.
                expect(await rows("threads", { createdBy: ownerId })).toHaveLength(1);
                expect(await rows("threadRelationships", { parentThreadId: threadId })).toHaveLength(0);
                expect(attempts).toBe(2);
            } finally {
                registerModule(registry, "agent_threads", agentThreads);
                registerModule(registry, "agent_messages", agentMessages);
            }
        });

        it("does not give a restored fork a session to wait on when the computer never took its start", async () => {
            const { threadId } = await started();
            const result = (await fork(threadId)) as { threadId: string };
            const [child] = await rows("acpSessions", { threadId: result.threadId });

            await run(async (ctx) => {
                await ctx.db.patch("acpSessions", child!._id, { status: "ended" });
                await restoreHostThread(ctx, (await ctx.db.get("threads", result.threadId)) as never, Date.now());
            });
            expect(await sessionStatusOf(result.threadId)).toBe("ended");
        });

        it("reads one branch for the copy and the open check: a switch after the fork began is refused before anything is copied", async () => {
            const { threadId } = await started();

            await say(threadId, [["asked", "success", 0]]);

            const [message] = await rows("messages", { threadId });

            registry.set(
                "agent_branches:settledPage",
                internalQuery
                    .input({ fromMessageId: v.optional(v.id("messages")), pageSize: v.optional(v.number()), threadId: v.id("threads") })
                    .output(v.any())
                    .query(async ({ args }) => {
                        const settled = await run(async (inner) => await inner.runQuery(agentBranches.settledPage, args));

                        // The chat moves to another branch between the settled read and the copy.
                        await run(async (ctx) => {
                            await ctx.db.patch("threads", threadId, { activeLeafMessageId: message!._id });
                        });

                        return settled;
                    }),
            );

            try {
                await expect(fork(threadId, "one-leaf")).rejects.toThrow("switched branch");
                expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
            } finally {
                registerModule(registry, "agent_branches", agentBranches);
            }
        });

        it("forks a chat whose only rows after the copy's end are agent-switch dividers", async () => {
            const { threadId } = await started();

            await say(threadId, [
                ["asked", "success", 0],
                ["answered", "success", 1],
            ]);
            await run(async (ctx) => {
                const agent = { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore", hostId: "h", kind: "host" as const };

                await insertAgentSwitchRow(ctx.db, {
                    order: 2,
                    part: { from: agent, mode: "native", startMessageId: "first", to: agent },
                    threadId,
                    userId: ownerId,
                } as never);
            });

            const result = (await fork(threadId)) as { started: boolean; threadId: string };

            expect(result.started).toBe(true);
            // The divider is copied with the history it follows (it has no text).
            const copied = await textOf(result.threadId);

            expect(copied.slice(0, 2)).toEqual(["asked", "answered"]);

            const copiedRows = await rows("messages", { threadId: result.threadId });

            expect(copiedRows.filter((message) => agentSwitchOf(message as never) !== undefined)).toHaveLength(1);
        });

        it("copies the agent-switch divider a chat ends in, with its handoff, so a fork made right after a switch shows the switch", async () => {
            const { threadId } = await started();

            await say(threadId, [
                ["asked", "success", 0],
                ["answered", "success", 1],
            ]);
            // Written as a switch writes it: the newest order, a child of the path's last row, which it becomes the leaf under.
            await run(async (ctx) => {
                const agent = { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore", hostId: "h", kind: "host" as const };
                const { page } = await ctx.db.messages.findMany({ where: { threadId } });
                const [, last] = page.toSorted((a: { order: number }, b: { order: number }) => a.order - b.order);
                const dividerId = await insertAgentSwitchRow(ctx.db, {
                    order: 2,
                    parentMessageId: last!._id,
                    part: { from: agent, handoff: "the earlier conversation", mode: "portable", startMessageId: last!._id, to: agent },
                    threadId,
                    userId: ownerId,
                } as never);

                await ctx.db.patch("threads", threadId, { activeLeafMessageId: dividerId });
            });

            const result = (await fork(threadId)) as { started: boolean; threadId: string };
            const copiedRows = await rows("messages", { threadId: result.threadId });
            const dividers = copiedRows.filter((message) => agentSwitchOf(message as never) !== undefined);

            expect(result.started).toBe(true);
            expect(dividers).toHaveLength(1);
            expect(agentSwitchOf(dividers[0] as never)).toMatchObject({ handoff: "the earlier conversation", mode: "portable" });
        });

        it("never answers a begun fork with no chat as a success", async () => {
            const refused = forkHostThreadRunOf();

            await expect(refused({ clientId: "c", threadId: "t" as never, userId: ownerId })).rejects.toThrow("still being made");
        });

        it("starts a new fork for a new click after a finished one, and never hands back the older chat", async () => {
            const { threadId } = await started();
            const older = (await fork(threadId, "click-1")) as { threadId: string };
            const newer = (await fork(threadId, "click-2")) as { started: boolean; threadId: string };

            expect(newer.started).toBe(true);
            expect(newer.threadId).not.toBe(older.threadId);
            // The older click still answers with its own chat only.
            expect(await fork(threadId, "click-1")).toEqual({ started: false, threadId: older.threadId });
        });

        it("refuses a source that is replying now", async () => {
            const { threadId } = await started();

            await say(threadId, [
                ["asked", "success", 0],
                ["answered", "success", 1],
            ]);
            await run(async (ctx) => {
                await ctx.db.insert("persistentStreams", {
                    expiresAt: Date.now() + 60_000,
                    hostState: "accepted",
                    messageId: "m",
                    producer: "host",
                    status: "streaming",
                    threadId,
                } as never);
            });
            await expect(fork(threadId, "busy")).rejects.toThrow("still replying");
            expect(await rows("acpSessions")).toHaveLength(1);
        });

        it("refuses a source that took a message after the fork began, so the agent's session holds nothing the copy lacks", async () => {
            const { threadId } = await started();
            const probe = {
                during: async () => {
                    await say(threadId, [["a turn the fork's session will see", "success", 1]]);
                },
                fail: false,
                queued: [] as number[],
                sessions: [] as number[],
            };

            await say(threadId, [["asked", "success", 0]]);
            probeCopy(probe);

            try {
                await expect(fork(threadId, "grew")).rejects.toThrow("changed while it was being forked");
                expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
            } finally {
                registerModule(registry, "agent_messages", agentMessages);
            }
        });

        it("refuses a fork whose agent stopped forking, or moved to another folder, while the history was copied", async () => {
            const { threadId } = await started();
            const [source] = await rows("acpSessions", { threadId });
            const probe = {
                during: async () => {
                    await run(async (ctx) => {
                        await ctx.db.patch("acpSessions", source!._id, { capabilities: report({ reason: "not_offered", supported: false }) });
                    });
                },
                fail: false,
                queued: [] as number[],
                sessions: [] as number[],
            };

            await say(threadId, [["asked", "success", 0]]);
            probeCopy(probe);

            try {
                await expect(fork(threadId, "no-fork")).rejects.toThrow("agent changed while it was being forked");

                await run(async (ctx) => {
                    await ctx.db.patch("acpSessions", source!._id, { capabilities: FORKABLE });
                });
                probe.during = async () => {
                    await run(async (ctx) => {
                        await ctx.db.patch("acpSessions", source!._id, { agentKey: "codex" });
                    });
                };
                await expect(fork(threadId, "other-agent")).rejects.toThrow("agent changed while it was being forked");
                expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
            } finally {
                registerModule(registry, "agent_messages", agentMessages);
            }
        });
    });

    it("refuses a chat that has messages but none settled to copy up to, instead of forking it empty", async () => {
        const { threadId } = await started();

        await say(threadId, [["still being written", "pending", 0]]);
        await expect(fork(threadId, "replying")).rejects.toThrow("cannot be forked yet");
        expect(await rows("acpSessions")).toHaveLength(1);
        expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
        expect(await rows("threadRelationships", { parentThreadId: threadId })).toHaveLength(0);
    });

    it("refuses a chat longer than the scan for its last settled message reaches, instead of forking it without its history", async () => {
        const { threadId } = await started();

        await say(threadId, [
            ["q1", "success", 0],
            ["a1", "success", 1],
            ["q2", "success", 2],
            ["a2", "success", 3],
            ["q3", "success", 4],
            ["a3", "success", 5],
        ]);
        // The real scan with the smallest budget: a page of two rows ends before the path does, so it has no answer.
        scanBounds.maxPages = 1;
        scanBounds.pageSize = 2;

        try {
            await expect(fork(threadId, "long")).rejects.toThrow("too long to fork");
            expect(await rows("acpSessions")).toHaveLength(1);
            expect(await rows("threads", { createdBy: ownerId })).toHaveLength(1);
        } finally {
            delete scanBounds.maxPages;
            delete scanBounds.pageSize;
        }
    });

    it("forks a chat with no message at all", async () => {
        const { threadId } = await started();
        const result = (await fork(threadId)) as { started: boolean; threadId: string };

        expect(result.started).toBe(true);
        expect(await textOf(result.threadId)).toEqual([]);
    });

    it("answers a chat that is not the caller's as one that does not exist", async () => {
        const { threadId } = await started();

        await expect(fork(threadId, "fork-x", "someone-else")).rejects.toThrow("Chat not found");
        expect(await rows("acpSessions")).toHaveLength(1);
    });
});

describe("startHostSession", () => {
    const start = async (clientId = "tap-1", overrides: Record<string, unknown> = {}, deviceId = "") =>
        await as(ownerId).mutation(remote.startHostSession as never, { agentKey: "claude", clientId, deviceId, folderId: "f1", ...overrides } as never);

    it("makes a host thread and a starting session and queues a signed acp_start for the approved pair", async () => {
        const device = await pairedDevice(ownerId);
        const result = (await start("tap-1", {}, device.deviceId)) as { started: boolean; threadId: string };

        expect(result.started).toBe(true);

        const thread = await row(result.threadId);
        const [session] = await rows("acpSessions");
        const [call] = await rows("deviceCalls", { toolName: "acp_start" });

        expect(thread).toMatchObject({ runner: "host", userId: ownerId });
        expect(session).toMatchObject({ agentKey: "claude", folderId: "f1", status: "starting", threadId: result.threadId });

        const envelope = JSON.parse(call?.envelope as string) as Row;

        expect(envelope).toMatchObject({ deviceId: device.deviceId, tool: "acp_start" });
        expect(envelope.input).toEqual({ agentKey: "claude", folderId: "f1", sessionId: session?.hostSessionId, threadId: result.threadId });
        // No path and no command line ever leave the desktop, so none can be in the call.
        expect(call?.envelope).not.toContain("/");
    });

    it("tells the person to update an outdated computer instead of calling it busy or unavailable", async () => {
        const device = await pairedDevice(ownerId);

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId, { hostProtocol: MIN_DEVICE_PROTOCOL - 1 }));
        await expect(start("tap-old", {}, device.deviceId)).rejects.toThrow(OUT_OF_DATE);
    });

    it("starts one session for a double tap", async () => {
        const device = await pairedDevice(ownerId);
        const first = (await start("tap-1", {}, device.deviceId)) as { threadId: string };
        const second = (await start("tap-1", {}, device.deviceId)) as { started: boolean; threadId?: string };

        expect(second).toEqual({ started: false, threadId: first.threadId });
        expect(await rows("acpSessions")).toHaveLength(1);
        expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);
    });

    it("hands a retry its thread after the agent opened, or the session ended", async () => {
        const device = await pairedDevice(ownerId);
        const first = (await start("tap-1", {}, device.deviceId)) as { threadId: string };
        const [session] = await rows("acpSessions");

        for (const status of ["idle", "ended"]) {
            await run(async (ctx) => await ctx.db.patch("acpSessions", session?._id as never, { status }));

            expect(await start("tap-1", {}, device.deviceId)).toEqual({ started: false, threadId: first.threadId });
        }
    });

    it("refuses a pair the computer did not offer, an offline computer and another user's device", async () => {
        const device = await pairedDevice(ownerId);

        await expect(start("a", { folderId: "somewhere-else" }, device.deviceId)).rejects.toThrow(NOT_APPROVED);
        await expect(start("b", { agentKey: "codex" }, device.deviceId)).rejects.toThrow(NOT_APPROVED);

        const stranger = await insertUser();
        const theirs = await pairedDevice(stranger);

        await expect(start("c", {}, theirs.deviceId)).rejects.toThrow(NOT_APPROVED);

        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + 10 * 60_000);
        await expect(start("d", {}, device.deviceId)).rejects.toThrow(NOT_ONLINE);
        expect(await rows("acpSessions")).toHaveLength(0);
    });

    it("moves to idle when the computer's agent opens the session, and ends if the start is refused", async () => {
        const device = await pairedDevice(ownerId);

        await start("tap-1", {}, device.deviceId);

        const [session] = await rows("acpSessions");

        await run(
            async (ctx) =>
                await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [SESSION_OPEN], sessionId: session?.hostSessionId as string }),
        );
        expect(await sessionStatus()).toBe("idle");
        expect(await rows("acpSessions")).toHaveLength(1);
        expect(await rows("threads", { runner: "host" })).toHaveLength(1);

        // A refused start ends its session instead of leaving it starting for ever.
        const second = (await start("tap-2", {}, device.deviceId)) as { threadId: string };
        const open = (await findRow("deviceCalls", { toolName: "acp_start" }, (call) => call.threadId === second.threadId)) as Row;

        await claim(device, open._id);
        await accept(device, open._id, { error: "refused: not approved on this computer", status: "failed" });

        const ended = await findRow("acpSessions", {}, (candidate) => candidate.threadId === second.threadId);

        expect(ended?.status).toBe("ended");
        expect(await row(open._id)).toMatchObject({ envelope: "", input: "", status: "failed" });
    });
});

describe("a start the computer accepted", () => {
    it("ends the session if its agent never opens it, and leaves one that did", async () => {
        const device = await pairedDevice(ownerId);
        const start = async (clientId: string) => {
            const { threadId } = (await as(ownerId).mutation(
                remote.startHostSession as never,
                { agentKey: "claude", clientId, deviceId: device.deviceId, folderId: "f1" } as never,
            )) as { threadId: string };
            const call = (await findRow("deviceCalls", { toolName: "acp_start" }, (candidate) => candidate.threadId === threadId)) as Row;

            await claim(device, call._id);
            await accept(device, call._id);

            return (await findRow("acpSessions", {}, (session) => session.threadId === threadId)) as Row;
        };
        const end = async (session: Row) =>
            await run(async (ctx) => await ctx.runMutation(calls.endUnopenedSession, { deviceId: device.deviceId, hostSessionId: session.hostSessionId }));
        const silent = await start("a");
        const opened = await start("b");

        await run(
            async (ctx) => await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [SESSION_OPEN], sessionId: opened.hostSessionId }),
        );
        await end(silent);
        await end(opened);

        expect(await fieldOf(silent._id, "status")).toBe("ended");
        expect(await fieldOf(opened._id, "status")).toBe("idle");
    });
});

describe("a message sent while the session is still starting", () => {
    const startedThread = async (device: Device) => {
        const { threadId } = (await as(ownerId).mutation(
            remote.startHostSession as never,
            { agentKey: "claude", clientId: "t", deviceId: device.deviceId, folderId: "f1" } as never,
        )) as { threadId: string };

        return threadId;
    };

    it("is accepted and held: the stream exists, the session stays starting, and opening it leaves it busy", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await startedThread(device);
        const result = await sendText(threadId, "fix the bug");

        expect(result.outcome).toBe("sent");
        expect(await streamField(threadId, "hostState")).toBe("accepted");
        expect(await sessionStatus()).toBe("starting");

        const [session] = await rows("acpSessions");

        await run(
            async (ctx) =>
                await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [SESSION_OPEN], sessionId: session?.hostSessionId as string }),
        );
        expect(await sessionStatus()).toBe("busy");
    });

    it("opens idle when nothing was waiting for it", async () => {
        const device = await pairedDevice(ownerId);

        await startedThread(device);

        const [session] = await rows("acpSessions");

        await run(
            async (ctx) =>
                await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [SESSION_OPEN], sessionId: session?.hostSessionId as string }),
        );
        expect(await sessionStatus()).toBe("idle");
    });

    it("keeps the session starting while the computer posts the held turn, so the agent opening it is still seen", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await startedThread(device);

        await sendText(threadId, "fix the bug");

        const [session] = await rows("acpSessions");
        const stream = await streamOf(threadId);

        await run(
            async (ctx) =>
                await ctx.runMutation(applyHostEvents, {
                    deviceId: device.deviceId,
                    events: [{ kind: "turn_start", text: "fix the bug" }],
                    firstSeq: 0,
                    sessionId: session?.hostSessionId as string,
                    threadId,
                    turnId: stream.hostTurnId as string,
                }),
        );
        expect(await streamField(threadId, "hostState")).toBe("received");
        expect(await sessionStatus()).toBe("starting");
    });

    it("ends the held stream with an error when the agent never opens the session", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await startedThread(device);
        const call = (await findRow("deviceCalls", { toolName: "acp_start" }, (candidate) => candidate.threadId === threadId)) as Row;

        await claim(device, call._id);
        await accept(device, call._id);
        await sendText(threadId, "fix the bug");

        const [session] = await rows("acpSessions");

        await run(
            async (ctx) => await ctx.runMutation(calls.endUnopenedSession, { deviceId: device.deviceId, hostSessionId: session?.hostSessionId as string }),
        );

        expect(await sessionStatus()).toBe("ended");
        expect(await streamOf(threadId)).toMatchObject({ hostEndReason: "failed", hostState: "ended", status: "error" });

        const messages = await rows("messages", { threadId });
        const reply = messages.find((message) => message.message?.role === "assistant");

        expect(reply?.error).toContain("did not start");
    });

    it("ends the held stream when the start itself is refused", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await startedThread(device);
        const call = (await findRow("deviceCalls", { toolName: "acp_start" }, (candidate) => candidate.threadId === threadId)) as Row;

        await sendText(threadId, "fix the bug");
        await claim(device, call._id);
        await accept(device, call._id, { error: "refused: not approved on this computer", status: "failed" });

        expect(await streamOf(threadId)).toMatchObject({ hostState: "ended", status: "error" });
    });
});

describe("sendToHost", () => {
    const readyThread = async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await openSession(device);

        return { device, threadId };
    };

    it("stores the prompt, an accepted stream and a signed acp_send before anything reaches the computer", async () => {
        const { device, threadId } = await readyThread();
        const result = await sendText(threadId, "fix the bug");

        expect(result.outcome).toBe("sent");

        const stream = await streamOf(threadId);
        const call = await sendCall();
        const envelope = JSON.parse(call.envelope as string) as Row;
        const [prompt] = await rows("messages", { threadId });

        expect(stream).toMatchObject({ hostState: "accepted", messageId: result.messageId, producer: "host", status: "pending", userId: ownerId });
        expect(prompt?.message).toMatchObject({ content: "fix the bug", role: "user" });
        expect(envelope).toMatchObject({ deviceId: device.deviceId, tool: "acp_send" });
        expect(envelope.input).toMatchObject({ sessionId: "host-s1", text: "fix the bug", turnId: stream.hostTurnId });
        expect(await sessionStatus()).toBe("busy");
    });

    describe("whether the owner typed the prompt", () => {
        /** Sends `fields` into a new chat on a computer, and answers the prompt's mark. */
        const markOf = async (threadId: string, fields: Row): Promise<unknown> => {
            const result = (await run(
                async (ctx) =>
                    await ctx.runMutation(send.sendToHost, {
                        plan: "free",
                        requestId: crypto.randomUUID(),
                        text: "fix it",
                        threadId,
                        userId: ownerId,
                        ...fields,
                    }),
            )) as Row;

            expect(result.outcome).toBe("sent");

            const [prompt] = await rows("messages", { _id: result.messageId });

            return prompt?.typedHere;
        };

        it("is saved when the client says so for the owner's own sign-in", async () => {
            const { threadId } = await readyThread();

            await expect(markOf(threadId, { notTyped: {}, typed: true })).resolves.toBe(true);
        });

        it.each([
            ["the client does not say so (the app's own words, a quote, an older app)", {}],
            ["the draft came from elsewhere", { notTyped: { draft: "promptLink" }, typed: true }],
            ["a browser extension sent it", { notTyped: { draft: "extension" }, typed: true }],
            ["an admin acting as the owner sent it", { impersonated: true, notTyped: { impersonated: true }, typed: true }],
        ])("is not when %s", async (_name, fields) => {
            const { threadId } = await readyThread();

            await expect(markOf(threadId, fields)).resolves.toBeUndefined();
        });

        it("is not for a prompt the app wrote or an admin began, whatever the caller says", async () => {
            for (const fields of [{ appWritten: true }, { impersonated: true }]) {
                const { threadId } = await readyThread();
                const queued = (await run(async (ctx) => {
                    const session = await ctx.db.acpSessions.findFirst({ where: { threadId: threadId as never } });

                    return await queueHostTurn(
                        ctx,
                        { session, text: "fix it", threadId: threadId as never, typed: true, userId: ownerId, ...fields } as never,
                        Date.now(),
                    );
                })) as Row;

                const [prompt] = await rows("messages", { _id: queued.messageId });

                expect(prompt).toBeDefined();
                expect(prompt).not.toHaveProperty("typedHere");
            }
        });

        it.each([
            ["stays with an edit of a prompt that was typed", true],
            ["does not come with an edit of a prompt that was not", undefined],
        ])("%s", async (_name, typed) => {
            const { threadId } = await readyThread();

            await markOf(threadId, { typed });

            const [prompt] = await rows("messages", { threadId });
            const stream = await streamOf(threadId);

            await run(async (ctx) => await ctx.db.patch("persistentStreams", stream._id as never, { status: "done" }));

            await expect(markOf(threadId, { fromMessageId: prompt?._id, typed: true })).resolves.toBe(typed);
        });
    });

    it("strips hidden characters from the prompt on every send, so the saved message and the computer get only the visible text", async () => {
        const { threadId } = await readyThread();
        const hidden = "fix\u{E0041} the\u{202E} bug\u{200B}";
        const result = await sendText(threadId, hidden);

        expect(result.outcome).toBe("sent");

        const call = await sendCall();
        const envelope = JSON.parse(call.envelope as string) as Row;
        const [prompt] = await rows("messages", { threadId });

        expect(prompt?.message).toMatchObject({ content: "fix the bug", role: "user" });
        expect(envelope.input).toMatchObject({ text: "fix the bug" });
    });

    it("answers a retry of the same request with the first try, not a second turn", async () => {
        const { threadId } = await readyThread();
        const first = await sendText(threadId, "fix the bug", "req-1");
        const again = await sendText(threadId, "fix the bug", "req-1");

        expect(again).toMatchObject({ messageId: first.messageId, outcome: "duplicate", streamId: first.streamId });
        expect(await rows("persistentStreams", { threadId })).toHaveLength(1);
        expect(await rows("deviceCalls", { toolName: "acp_send" })).toHaveLength(1);
    });

    it("answers a retry with the turn it started, not a later one on the same thread", async () => {
        const { threadId } = await readyThread();
        const first = await sendText(threadId, "one", "req-1");

        await run(async (ctx) => {
            const stream = await ctx.db.persistentStreams.findFirst({ where: { threadId: threadId as never } });

            await ctx.db.patch("persistentStreams", stream?._id as never, { status: "done" });
        });
        await new Promise((resolve) => {
            setTimeout(resolve, 5);
        });

        const second = await sendText(threadId, "two", "req-2");
        const again = await sendText(threadId, "one", "req-1");

        expect(second.outcome).toBe("sent");
        expect(again).toMatchObject({ messageId: first.messageId, outcome: "duplicate", streamId: first.streamId });
    });

    const insertCommitCall = async (device: { deviceId: string }, threadId: string, fields: Record<string, unknown>) =>
        await run(
            async (ctx) =>
                await ctx.db.insert("deviceCalls", {
                    createdAt: Date.now(),
                    deadline: Date.now() + 60_000,
                    deviceId: device.deviceId as never,
                    deviceName: "Desk",
                    envelope: "{}",
                    input: "{}",
                    signature: "s",
                    status: "pending",
                    taintedBy: [],
                    threadId: threadId as never,
                    toolName: "acp_commit",
                    userId: ownerId,
                    ...fields,
                } as never),
        );

    it("sends nothing while a commit of the chat's files is on its way on the computer, and again once it has ended", async () => {
        const { device, threadId } = await readyThread();
        const callId = await insertCommitCall(device, threadId, {});

        expect(await outcomeOfSend(threadId, "hi", "r1")).toBe("busy");
        expect(await rows("messages", { threadId })).toHaveLength(0);

        await run(async (ctx) => await ctx.db.patch("deviceCalls", callId as never, { status: "completed" }));

        expect(await outcomeOfSend(threadId, "hi", "r2")).toBe("sent");
    });

    it("does not count a claimed commit past its deadline, whether or not the lease job has run yet", async () => {
        const { device, threadId } = await readyThread();

        await insertCommitCall(device, threadId, { claimedAt: Date.now() - 120_000, deadline: Date.now() - 1, status: "claimed" });

        expect(await outcomeOfSend(threadId, "hi", "r1")).toBe("sent");
    });

    it("sends only into the owner's own host thread, and one turn at a time", async () => {
        const { threadId } = await readyThread();
        const stranger = await insertUser();
        const cloud = await run(async (ctx) => await ctx.db.insert("threads", { status: "active", title: "Cloud", userId: ownerId }));

        expect(await outcomeOfSend(threadId, "hi", "r1", stranger)).toBe("not_found");
        expect(await outcomeOfSend(cloud as string, "hi", "r2")).toBe("not_found");
        expect(await outcomeOfSend("nonsense", "hi", "r3")).toBe("not_found");
        expect(await outcomeOfSend(threadId, "one")).toBe("sent");
        expect(await outcomeOfSend(threadId, "two")).toBe("turn_running");
        expect(await rows("messages", { threadId })).toHaveLength(1);
    });

    describe("a locked thread", () => {
        const SECRET = "unlock-secret-for-host-send";
        let epoch: string;

        const lock = async (threadId: string) => {
            epoch = newPasscodeEpoch();

            const hashed = await hashPasscode("a passcode", 1000);

            await run(async (ctx) => {
                await ctx.db.patch("threads", threadId as never, { lockedAt: Date.now() });
                await ctx.db.insert("threadPasscodes", {
                    createdAt: 1,
                    epoch,
                    failedAttempts: 0,
                    hash: hashed.hash,
                    iterations: hashed.iterations,
                    salt: hashed.salt,
                    threadId: threadId as never,
                    updatedAt: 1,
                    userId: ownerId,
                });
            });
        };

        const proofFor = async (threadId: string, userId = ownerId): Promise<string> => {
            const { proof } = await mintUnlockProof({ epoch, threadId, userId }, SECRET, Date.now());

            return proof;
        };

        beforeEach(() => {
            vi.stubEnv("STORAGE_SIGNING_SECRET", SECRET);
        });

        it("takes a message with the owner's unlock proof", async () => {
            const { threadId } = await readyThread();

            await lock(threadId);

            const result = await sendText(threadId, "one", "r1", ownerId, await proofFor(threadId));

            expect(result.outcome).toBe("sent");
            expect(await rows("messages", { threadId })).toHaveLength(1);
        });

        it("refuses a message without a proof, with a stale one and with another thread's, and writes nothing", async () => {
            const { threadId } = await readyThread();
            const other = await openSession(await pairedDevice(ownerId), "host-s9");

            await lock(threadId);

            const stale = await proofFor(threadId);

            await run(async (ctx) => {
                const { page } = await ctx.db.threadPasscodes.findMany({ where: { threadId } });
                const [passcode] = page;

                await ctx.db.patch("threadPasscodes", passcode._id, { epoch: newPasscodeEpoch() });
            });

            expect(await outcomeOfSend(threadId, "one", "r1")).toBe("locked");
            expect(await outcomeOfSend(threadId, "one", "r2", ownerId, "garbage")).toBe("locked");
            expect(await outcomeOfSend(threadId, "one", "r3", ownerId, stale)).toBe("locked");
            expect(await outcomeOfSend(other, "one", "r4", ownerId, stale)).toBe("sent");
            expect(await rows("messages", { threadId })).toHaveLength(0);
            expect(await rows("deviceCalls", { toolName: "acp_send" })).toHaveLength(1);
        });

        it("answers a retry of a message that was sent before the lock as a duplicate", async () => {
            const { threadId } = await readyThread();
            const first = await sendText(threadId, "one", "r1");

            expect(first.outcome).toBe("sent");

            await lock(threadId);

            expect(await sendText(threadId, "one", "r1")).toMatchObject({ messageId: first.messageId, outcome: "duplicate", streamId: first.streamId });
            expect(await outcomeOfSend(threadId, "two", "r2")).toBe("locked");
        });
    });

    it("refuses a session that has ended, an offline computer and a prompt past the call's cap", async () => {
        const device = await pairedDevice(ownerId);

        const open = await openSession(device, "host-s2");

        expect(await outcomeOfSend(open, "x".repeat(40_000))).toBe("too_large");

        await run(async (ctx) => {
            const { page } = await ctx.db.acpSessions.findMany({ where: { threadId: open } });
            const [session] = page;

            await ctx.db.patch("acpSessions", session._id, { status: "ended" });
        });
        expect(await outcomeOfSend(open)).toBe("session_ended");

        const idle = await openSession(device, "host-s3");

        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + 10 * 60_000);
        expect(await outcomeOfSend(idle)).toBe("offline");
        expect(await rows("persistentStreams", { threadId: idle })).toHaveLength(0);
    });

    it("moves the turn to received on the computer's accepted result and clears the prompt", async () => {
        const { device, threadId } = await readyThread();

        await sendText(threadId, "secret prompt");

        const call = await sendCall();

        await expect(claim(device, call._id)).resolves.toEqual({ claimed: true });
        await expect(accept(device, call._id)).resolves.toEqual({ accepted: true });

        expect(await streamField(threadId, "hostState")).toBe("received");
        expect(await sendCall()).toMatchObject({ envelope: "", input: "", status: "completed" });
    });

    it("ends the turn with the reason when the computer refuses the prompt, and frees the session", async () => {
        const { device, threadId } = await readyThread();

        await sendText(threadId);

        const call = await sendCall();

        await claim(device, call._id);
        await accept(device, call._id, { error: "refused: no such session", status: "failed" });

        const stream = await streamOf(threadId);
        const reply = await findRow("messages", { threadId }, (message) => message.message.role === "assistant");

        expect(stream).toMatchObject({ hostEndReason: "failed", hostState: "ended", status: "error" });
        expect(reply?.error).toContain("no such session");
        expect(await sessionStatus()).toBe("idle");
    });
});

describe("a continue from the web", () => {
    it("reaches the agent and streams back to every client, from the send to the saved reply", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await openSession(device);
        const post = async (firstSeq: number, events: unknown[], turnId: string) =>
            await run(
                async (ctx) => await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events, firstSeq, sessionId: "host-s1", threadId, turnId }),
            );
        const bodyOf = async (streamId: string) => (await as(ownerId).query(streaming.getStreamBody as never, { streamId } as never)) as Row;

        // The web sends: stored, signed, not yet anywhere near the agent.
        const sent = await sendText(threadId, "now add a test");
        const stream = await streamOf(threadId);
        const turnId = stream.hostTurnId as string;

        expect(await bodyOf(sent.streamId)).toMatchObject({ hostState: "accepted", status: "pending" });

        // The page relays the call; the computer takes it and says so.
        const call = await sendCall();

        expect(JSON.parse(call.envelope as string).input).toMatchObject({ text: "now add a test", turnId });
        await claim(device, call._id);
        await accept(device, call._id);
        expect(await bodyOf(sent.streamId)).toMatchObject({ hostState: "received" });

        // The agent starts: the computer posts the turn under the id the backend minted, from the first event.
        await post(
            0,
            [
                { kind: "turn_start", text: "now add a test" },
                { kind: "text", text: "Adding " },
            ],
            turnId,
        );
        expect(await bodyOf(sent.streamId)).toMatchObject({ hostState: "running", status: "streaming", text: "Adding " });

        await post(
            2,
            [
                { kind: "text", text: "the test." },
                { kind: "turn_end", reason: "finished" },
            ],
            turnId,
        );

        // Every client reads the same end, and the reply is saved under the prompt that was sent.
        expect(await bodyOf(sent.streamId)).toMatchObject({ hostState: "ended", status: "done", text: "Adding the test." });

        const messages = await rows("messages", { threadId });
        const reply = messages.find((message) => message.message.role === "assistant");

        expect(messages.find((message) => message.message.role === "user")?._id).toBe(sent.messageId);
        expect(JSON.stringify(reply?.message)).toContain("Adding the test.");
        expect(await sessionStatus()).toBe("idle");
        // And the thread takes the next message.
        expect(await outcomeOfSend(threadId, "thanks")).toBe("sent");
    });
});

describe("a project remembers its runner", () => {
    const startIn = async (projectId: string, device: Device, clientId: string, overrides: Record<string, unknown> = {}) =>
        await as(ownerId).mutation(
            remote.startHostSession as never,
            { agentKey: "claude", clientId, deviceId: device.deviceId, folderId: "f1", projectId, ...overrides } as never,
        );

    const defaultOf = async (projectId: string, userId = ownerId) => await as(userId).query(remote.getProjectRunnerDefault as never, { projectId } as never);

    // The record a session's open schedules (`recordOpenedRunner`), run as the scheduler would: the scheduler is not run here.
    // `openedAt` is the time the open wrote; a session that never opened has none, and is asked about with the time now.
    const recordOf = async (session: Row | undefined, openedAt?: number) => {
        const thread = await row(session?.threadId as string);
        const stored = await row(session?._id as string);
        const at = openedAt ?? (stored?.lastEventAt as number | undefined) ?? Date.now();

        if (thread?.projectId) {
            await run(async (ctx) => await ctx.runMutation(recordOpenedRunner, { openedAt: at, projectId: thread.projectId, sessionId: session?._id }));
        }
    };

    // The desktop closes the session (an empty post with `close`).
    const closeOf = async (device: Device, session: Row | undefined) => {
        await run(
            async (ctx) =>
                await ctx.runMutation(applyHostEvents, { close: true, deviceId: device.deviceId, events: [], sessionId: session?.hostSessionId as string }),
        );
    };

    // The computer's agent opens the session, then its scheduled record runs.
    const openAndRecord = async (device: Device, session: Row | undefined) => {
        await run(
            async (ctx) =>
                await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [SESSION_OPEN], sessionId: session?.hostSessionId as string }),
        );
        await recordOf(session);
    };

    // The computer's agent opens the session: the project's default is recorded then, not when the start is queued.
    const startOpened = async (projectId: string, device: Device, clientId: string, overrides: Record<string, unknown> = {}) => {
        const started = (await startIn(projectId, device, clientId, overrides)) as { threadId: string };
        const [session] = await rows("acpSessions", { threadId: started.threadId });

        await openAndRecord(device, session);

        return started;
    };

    const insertProject = async (fields: Record<string, unknown>): Promise<string> =>
        (await run(async (ctx) => await ctx.db.insert("projects", { createdAt: 0, title: "Billing", ...fields }))) as string;

    const projectRow = async (projectId: string): Promise<Row | null> => await run(async (ctx) => await ctx.db.get("projects", projectId as never));

    it("preselects the computer and agent of the last host thread started in the project, and the next one starts on them", async () => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ userId: ownerId });

        expect(await defaultOf(projectId)).toBeNull();

        const first = await startOpened(projectId, device, "tap-p1");

        expect(await row(first.threadId)).toMatchObject({ projectId, runner: "host" });
        expect(await defaultOf(projectId)).toEqual({ agentKey: "claude", deviceId: device.deviceId, folderId: "f1" });

        const preselected = (await defaultOf(projectId)) as Row;
        const second = (await as(ownerId).mutation(remote.startHostSession as never, { ...preselected, clientId: "tap-p2", projectId } as never)) as {
            started: boolean;
            threadId: string;
        };

        expect(second.started).toBe(true);
        expect(await row(second.threadId)).toMatchObject({ projectId, runner: "host" });
    });

    it("keeps an organization project's default on the starter's own settings, out of a member's reach", async () => {
        activeOrganization.current = { id: "org-a", name: "Org", role: "member", slug: null };
        const member = await insertUser();

        await run(async (ctx) => {
            await ctx.db.insert("member", { createdAt: 0, organizationId: "org-a", role: "member", userId: ownerId });
            await ctx.db.insert("member", { createdAt: 0, organizationId: "org-a", role: "member", userId: member });
            await ctx.db.insert("organizationPolicies", {
                document: JSON.stringify({ permissionCap: "auto", schemaVersion: 1 }),
                organizationId: "org-a",
                revision: 1,
                schemaVersion: 1,
                updatedAt: Date.now(),
            });
        });

        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ organizationId: "org-a", userId: ownerId });

        await startOpened(projectId, device, "tap-o1");

        const stored = await projectRow(projectId);

        expect(stored?.runnerKind).toBeUndefined();
        expect(await defaultOf(projectId)).toEqual({ agentKey: "claude", deviceId: device.deviceId, folderId: "f1" });
        expect(await defaultOf(projectId, member)).toBeNull();
    });

    it("drops the defaults of deleted projects before it pushes out a live one at the cap", async () => {
        activeOrganization.current = { id: "org-a", name: "Org", role: "member", slug: null };
        await run(async (ctx) => {
            await ctx.db.insert("member", { createdAt: 0, organizationId: "org-a", role: "member", userId: ownerId });
            await ctx.db.insert("organizationPolicies", {
                document: JSON.stringify({ permissionCap: "auto", schemaVersion: 1 }),
                organizationId: "org-a",
                revision: 1,
                schemaVersion: 1,
                updatedAt: Date.now(),
            });
        });

        const device = await pairedDevice(ownerId);
        const live = await insertProject({ organizationId: "org-a", userId: ownerId });
        const runner = { agentKey: "claude", deviceId: device.deviceId, folderId: "f1" };

        await startOpened(live, device, "tap-live");

        // 199 projects that were deleted, recorded after the live one: the record is at the cap, and the live entry is the oldest.
        await run(async (ctx) => {
            const gone: string[] = [];

            for (let index = 0; index < 199; index += 1) {
                gone.push((await ctx.db.insert("projects", { createdAt: 0, organizationId: "org-a", title: "Gone", userId: ownerId })) as string);
            }

            for (const id of gone) {
                await ctx.db.delete("projects", id as never);
            }

            const settings = await ctx.db.userSettings.findFirst({ where: { userId: ownerId } });

            await ctx.db.patch(
                "userSettings",
                settings?._id as never,
                {
                    projectRunnerDefaults: { ...settings?.projectRunnerDefaults, ...Object.fromEntries(gone.map((id) => [id, runner])) },
                } as never,
            );
        });

        await startOpened(await insertProject({ organizationId: "org-a", userId: ownerId }), device, "tap-new");

        expect(await defaultOf(live)).toEqual(runner);
    });

    it("hands no default to a member whose membership was revoked, though a replica still admits them", async () => {
        activeOrganization.current = { id: "org-a", name: "Org", role: "member", slug: null };
        const creator = await insertUser();

        await run(async (ctx) => {
            await ctx.db.insert("member", { createdAt: 0, organizationId: "org-a", role: "member", userId: ownerId });
            await ctx.db.insert("organizationPolicies", {
                document: JSON.stringify({ permissionCap: "auto", schemaVersion: 1 }),
                organizationId: "org-a",
                revision: 1,
                schemaVersion: 1,
                updatedAt: Date.now(),
            });
        });

        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ organizationId: "org-a", userId: creator });

        const project = (await projectRow(projectId)) as never;

        await run(
            async (ctx) =>
                await projectRunner.rememberProjectRunner(
                    ctx,
                    project,
                    ownerId,
                    { agentKey: "claude", deviceId: device.deviceId, folderId: "f1" },
                    Date.now(),
                    "thread-a",
                ),
        );

        expect(await defaultOf(projectId)).toEqual({ agentKey: "claude", deviceId: device.deviceId, folderId: "f1" });

        const [membership] = await rows("member", { userId: ownerId });

        await run(async (ctx) => await ctx.db.delete("member", membership?._id as never));
        replica.readable = (await projectRow(projectId)) as Record<string, unknown>;

        expect(await defaultOf(projectId)).toBeNull();
    });

    it("records nothing for a thread started before the project's last move", async () => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ organizationChangedAt: 2000, organizationId: "org-a", userId: ownerId });
        const project = (await projectRow(projectId)) as never;

        await run(
            async (ctx) =>
                await projectRunner.rememberProjectRunner(
                    ctx,
                    project,
                    ownerId,
                    { agentKey: "claude", deviceId: device.deviceId, folderId: "f1" },
                    1000,
                    "thread-a",
                ),
        );

        const [settings] = await rows("userSettings", { userId: ownerId });

        expect((settings?.projectRunnerDefaults as Record<string, unknown> | undefined)?.[projectId]).toBeUndefined();
    });

    it("drops defaults that can never be used again before it pushes out a live one at the cap", async () => {
        pinClock();
        activeOrganization.current = { id: "org-a", name: "Org", role: "member", slug: null };
        await run(async (ctx) => {
            await ctx.db.insert("member", { createdAt: 0, organizationId: "org-a", role: "member", userId: ownerId });
            await ctx.db.insert("organizationPolicies", {
                document: JSON.stringify({ permissionCap: "auto", schemaVersion: 1 }),
                organizationId: "org-a",
                revision: 1,
                schemaVersion: 1,
                updatedAt: Date.now(),
            });
        });

        const device = await pairedDevice(ownerId);
        const otherDevice = await pairedDevice(await insertUser());
        const creator = await insertUser();
        const runner = { agentKey: "claude", deviceId: device.deviceId, folderId: "f1" };
        const live = await insertProject({ organizationId: "org-a", userId: ownerId });

        await startOpened(live, device, "tap-u0");

        // Right after the live entry, one of each kind that can never be returned again: a project moved out of the organization,
        // one moved after its thread started, one of an organization the person is not in, one on a computer that is not
        // theirs, and one whose folder their computer no longer offers. Then live projects up to the cap, so the live entry is the oldest and every checked project still exists.
        const unusable = await run(async (ctx) => {
            const insert = async (fields: Record<string, unknown>) =>
                (await ctx.db.insert("projects", { createdAt: 0, title: "Unusable", userId: ownerId, ...fields })) as string;

            return [
                [await insert({ organizationId: "" }), runner],
                [await insert({ organizationChangedAt: 2000, organizationId: "org-a" }), { ...runner, threadAt: 1000 }],
                [await insert({ organizationId: "org-b", userId: creator }), runner],
                [await insert({ organizationId: "org-a" }), { ...runner, deviceId: otherDevice.deviceId }],
                [await insert({ organizationId: "org-a" }), { ...runner, folderId: "no-longer-offered" }],
            ] as [string, Record<string, unknown>][];
        });

        await run(async (ctx) => {
            const others: [string, unknown][] = [];
            // Recorded from threads started after the live entry's, so it stays the oldest of the live ones.
            const later = { ...runner, threadAt: FIXED + 1000 };

            for (let index = 0; index < 199 - unusable.length; index += 1) {
                others.push([(await ctx.db.insert("projects", { createdAt: 0, organizationId: "org-a", title: "Live", userId: ownerId })) as string, later]);
            }

            const settings = await ctx.db.userSettings.findFirst({ where: { userId: ownerId } });

            await ctx.db.patch(
                "userSettings",
                settings?._id as never,
                { projectRunnerDefaults: { ...settings?.projectRunnerDefaults, ...Object.fromEntries([...unusable, ...others]) } } as never,
            );
        });

        await startOpened(await insertProject({ organizationId: "org-a", userId: ownerId }), device, "tap-u1");

        const [settings] = await rows("userSettings", { userId: ownerId });
        const stored = settings?.projectRunnerDefaults as Record<string, unknown>;

        expect(await defaultOf(live)).toEqual(runner);
        expect(unusable.filter(([key]) => stored[key] !== undefined)).toEqual([]);
        expect(Object.keys(stored)).toHaveLength(200 - unusable.length + 1);
    });

    it("looks up only the oldest few defaults at the cap, and drops the oldest when their projects all exist", async () => {
        pinClock();
        activeOrganization.current = { id: "org-a", name: "Org", role: "member", slug: null };
        await run(async (ctx) => {
            await ctx.db.insert("member", { createdAt: 0, organizationId: "org-a", role: "member", userId: ownerId });
            await ctx.db.insert("organizationPolicies", {
                document: JSON.stringify({ permissionCap: "auto", schemaVersion: 1 }),
                organizationId: "org-a",
                revision: 1,
                schemaVersion: 1,
                updatedAt: Date.now(),
            });
        });

        const device = await pairedDevice(ownerId);
        const runner = { agentKey: "claude", deviceId: device.deviceId, folderId: "f1" };
        const oldest = await insertProject({ organizationId: "org-a", userId: ownerId });

        await startOpened(oldest, device, "tap-c0");

        // 191 live projects after the oldest, then 8 deleted ones: the record is at the cap, and no deleted one is among the oldest.
        // They come first in the stored object but from threads started later: the order is the threads', not the writes'.
        await run(async (ctx) => {
            const later = { ...runner, threadAt: FIXED + 1000 };
            const live: string[] = [];
            const gone: string[] = [];

            for (let index = 0; index < 191; index += 1) {
                live.push((await ctx.db.insert("projects", { createdAt: 0, organizationId: "org-a", title: "Live", userId: ownerId })) as string);
            }

            for (let index = 0; index < 8; index += 1) {
                gone.push((await ctx.db.insert("projects", { createdAt: 0, organizationId: "org-a", title: "Gone", userId: ownerId })) as string);
            }

            for (const id of gone) {
                await ctx.db.delete("projects", id as never);
            }

            const settings = await ctx.db.userSettings.findFirst({ where: { userId: ownerId } });

            await ctx.db.patch(
                "userSettings",
                settings?._id as never,
                {
                    projectRunnerDefaults: { ...Object.fromEntries([...live, ...gone].map((id) => [id, later])), ...settings?.projectRunnerDefaults },
                } as never,
            );
        });

        const next = await insertProject({ organizationId: "org-a", userId: ownerId });

        await startOpened(next, device, "tap-c1");

        const [settings] = await rows("userSettings", { userId: ownerId });
        const stored = settings?.projectRunnerDefaults as Record<string, unknown>;

        expect(Object.keys(stored)).toHaveLength(200);
        expect(stored[oldest]).toBeUndefined();
        expect(stored[next]).toMatchObject(runner);
    });

    it.each([
        ["a personal project", undefined],
        ["an organization project", "org-a"],
    ])("keeps a newer thread's runner in %s when an older thread's session opens later (a switch or /clear there)", async (_, organizationId) => {
        if (organizationId) {
            activeOrganization.current = { id: organizationId, name: "Org", role: "member", slug: null };
            await run(async (ctx) => {
                await ctx.db.insert("member", { createdAt: 0, organizationId, role: "member", userId: ownerId });
                await ctx.db.insert("organizationPolicies", {
                    document: JSON.stringify({ permissionCap: "auto", schemaVersion: 1 }),
                    organizationId,
                    revision: 1,
                    schemaVersion: 1,
                    updatedAt: Date.now(),
                });
            });
        }

        const device = await pairedDevice(ownerId, [OFFER, { ...OFFER, folderId: "f2", folderLabel: "Other" }]);
        const projectId = await insertProject({ userId: ownerId, ...(organizationId && { organizationId }) });

        vi.useFakeTimers({ toFake: ["Date"] });

        const older = (await startIn(projectId, device, "tap-old", { folderId: "f2" })) as { threadId: string };

        vi.setSystemTime(Date.now() + 1000);
        await startOpened(projectId, device, "tap-new");

        const [olderSession] = await rows("acpSessions", { threadId: older.threadId });

        await openAndRecord(device, olderSession);

        expect(await sessionStatusOf(older.threadId)).toBe("idle");
        expect(await defaultOf(projectId)).toEqual({ agentKey: "claude", deviceId: device.deviceId, folderId: "f1" });
    });

    it("opens the session before the default is recorded on the owner's shard, and records nothing for an open that never took", async () => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ userId: ownerId });
        const started = (await startIn(projectId, device, "tap-sched")) as { threadId: string };
        const [session] = await rows("acpSessions", { threadId: started.threadId });

        // An open that rolled back leaves the session starting: its record finds nothing to record.
        await recordOf(session);

        const unopened = await projectRow(projectId);

        expect(unopened?.runnerDeviceId).toBeUndefined();

        await run(
            async (ctx) =>
                await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [SESSION_OPEN], sessionId: session?.hostSessionId as string }),
        );

        // The open stands on its own; the default comes with the record it scheduled.
        expect(await sessionStatusOf(started.threadId)).toBe("idle");
        expect(await defaultOf(projectId)).toBeNull();

        // The record is named onto the device owner's shard, where the session lives, never left to the calling shard: the
        // scheduler sends the key in its `/schedule` body, and the routing sends that job to the owner's lane even from `__root__`.
        expect(runAfterOnShard).toHaveBeenCalledOnce();

        const [, delay, target, args, shard] = runAfterOnShard.mock.calls[0]!;

        expect([delay, target, shard]).toStrictEqual([0, internal.acp.ingest.recordOpenedRunner, ownerId]);
        expect(args).toMatchObject({ projectId, sessionId: session?._id });
        expect(routeSchedule("https://scheduler/schedule", { body: JSON.stringify({ args, shardKey: shard }) }, undefined)?.targetShard).toBe(ownerId);

        // The job the scheduler was handed saves the default. It is run here on the suite's one shard: the harness would dispatch it on the
        // owner's, which holds none of these rows, since `setup-harness.ts` keeps the `.global()` user on the shard that wrote it.
        const job = harness.scheduler.list().find((entry) => entry.functionPath === "acp_ingest:recordOpenedRunner");

        expect(job).toMatchObject({ args, shardKey: ownerId });
        await run(async (ctx) => await ctx.runMutation(recordOpenedRunner, job?.args));
        expect(await defaultOf(projectId)).toEqual({ agentKey: "claude", deviceId: device.deviceId, folderId: "f1" });
    });

    it("records the runner of a session the desktop closed before its record ran, and nothing for one closed without opening", async () => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ userId: ownerId });
        const unopened = (await startIn(projectId, device, "tap-fast-0")) as { threadId: string };
        const [neverOpened] = await rows("acpSessions", { threadId: unopened.threadId });

        // Closed while still starting: a record asked about it (whatever time it carries) records nothing.
        await closeOf(device, neverOpened);
        expect(await sessionStatusOf(unopened.threadId)).toBe("ended");
        await recordOf(neverOpened, Date.now());
        expect(await defaultOf(projectId)).toBeNull();

        const started = (await startIn(projectId, device, "tap-fast-1")) as { threadId: string };
        const [session] = await rows("acpSessions", { threadId: started.threadId });

        await run(
            async (ctx) =>
                await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [SESSION_OPEN], sessionId: session?.hostSessionId as string }),
        );
        const afterOpen = await row(session?._id as string);
        const openedAt = afterOpen?.lastEventAt as number;

        // The desktop closes it before the scheduled record runs: the runner that opened is still recorded.
        await closeOf(device, session);
        expect(await sessionStatusOf(started.threadId)).toBe("ended");
        await recordOf(session, openedAt);
        expect(await defaultOf(projectId)).toEqual({ agentKey: "claude", deviceId: device.deviceId, folderId: "f1" });
    });

    it("records nothing for a thread started in the same millisecond as the project's last move, and reads no such entry", async () => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ organizationChangedAt: 2000, organizationId: "org-a", userId: ownerId });
        const project = (await projectRow(projectId)) as never;
        const runner = { agentKey: "claude", deviceId: device.deviceId, folderId: "f1" };

        await run(async (ctx) => await projectRunner.rememberProjectRunner(ctx, project, ownerId, runner, 2000, "thread-a"));

        const [settings] = await rows("userSettings", { userId: ownerId });

        expect((settings?.projectRunnerDefaults as Record<string, unknown> | undefined)?.[projectId]).toBeUndefined();
        expect(projectRunner.projectRunnerOf(project, { projectRunnerDefaults: { [projectId]: { ...runner, threadAt: 2000 } } })).toBeNull();
        expect(projectRunner.projectRunnerOf(project, { projectRunnerDefaults: { [projectId]: { ...runner, threadAt: 2001 } } })).toEqual(runner);
    });

    it("saves no organization default when the project moves between its read and the settings write", async () => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ organizationChangedAt: 1000, organizationId: "org-a", userId: ownerId });
        const read = (await projectRow(projectId)) as never;

        await run(async (ctx) => await ctx.db.patch("projects", projectId as never, { organizationChangedAt: 5000, organizationId: "org-b" }));
        await run(
            async (ctx) =>
                await projectRunner.rememberProjectRunner(
                    ctx,
                    read,
                    ownerId,
                    { agentKey: "claude", deviceId: device.deviceId, folderId: "f1" },
                    3000,
                    "thread-a",
                ),
        );

        const [settings] = await rows("userSettings", { userId: ownerId });

        expect((settings?.projectRunnerDefaults as Record<string, unknown> | undefined)?.[projectId]).toBeUndefined();
    });

    it("writes no settings row and no audit row when a reopen records the runner already saved, and writes when it changed", async () => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ organizationId: "org-a", userId: ownerId });
        const project = (await projectRow(projectId)) as never;
        const runner = { agentKey: "claude", deviceId: device.deviceId, folderId: "f1" };
        const remember = async (recorded: typeof runner) =>
            await run(async (ctx) => await projectRunner.rememberProjectRunner(ctx, project, ownerId, recorded, 3000, "thread-a"));
        const settingsHistory = async () => {
            const found = await rows("documentHistory", { tableName: "userSettings", userId: ownerId });

            return found.length;
        };

        await remember(runner);

        const [saved] = await rows("userSettings", { userId: ownerId });
        const historyAfterFirst = await settingsHistory();

        expect(historyAfterFirst).toBeGreaterThan(0);

        await remember(runner);

        const [reopened] = await rows("userSettings", { userId: ownerId });

        expect(reopened?.updatedAt).toBe(saved?.updatedAt);
        expect(reopened?.projectRunnerDefaults).toEqual(saved?.projectRunnerDefaults);
        expect(await settingsHistory()).toBe(historyAfterFirst);

        await remember({ ...runner, folderId: "f2" });

        const [changed] = await rows("userSettings", { userId: ownerId });

        expect((changed?.projectRunnerDefaults as Record<string, Row>)[projectId]).toMatchObject({ folderId: "f2", threadAt: 3000, threadId: "thread-a" });
        expect(await settingsHistory()).toBe(historyAfterFirst + 1);

        // The update is the one row with an `oldDoc` (D1 reads the insert's unset `v.any()` column back as `null`): the insert before it can share its millisecond, so `ts` cannot tell them apart.
        const history = await rows("documentHistory", { documentId: changed?._id, tableName: "userSettings" });
        const update = history.find((entry) => entry.oldDoc !== undefined && entry.oldDoc !== null);

        expect(update).toBeDefined();
        expect(update?.doc).not.toHaveProperty("projectRunnerDefaults");
        expect(update?.oldDoc).not.toHaveProperty("projectRunnerDefaults");
    });

    it("offers no default once the computer stops offering that agent and folder", async () => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ userId: ownerId });

        await startOpened(projectId, device, "tap-p3");
        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { acpOffers: [] }));

        expect(await defaultOf(projectId)).toBeNull();
    });

    it("keeps the default it had when a later start is refused by the computer after it was queued", async () => {
        const device = await pairedDevice(ownerId, [OFFER, { ...OFFER, folderId: "f2", folderLabel: "Other" }]);
        const projectId = await insertProject({ userId: ownerId });

        await startOpened(projectId, device, "tap-p9");
        const working = await defaultOf(projectId);

        expect(working).toEqual({ agentKey: "claude", deviceId: device.deviceId, folderId: "f1" });

        const started = (await startIn(projectId, device, "tap-p10", { folderId: "f2" })) as { threadId: string };
        const open = (await findRow("deviceCalls", { toolName: "acp_start" }, (call) => call.threadId === started.threadId)) as Row;

        await claim(device, open._id);
        await accept(device, open._id, { error: "refused: not approved on this computer", status: "failed" });

        expect(await defaultOf(projectId)).toEqual(working);
    });

    it("exports the personal runner of the user's own projects, one moved out of an organization too, and no organization project's", async () => {
        const device = await pairedDevice(ownerId);
        const personal = await insertProject({ title: "Mine", userId: ownerId });
        const movedOut = await insertProject({ organizationId: "", title: "Moved out", userId: ownerId });

        await startOpened(personal, device, "tap-x1");
        await startOpened(movedOut, device, "tap-x2");
        const organization = await insertProject({
            organizationId: "org-a",
            runnerAgentKey: "claude",
            runnerDeviceId: device.deviceId,
            runnerFolderId: "f1",
            runnerKind: "host",
            title: "Org",
            userId: ownerId,
        });

        const exported = (await run(async (ctx) => await ctx.runQuery(projectsGdpr.collectOwnedProjectsForExport, { userId: ownerId }))) as {
            projects: Row[];
        };
        const runnerOf = (projectId: string) => exported.projects.find((project) => project.projectId === projectId)?.runner;
        const runner = { agentKey: "claude", deviceId: device.deviceId, folderId: "f1" };

        expect(runnerOf(personal)).toEqual(runner);
        expect(runnerOf(movedOut)).toEqual(runner);
        expect(runnerOf(organization)).toBeUndefined();
    });

    it("refuses a start on a computer kept out of the project, and no longer offers it as the default there", async () => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ userId: ownerId });
        const otherId = await insertProject({ title: "Other", userId: ownerId });

        await startOpened(projectId, device, "tap-s1");
        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { projectIds: [otherId] }));

        expect(await defaultOf(projectId)).toBeNull();
        await expect(startIn(projectId, device, "tap-s2")).rejects.toThrow(NOT_IN_PROJECT);
        expect(await rows("acpSessions")).toHaveLength(1);
    });

    it("answers a lost-answer retry with the thread after the computer was kept out of the project", async () => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ userId: ownerId });
        const otherId = await insertProject({ title: "Other", userId: ownerId });
        const first = (await startIn(projectId, device, "tap-s3")) as { threadId: string };

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { projectIds: [otherId] }));

        expect(await startIn(projectId, device, "tap-s3")).toEqual({ started: false, threadId: first.threadId });
    });

    it("records no personal runner on a project moved into an organization after it was read", async () => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ userId: ownerId });
        const read = (await projectRow(projectId)) as never;

        await run(async (ctx) => await ctx.db.patch("projects", projectId as never, { organizationId: "org-a" }));
        await run(
            async (ctx) =>
                await projectRunner.rememberProjectRunner(
                    ctx,
                    read,
                    ownerId,
                    { agentKey: "claude", deviceId: device.deviceId, folderId: "f1" },
                    Date.now(),
                    "thread-a",
                ),
        );

        const stored = await projectRow(projectId);

        expect(stored?.runnerDeviceId).toBeUndefined();
    });

    it.each([
        ["records the newer thread's runner when an older thread's write lands between its read and its write", 1000, 2000, 2000],
        ["leaves a newer thread's runner that lands between an older thread's read and its write", 3000, 2000, 3000],
    ])("%s", async (_, landedAt, threadAt, kept) => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ userId: ownerId });
        const read = (await projectRow(projectId)) as never;
        const runner = { agentKey: "claude", deviceId: device.deviceId, folderId: "f1" };

        await run(
            async (ctx) =>
                await ctx.db.patch("projects", projectId as never, {
                    runnerAgentKey: "other",
                    runnerDeviceId: device.deviceId,
                    runnerFolderId: "f1",
                    runnerKind: "host",
                    runnerThreadAt: landedAt,
                }),
        );
        await run(async (ctx) => await projectRunner.rememberProjectRunner(ctx, read, ownerId, runner, threadAt, "thread-a"));

        expect(await projectRow(projectId)).toMatchObject({ runnerAgentKey: kept === threadAt ? "claude" : "other", runnerThreadAt: kept });
    });

    it.each([
        ["personal", ["thread-a", "thread-b"]],
        ["personal", ["thread-b", "thread-a"]],
        ["organization", ["thread-a", "thread-b"]],
        ["organization", ["thread-b", "thread-a"]],
    ] as const)("keeps one runner for two %s threads started in the same millisecond, recorded in the order %j", async (space, order) => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ ...(space === "organization" && { organizationId: "org-a" }), userId: ownerId });
        const agentOf = { "thread-a": "claude", "thread-b": "codex" } as const;

        for (const threadId of order) {
            // Read before each write: the personal writer's `patchIf` is conditional on the row it was handed.
            const read = (await projectRow(projectId)) as never;

            await run(
                async (ctx) =>
                    await projectRunner.rememberProjectRunner(
                        ctx,
                        read,
                        ownerId,
                        { agentKey: agentOf[threadId], deviceId: device.deviceId, folderId: "f1" },
                        2000,
                        threadId,
                    ),
            );
        }

        // The same thread records again: an equal time and id rewrites.
        const again = (await projectRow(projectId)) as never;

        await run(
            async (ctx) =>
                await projectRunner.rememberProjectRunner(
                    ctx,
                    again,
                    ownerId,
                    { agentKey: "codex", deviceId: device.deviceId, folderId: "f2" },
                    2000,
                    "thread-b",
                ),
        );

        const [settings] = await rows("userSettings", { userId: ownerId });
        const stored =
            space === "organization"
                ? (settings?.projectRunnerDefaults as Record<string, Record<string, unknown>> | undefined)?.[projectId]
                : await projectRow(projectId);

        expect(stored).toMatchObject(
            space === "organization"
                ? { agentKey: "codex", folderId: "f2", threadAt: 2000, threadId: "thread-b" }
                : { runnerAgentKey: "codex", runnerFolderId: "f2", runnerThreadAt: 2000, runnerThreadId: "thread-b" },
        );
    });

    it("saves no organization default for a starter whose membership was revoked before the session opened", async () => {
        activeOrganization.current = { id: "org-a", name: "Org", role: "member", slug: null };
        await run(async (ctx) => {
            await ctx.db.insert("member", { createdAt: 0, organizationId: "org-a", role: "member", userId: ownerId });
            await ctx.db.insert("organizationPolicies", {
                document: JSON.stringify({ permissionCap: "auto", schemaVersion: 1 }),
                organizationId: "org-a",
                revision: 1,
                schemaVersion: 1,
                updatedAt: Date.now(),
            });
        });

        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ organizationId: "org-a", userId: ownerId });
        const started = (await startIn(projectId, device, "tap-revoked")) as { threadId: string };
        const [session] = await rows("acpSessions", { threadId: started.threadId });
        const [membership] = await rows("member", { userId: ownerId });

        await run(async (ctx) => await ctx.db.delete("member", membership?._id as never));
        await openAndRecord(device, session);

        const [settings] = await rows("userSettings", { userId: ownerId });

        expect((settings?.projectRunnerDefaults as Record<string, unknown> | undefined)?.[projectId]).toBeUndefined();
    });

    it("answers a lost-answer retry with the thread after its project was deleted", async () => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ userId: ownerId });
        const first = (await startIn(projectId, device, "tap-d1")) as { threadId: string };

        await run(async (ctx) => await ctx.db.delete("projects", projectId as never));

        expect(await startIn(projectId, device, "tap-d1")).toEqual({ started: false, threadId: first.threadId });
        await expect(startIn(projectId, device, "tap-d2")).rejects.toThrow(NOT_FOUND);
    });

    it("leaves the owner's runner when a member's thread opens in a project moved out of the organization", async () => {
        activeOrganization.current = { id: "org-a", name: "Org", role: "member", slug: null };
        const member = await insertUser();

        await run(async (ctx) => {
            await ctx.db.insert("member", { createdAt: 0, organizationId: "org-a", role: "member", userId: ownerId });
            await ctx.db.insert("member", { createdAt: 0, organizationId: "org-a", role: "member", userId: member });
            await ctx.db.insert("organizationPolicies", {
                document: JSON.stringify({ permissionCap: "auto", schemaVersion: 1 }),
                organizationId: "org-a",
                revision: 1,
                schemaVersion: 1,
                updatedAt: Date.now(),
            });
        });

        const ownerDevice = await pairedDevice(ownerId);
        const memberDevice = await pairedDevice(member);
        const projectId = await insertProject({ organizationId: "org-a", userId: ownerId });
        const started = (await as(member).mutation(
            remote.startHostSession as never,
            { agentKey: "claude", clientId: "tap-m1", deviceId: memberDevice.deviceId, folderId: "f1" } as never,
        )) as { threadId: string };
        const ownerRunner = { runnerAgentKey: "claude", runnerDeviceId: ownerDevice.deviceId, runnerFolderId: "f1", runnerKind: "host" };

        // The member's thread sits in the organization's project; the owner then takes the project back to their personal space,
        // with a runner of their own, before the member's agent opens.
        await run(async (ctx) => await ctx.db.patch("threads", started.threadId as never, { projectId: projectId as never }));
        await run(async (ctx) => await ctx.db.patch("projects", projectId as never, { organizationId: "", ...ownerRunner }));
        const [session] = await rows("acpSessions", { threadId: started.threadId });

        await openAndRecord(memberDevice, session);

        expect(await projectRow(projectId)).toMatchObject(ownerRunner);
    });

    it("forgets a personal runner when the project moves into an organization, so a move back restores nothing", async () => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ userId: ownerId });

        await startOpened(projectId, device, "tap-p8");
        const opened = await projectRow(projectId);

        expect(opened?.runnerDeviceId).toBe(device.deviceId);

        activeOrganization.current = { id: "org-a", name: "A", role: "member", slug: null };
        await run(async (ctx) => await ctx.db.insert("member", { createdAt: 0, organizationId: "org-a", role: "member", userId: ownerId }));
        await run(async (ctx) => await ctx.runMutation(agentProjects.updateProject, { patch: { organizationId: "org-a" }, projectId: projectId as never }));

        const moved = await projectRow(projectId);

        // Emptied in a patch, not removed by a whole-row replace, so no personal id stays on the organization's row.
        expect(moved).toMatchObject({ organizationId: "org-a", runnerAgentKey: "", runnerDeviceId: "", runnerFolderId: "" });

        await run(async (ctx) => await ctx.runMutation(agentProjects.updateProject, { patch: { organizationId: "" }, projectId: projectId as never }));

        const movedBack = await projectRow(projectId);

        expect(movedBack?.runnerAgentKey).toBe("");
        expect(await defaultOf(projectId)).toBeNull();
    });

    it("records no personal runner for a thread started before the project moved into an organization and back", async () => {
        pinClock();
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ userId: ownerId });
        const runner = { agentKey: "claude", deviceId: device.deviceId, folderId: "f1" };
        const startedAt = FIXED - 60_000;

        activeOrganization.current = { id: "org-a", name: "A", role: "member", slug: null };
        await run(async (ctx) => await ctx.db.insert("member", { createdAt: 0, organizationId: "org-a", role: "member", userId: ownerId }));
        await run(async (ctx) => await ctx.runMutation(agentProjects.updateProject, { patch: { organizationId: "org-a" }, projectId: projectId as never }));
        await run(async (ctx) => await ctx.runMutation(agentProjects.updateProject, { patch: { organizationId: "" }, projectId: projectId as never }));

        const movedBack = (await projectRow(projectId)) as never;
        const { organizationChangedAt: movedAt } = (await projectRow(projectId)) as { organizationChangedAt: number };
        const runnerKeyAfter = async (threadAt: number): Promise<unknown> => {
            await run(async (ctx) => await projectRunner.rememberProjectRunner(ctx, movedBack, ownerId, runner, threadAt, "thread-a"));
            const stored = await projectRow(projectId);

            return stored?.runnerAgentKey;
        };

        // Started before the moves, and in the move-back's own millisecond: nothing is saved.
        expect(await runnerKeyAfter(startedAt)).toBe("");
        expect(await runnerKeyAfter(movedAt)).toBe("");
        // Started after the move-back: saved.
        expect(await runnerKeyAfter(movedAt + 1)).toBe("claude");
    });

    it("records no personal runner when the project moves into an organization and back between its read and its write", async () => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ userId: ownerId });
        const read = (await projectRow(projectId)) as never;

        await run(async (ctx) => await ctx.db.patch("projects", projectId as never, { organizationChangedAt: 5000, organizationId: "org-a" }));
        await run(async (ctx) => await ctx.db.patch("projects", projectId as never, { organizationChangedAt: 6000, organizationId: "" }));
        await run(
            async (ctx) =>
                await projectRunner.rememberProjectRunner(
                    ctx,
                    read,
                    ownerId,
                    { agentKey: "claude", deviceId: device.deviceId, folderId: "f1" },
                    3000,
                    "thread-a",
                ),
        );

        const stored = await projectRow(projectId);

        expect(stored?.runnerDeviceId).toBeUndefined();
    });

    it("forgets a person's organization default when the project leaves the organization, so a move back restores nothing", async () => {
        activeOrganization.current = { id: "org-a", name: "A", role: "member", slug: null };
        await run(async (ctx) => {
            await ctx.db.insert("member", { createdAt: 0, organizationId: "org-a", role: "member", userId: ownerId });
            await ctx.db.insert("organizationPolicies", {
                document: JSON.stringify({ permissionCap: "auto", schemaVersion: 1 }),
                organizationId: "org-a",
                revision: 1,
                schemaVersion: 1,
                updatedAt: Date.now(),
            });
        });

        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ organizationId: "org-a", userId: ownerId });

        vi.useFakeTimers({ toFake: ["Date"] });
        await startOpened(projectId, device, "tap-o9");

        expect(await defaultOf(projectId)).toEqual({ agentKey: "claude", deviceId: device.deviceId, folderId: "f1" });

        vi.setSystemTime(Date.now() + 1000);
        await run(async (ctx) => await ctx.runMutation(agentProjects.updateProject, { patch: { organizationId: "" }, projectId: projectId as never }));
        await run(async (ctx) => await ctx.runMutation(agentProjects.updateProject, { patch: { organizationId: "org-a" }, projectId: projectId as never }));

        expect(await defaultOf(projectId)).toBeNull();

        // A thread started after the move records the default again.
        vi.setSystemTime(Date.now() + 1000);
        await startOpened(projectId, device, "tap-o10");

        expect(await defaultOf(projectId)).toEqual({ agentKey: "claude", deviceId: device.deviceId, folderId: "f1" });
    });

    it("hands a retry the thread of the project its first try was filed under, and refuses one named for another project", async () => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ userId: ownerId });
        const otherId = await insertProject({ title: "Other", userId: ownerId });
        const first = (await startIn(projectId, device, "tap-p5")) as { threadId: string };

        expect(await startIn(projectId, device, "tap-p5")).toEqual({ started: false, threadId: first.threadId });
        await expect(startIn(otherId, device, "tap-p5")).rejects.toThrow(ANOTHER_PROJECT);
        expect(await rows("acpSessions")).toHaveLength(1);

        // The same retry naming another project on another computer: that computer has no session of it, and it is still refused.
        const second = await pairedDevice(ownerId);

        await expect(startIn(otherId, second, "tap-p5")).rejects.toThrow(ANOTHER_PROJECT);
    });

    it("refuses a start with no project on a computer limited to some projects, and starts one on a computer that is not", async () => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ userId: ownerId });
        const start = async (clientId: string) =>
            await as(ownerId).mutation(remote.startHostSession as never, { agentKey: "claude", clientId, deviceId: device.deviceId, folderId: "f1" } as never);

        expect(await start("tap-np0")).toMatchObject({ started: true });

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { projectIds: [projectId] }));

        await expect(start("tap-np1")).rejects.toThrow(SOME_PROJECTS_ONLY);
        expect(await rows("acpSessions")).toHaveLength(1);
    });

    it("marks a start refused for the computer's project scope, so a caller tells it from a busy computer", async () => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ userId: ownerId });
        const otherId = await insertProject({ title: "Other", userId: ownerId });
        const refusal = async (start: Promise<unknown>): Promise<unknown> => {
            try {
                await start;

                return null;
            } catch (error) {
                return error;
            }
        };

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { projectIds: [projectId] }));

        const withoutProject = await refusal(
            as(ownerId).mutation(
                remote.startHostSession as never,
                { agentKey: "claude", clientId: "tap-oc1", deviceId: device.deviceId, folderId: "f1" } as never,
            ),
        );
        const otherProject = await refusal(startIn(otherId, device, "tap-oc2"));

        expect(isOutOfScopeStart(withoutProject)).toBe(true);
        expect(isOutOfScopeStart(otherProject)).toBe(true);
        expect(await rows("acpSessions")).toEqual([]);
    });

    it("starts in a project the limited computer is allowed in, filed under that project", async () => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ userId: ownerId });

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { projectIds: [projectId] }));

        const started = (await startIn(projectId, device, "tap-ok1")) as { started: boolean; threadId: string };
        const [thread] = await rows("threads", { _id: started.threadId });

        expect(started.started).toBe(true);
        expect(thread).toMatchObject({ projectId, runner: "host" });
    });

    it("refuses another person's project even when the computer's scope names it", async () => {
        const device = await pairedDevice(ownerId);
        const stranger = (await run(
            async (ctx) => await ctx.db.insert("user", { createdAt: 0, email: "x@example.com", emailVerified: true, name: "X", updatedAt: 0 }),
        )) as string;
        const theirs = await insertProject({ userId: stranger });

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { projectIds: [theirs] }));

        await expect(startIn(theirs, device, "tap-st1")).rejects.toThrow(ACCESS_DENIED);
        expect(await rows("acpSessions")).toEqual([]);
    });

    it("refuses a retry naming a project for a start claimed before claims recorded their project", async () => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ userId: ownerId });
        const first = (await as(ownerId).mutation(
            remote.startHostSession as never,
            { agentKey: "claude", clientId: "tap-p6", deviceId: device.deviceId, folderId: "f1" } as never,
        )) as { threadId: string };

        // A claim from before the project was recorded on it carries no result.
        const [startClaim] = await rows("idempotencyClaims", { scope: "host-start" });
        const { _id, claimedAt, expiresAt, key, scope, userId } = startClaim as Row;

        await run(async (ctx) => {
            await ctx.db.delete("idempotencyClaims", _id as never);
            await ctx.db.insert("idempotencyClaims", { claimedAt, expiresAt, key, scope, userId });
        });

        await expect(startIn(projectId, device, "tap-p6")).rejects.toThrow(ANOTHER_PROJECT);
        expect(
            await as(ownerId).mutation(
                remote.startHostSession as never,
                { agentKey: "claude", clientId: "tap-p6", deviceId: device.deviceId, folderId: "f1" } as never,
            ),
        ).toEqual({ started: false, threadId: first.threadId });
    });

    it("answers a lost-answer retry with the thread even after that thread was moved to another project", async () => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ userId: ownerId });
        const otherId = await insertProject({ title: "Other", userId: ownerId });
        const first = (await startIn(projectId, device, "tap-p7")) as { threadId: string };

        await run(async (ctx) => await ctx.db.patch("threads", first.threadId as never, { projectId: otherId as never }));

        expect(await startIn(projectId, device, "tap-p7")).toEqual({ started: false, threadId: first.threadId });
        await expect(startIn(otherId, device, "tap-p7")).rejects.toThrow(ANOTHER_PROJECT);
    });

    it("records no default for a start the computer refuses at once, and leaves no thread behind", async () => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ userId: ownerId });

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { hostProtocol: MIN_DEVICE_PROTOCOL - 1 }));
        await expect(startIn(projectId, device, "tap-p6")).rejects.toThrow(OUT_OF_DATE);

        const stored = await projectRow(projectId);

        expect(stored?.runnerAgentKey).toBeUndefined();
        expect(await rows("threads", { runner: "host" })).toHaveLength(0);
        expect(await rows("acpSessions")).toHaveLength(0);
    });

    it("refuses to file a thread into another person's project, and starts nothing", async () => {
        const device = await pairedDevice(ownerId);
        const projectId = await insertProject({ userId: await insertUser() });

        await expect(startIn(projectId, device, "tap-p4")).rejects.toThrow(NOT_FOUND);
        expect(await rows("acpSessions")).toHaveLength(0);
    });
});

describe("an organization's cap on coding agents", () => {
    const start = async (deviceId: string, clientId = "tap-org") =>
        await as(ownerId).mutation(remote.startHostSession as never, { agentKey: "claude", clientId, deviceId, folderId: "f1" } as never);

    const joinOrganization = async (organizationId = "org-a") =>
        await run(async (ctx) => await ctx.db.insert("member", { createdAt: 0, organizationId, role: "member", userId: ownerId }));

    const capOrganization = async (permissionCap: string, organizationId = "org-a") =>
        await run(
            async (ctx) =>
                await ctx.db.insert("organizationPolicies", {
                    document: JSON.stringify({ permissionCap, schemaVersion: 1 }),
                    organizationId,
                    revision: 1,
                    schemaVersion: 1,
                    updatedAt: Date.now(),
                }),
        );

    const sendAs = async (threadId: string, organizationId?: string): Promise<unknown> => {
        const result = await run(
            async (ctx) =>
                await ctx.runMutation(send.sendToHost, {
                    organizationId,
                    plan: "free",
                    requestId: crypto.randomUUID(),
                    text: "fix the bug",
                    threadId,
                    userId: ownerId,
                }),
        );

        return result.outcome;
    };

    it("files a start under the caller's organization when it allows agents, so its cap holds the chat in every space", async () => {
        const device = await pairedDevice(ownerId);

        await joinOrganization();
        activeOrganization.current = { id: "org-a", name: "A", role: "member", slug: null };

        const result = (await start(device.deviceId)) as { started: boolean; threadId: string };

        expect(result.started).toBe(true);
        expect(await row(result.threadId)).toMatchObject({ organizationId: "org-a", runner: "host" });
    });

    it("refuses a start when the caller's organization holds agents below auto, opening nothing", async () => {
        const device = await pairedDevice(ownerId);

        await joinOrganization();
        await capOrganization("ask");
        activeOrganization.current = { id: "org-a", name: "A", role: "member", slug: null };

        await expect(start(device.deviceId)).rejects.toThrow(NOT_ALLOWED);
        expect(await rows("acpSessions")).toHaveLength(0);
        expect(await rows("deviceCalls", { toolName: "acp_start" })).toHaveLength(0);
        expect(await rows("threads", { runner: "host" })).toHaveLength(0);
    });

    describe("an organization project's start from another space", () => {
        const organizationProject = async (): Promise<string> =>
            (await run(async (ctx) => await ctx.db.insert("projects", { createdAt: 0, organizationId: "org-a", title: "Billing", userId: ownerId }))) as string;

        const startIn = async (deviceId: string, projectId: string) =>
            await as(ownerId).mutation(
                remote.startHostSession as never,
                { agentKey: "claude", clientId: "tap-org-p", deviceId, folderId: "f1", projectId } as never,
            );

        it("refuses it when the project's organization holds agents below auto, though the caller is in another space", async () => {
            const device = await pairedDevice(ownerId);
            const projectId = await organizationProject();

            await joinOrganization();
            await capOrganization("ask");

            await expect(startIn(device.deviceId, projectId)).rejects.toThrow(NOT_ALLOWED);
            expect(await rows("acpSessions")).toHaveLength(0);
            expect(await rows("threads", { runner: "host" })).toHaveLength(0);
        });

        it("holds a start into a project moved out of an organization to the caller's organization's cap", async () => {
            const device = await pairedDevice(ownerId);
            const projectId = (await run(
                async (ctx) => await ctx.db.insert("projects", { createdAt: 0, organizationId: "", title: "Moved out", userId: ownerId }),
            )) as string;

            await joinOrganization();
            await capOrganization("ask");
            activeOrganization.current = { id: "org-a", name: "A", role: "member", slug: null };

            await expect(startIn(device.deviceId, projectId)).rejects.toThrow(NOT_ALLOWED);
            expect(await rows("threads", { runner: "host" })).toHaveLength(0);
        });

        it("holds a start to the cap of the organization the project moved into, though a replica still shows the one it left", async () => {
            const device = await pairedDevice(ownerId);
            const projectId = (await run(
                async (ctx) => await ctx.db.insert("projects", { createdAt: 0, organizationId: "org-b", title: "Billing", userId: ownerId }),
            )) as string;

            await joinOrganization("org-a");
            await joinOrganization("org-b");
            await capOrganization("auto", "org-a");
            await capOrganization("ask", "org-b");
            replica.project = { ...(await run(async (ctx) => await ctx.db.get("projects", projectId as never))), organizationId: "org-a" };

            await expect(startIn(device.deviceId, projectId)).rejects.toThrow(NOT_ALLOWED);
            expect(await rows("threads", { runner: "host" })).toHaveLength(0);
        });

        it("files the thread under the project's organization, so its cap holds the chat in every space", async () => {
            const device = await pairedDevice(ownerId);
            const projectId = await organizationProject();

            await joinOrganization();
            await capOrganization("auto");

            const result = (await startIn(device.deviceId, projectId)) as { started: boolean; threadId: string };

            expect(result.started).toBe(true);
            expect(await row(result.threadId)).toMatchObject({ organizationId: "org-a", projectId, runner: "host" });
        });
    });

    it("refuses a send into a chat filed under an organization that has since tightened its cap, or that its owner left", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await openSession(device);

        await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { organizationId: "org-a" }));
        await joinOrganization();
        await capOrganization("ask");

        // From the personal space too: the chat's own organization decides.
        expect(await sendAs(threadId)).toBe("not_allowed");

        const [member] = await rows("member", { userId: ownerId });

        await run(async (ctx) => await ctx.db.delete("member", member?._id));

        expect(await sendAs(threadId)).toBe("left_organization");
        expect(await rows("persistentStreams", { threadId })).toHaveLength(0);
        expect(await rows("deviceCalls", { toolName: "acp_send" })).toHaveLength(0);
    });

    it("caps a send into a personal host chat by the caller's organization", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await openSession(device);

        await joinOrganization();
        await capOrganization("ask");

        expect(await sendAs(threadId, "org-a")).toBe("not_allowed");
        expect(await sendAs(threadId)).toBe("sent");
    });
});

describe("the clock on a command", () => {
    it("expires a command nobody claimed in its window with 'host did not answer', and nothing runs later", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });

        const device = await pairedDevice(ownerId);
        const threadId = await openSession(device);

        await sendText(threadId, "later?");

        const call = await sendCall();

        vi.setSystemTime(Date.now() + ACP_CLAIM_WINDOW_MS + 2000);
        await check(call._id);

        const expired = await row(call._id);
        const stream = await streamOf(threadId);
        const reply = await findRow("messages", { threadId }, (message) => message.message.role === "assistant");

        expect(expired).toMatchObject({ error: "host did not answer", input: "", status: "expired" });
        expect(stream).toMatchObject({ hostEndReason: "failed", hostState: "ended" });
        expect(reply?.error).toContain("did not answer");
        // A host that comes back finds nothing to claim and nothing pending to run.
        await expect(claim(device, call._id)).resolves.toEqual({ claimed: false });
        await expect(as(ownerId).query(devices.listPendingDeviceCalls as never, { deviceId: device.deviceId } as never)).resolves.toEqual([]);
    });

    it("returns a claimed command to pending when its lease lapses, and lets it be claimed again until its deadline", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });

        const device = await pairedDevice(ownerId);
        const threadId = await openSession(device);

        await sendText(threadId);

        const call = await sendCall();

        await claim(device, call._id);
        // Not yet: a check that fires early does nothing.
        await check(call._id);
        expect(await fieldOf(call._id, "status")).toBe("claimed");

        // The main process died between the claim and the receipt: the lease lapses.
        vi.setSystemTime(Date.now() + ACP_CLAIM_LEASE_MS + 1000);
        await check(call._id);
        expect(await fieldOf(call._id, "status")).toBe("pending");
        await expect(as(ownerId).query(devices.listPendingDeviceCalls as never, { deviceId: device.deviceId } as never)).resolves.toHaveLength(1);

        // Past the claim window: the window decides whether a call is ever taken, not a second look.
        vi.setSystemTime(Date.now() + ACP_CLAIM_WINDOW_MS);
        await expect(claim(device, call._id)).resolves.toEqual({ claimed: true });
        await expect(accept(device, call._id)).resolves.toEqual({ accepted: true });
        expect(await fieldOf(call._id, "status")).toBe("completed");
    });

    it("lets a lapsed lease run out the deadline: the command expires there, not before", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });

        const device = await pairedDevice(ownerId);
        const threadId = await openSession(device);

        await sendText(threadId);

        const call = await sendCall();

        await claim(device, call._id);
        vi.setSystemTime(Date.now() + ACP_CLAIM_LEASE_MS + 1000);
        await check(call._id);
        vi.setSystemTime(call.createdAt + DEVICE_CALL_DEADLINE_MS + 1000);

        await expect(claim(device, call._id)).resolves.toEqual({ claimed: false });
        await check(call._id);
        expect(await row(call._id)).toMatchObject({ error: "host did not answer", status: "expired" });
        expect(await streamField(threadId, "hostEndReason")).toBe("failed");
    });

    it("never moves a command the computer already finished", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await openSession(device);

        await sendText(threadId);

        const call = await sendCall();

        await claim(device, call._id);
        await accept(device, call._id);
        await check(call._id);

        expect(await fieldOf(call._id, "status")).toBe("completed");
        expect(await streamField(threadId, "hostState")).toBe("received");
    });

    it("times out a turn the computer never acknowledged as one that did not answer, and withdraws the prompt", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });

        const device = await pairedDevice(ownerId);
        const threadId = await openSession(device);

        await sendText(threadId);

        const call = await sendCall();

        await claim(device, call._id);
        vi.setSystemTime(Date.now() + 4 * 60_000);
        await run(async (ctx) => await reapExpiredHostStreams(ctx, Date.now()));

        expect(await streamOf(threadId)).toMatchObject({ hostEndReason: "failed", hostState: "ended" });
        expect(await row(call._id)).toMatchObject({ error: "Stopped", status: "expired" });
    });
});

const LIVE_STATUS = /pending|streaming/u;

describe("cancelHostTurn", () => {
    const cancel = async (threadId: string, userId = ownerId) => await as(userId).mutation(remote.cancelHostTurn as never, { threadId } as never);

    it("ends the turn, keeps what was written and tells the computer to cancel; a prompt it never received is withdrawn", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await openSession(device);

        await sendText(threadId);

        const send1 = await sendCall();

        await expect(cancel(threadId)).resolves.toEqual({ cancelled: true, delivered: true });
        expect(await streamOf(threadId)).toMatchObject({ hostEndReason: "stopped", hostState: "ended" });
        expect(await row(send1._id)).toMatchObject({ error: "Stopped", input: "", status: "expired" });

        const [stop] = await rows("deviceCalls", { toolName: "acp_cancel" });

        const turnId = await streamField(threadId, "hostTurnId");

        expect(JSON.parse(stop?.envelope as string).input).toMatchObject({ sessionId: "host-s1", turnId });
        // A person's Stop drops the prompts queued on the computer: only a worker run's stop keeps them.
        expect(JSON.parse(stop?.envelope as string).input).not.toHaveProperty("keepQueue");
        await expect(cancel(threadId)).resolves.toEqual({ cancelled: false, reason: "no_turn" });
        expect(await sessionStatus()).toBe("idle");
    });

    it("says that the computer is not reachable when it is not online, for a turn and for a start", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await openSession(device);

        await sendText(threadId);
        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { lastSeenAt: Date.now() - 60 * 60_000 } as never));

        await expect(cancel(threadId)).resolves.toEqual({ cancelled: true, delivered: true, unreachable: true });

        const [session] = await rows("acpSessions", { threadId });

        await run(async (ctx) => await ctx.db.patch("acpSessions", session?._id as never, { status: "starting" } as never));
        await expect(as(ownerId).mutation(remote.cancelHostTurn as never, { start: true, threadId } as never)).resolves.toEqual({
            cancelled: true,
            unreachable: true,
        });
    });

    it("stops the turn the caller named, not the newest, when two host turns are live on the thread", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await openSession(device);

        await sendText(threadId);
        const older = await streamOf(threadId);

        // A second live host turn on the thread, started after the first.
        await run(async (ctx) => {
            const doc = (await ctx.db.get("persistentStreams", older._id as never)) as Row;
            const copy: Row = { ...doc };

            delete copy._id;
            delete copy._creationTime;
            await ctx.db.insert("persistentStreams", { ...copy, requestId: `${String(copy.requestId)}-second` } as never);
        });

        await expect(as(ownerId).mutation(remote.cancelHostTurn as never, { streamId: older._id, threadId } as never)).resolves.toEqual({
            cancelled: true,
            delivered: true,
        });

        const streams = await rows("persistentStreams", { threadId });

        expect(streams.find((stream) => stream._id === older._id)).toMatchObject({ hostEndReason: "stopped", status: "done" });
        expect(streams.find((stream) => stream._id !== older._id)).toMatchObject({ status: expect.stringMatching(LIVE_STATUS) });
        // The newer turn is still running, so the shared session is not free for another client.
        expect(await sessionStatus()).toBe("busy");
    });

    it("ends the turn but reports the stop as not delivered when the computer's cancel budget is full", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await openSession(device);

        await sendText(threadId);

        // Three cancels already waiting for the computer fill its stop budget, so this one cannot be queued.
        for (const turnId of ["filler-1", "filler-2", "filler-3"]) {
            await run(
                async (ctx) =>
                    await createAcpCancelCall(
                        ctx,
                        { deviceId: device.deviceId as never, hostSessionId: "host-s1", threadId: threadId as never, turnId, userId: ownerId },
                        Date.now(),
                    ),
            );
        }

        await expect(cancel(threadId)).resolves.toEqual({ cancelled: true, delivered: false });
        expect(await streamOf(threadId)).toMatchObject({ hostEndReason: "stopped", hostState: "ended" });
    });

    it("goes out however many answers and sends are waiting, and withdraws the answers still on their way", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await openSession(device);

        await sendText(threadId);
        const live = await streamOf(threadId);

        await addRequests(live._id, ["r1", "r3"]);

        // The open-call budget is full: the send and two answers.
        for (const id of ["r1", "r3"]) {
            await signedIn(harness, ownerId).mutation(remote.answerHostPermission as never, { optionId: `${id}-allow_once`, requestId: id, threadId } as never);
        }

        const full = await run(
            async (ctx) =>
                await createAcpCall(
                    ctx,
                    {
                        deviceId: device.deviceId as never,
                        input: { optionId: "x", requestId: "r2", sessionId: "host-s1" },
                        kind: "acp_permission_answer",
                        threadId: threadId as never,
                        userId: ownerId,
                    },
                    Date.now(),
                ),
        );

        expect(full).toEqual({ error: "busy" });

        await expect(cancel(threadId)).resolves.toEqual({ cancelled: true, delivered: true });

        expect(await rows("deviceCalls", { toolName: "acp_cancel" })).toHaveLength(1);

        const answers = await rows("deviceCalls", { toolName: "acp_permission_answer" });

        expect(answers.map((call) => call.status)).toEqual(["expired", "expired"]);
        expect(answers.map((call) => call.input)).toEqual(["", ""]);
    });

    it("is not held back by a full budget of other commands", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await openSession(device);

        await sendText(threadId);

        const stream = await streamOf(threadId);

        await addRequests(stream._id, ["r1", "r3"]);

        for (const id of ["r1", "r3"]) {
            await signedIn(harness, ownerId).mutation(remote.answerHostPermission as never, { optionId: `${id}-allow_once`, requestId: id, threadId } as never);
        }

        const cancelCall = await run(
            async (ctx) =>
                await createAcpCall(
                    ctx,
                    {
                        deviceId: device.deviceId as never,
                        input: { sessionId: "host-s1", turnId: stream.hostTurnId },
                        kind: "acp_cancel",
                        threadId: threadId as never,
                        userId: ownerId,
                    },
                    Date.now(),
                ),
        );

        expect(cancelCall).toEqual({ callId: expect.any(String) });
    });

    it("is the owner's alone", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await openSession(device);
        const stranger = await insertUser();

        await sendText(threadId);
        await expect(cancel(threadId, stranger)).rejects.toThrow(NOT_FOUND);
        expect(await streamField(threadId, "hostState")).toBe("accepted");
    });
});

describe("answerHostPermission", () => {
    const answer = async (threadId: string, requestId: string, optionId: string, userId = ownerId) =>
        await signedIn(harness, userId).mutation(remote.answerHostPermission as never, { optionId, requestId, threadId } as never);

    const waiting = async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await openSession(device);

        await sendText(threadId);

        const stream = await streamOf(threadId);

        await addRequest(stream._id, 0, "r1");

        return { device, stream, threadId };
    };

    it("lists only the options that can be sent: allow once and reject once", async () => {
        const { threadId } = await waiting();
        const pending = (await as(ownerId).query(remote.getHostPendingPermissions as never, { threadId } as never)) as Row[];

        expect(pending).toHaveLength(1);
        expect(pending[0]?.options.map((option: Row) => option.kind)).toEqual(["allow_once", "reject_once"]);
        expect(JSON.stringify(pending)).not.toContain("always");
        expect(pending[0]?.hidesText).toBe(false);
    });

    it("says that a request hides something, from a computer that sends no word on it", async () => {
        const { stream, threadId } = await waiting();

        await run(async (ctx) => {
            await ctx.db.persistentChunks.insert({
                event: { command: "ls \u{202E}evil", kind: "permission_request", options: [], requestId: "r2", tool: "Run a command" },
                seq: 1,
                streamId: stream._id,
                text: "",
            } as never);
            await ctx.db.patch("persistentStreams", stream._id as never, { hostPendingPermissions: ["r1", "r2"] });
        });

        const pending = (await as(ownerId).query(remote.getHostPendingPermissions as never, { threadId } as never)) as Row[];

        expect(pending.map((request) => [request.requestId, request.hidesText])).toEqual([
            ["r1", false],
            ["r2", true],
        ]);
    });

    it("takes a decline from an admin acting as the person, and never an allow", async () => {
        const { threadId } = await waiting();

        impersonation.by = "admin";

        try {
            await expect(answer(threadId, "r1", "r1-allow_once")).rejects.toThrow("Only the person can allow this");
            expect(await rows("deviceCalls", { toolName: "acp_permission_answer" })).toHaveLength(0);
            await expect(answer(threadId, "r1", "r1-reject_once")).resolves.toEqual({ sent: true });
        } finally {
            impersonation.by = undefined;
        }
    });

    it("takes an allow from the person's phone", async () => {
        const { threadId } = await waiting();
        const phone = await signedInWith(harness, ownerId, { clientGrant: "mobile" });

        await expect(phone.mutation(remote.answerHostPermission as never, { optionId: "r1-allow_once", requestId: "r1", threadId } as never)).resolves.toEqual({
            sent: true,
        });
    });

    it("takes no allow from a browser extension's sign-in", async () => {
        const { threadId } = await waiting();
        const extension = await signedInNotOwn(harness, ownerId, "extension");

        await expect(
            extension.mutation(remote.answerHostPermission as never, { optionId: "r1-allow_once", requestId: "r1", threadId } as never),
        ).rejects.toThrow("Only the person can allow this");
        expect(await rows("deviceCalls", { toolName: "acp_permission_answer" })).toHaveLength(0);
    });

    it("offers only a decline for a request that was cut, and refuses an allow for it", async () => {
        const { stream, threadId } = await waiting();

        await addRequest(stream._id, 1, "r2", ["allow_once", "reject_once"], false);
        await run(async (ctx) => await ctx.db.patch("persistentStreams", stream._id, { hostPendingPermissions: ["r1", "r2"] }));

        const pending = (await as(ownerId).query(remote.getHostPendingPermissions as never, { threadId } as never)) as Row[];
        const cut = pending.find((request) => request.requestId === "r2");

        expect(cut).toMatchObject({ incomplete: true });
        expect(cut?.options.map((option: Row) => option.kind)).toEqual(["reject_once"]);
        await expect(answer(threadId, "r2", "r2-allow_once")).rejects.toThrow(NOT_OFFERED);
        await expect(answer(threadId, "r2", "r2-reject_once")).resolves.toEqual({ sent: true });
    });

    it("lists the plan the agent proposes with its request", async () => {
        const { stream, threadId } = await waiting();
        const plan = "# Plan\n\n1. Read the code";

        await run(async (ctx) => {
            await ctx.db.persistentChunks.insert({
                event: { kind: "permission_request", options: [], plan, requestId: "r3", tool: "Ready to code?", toolKind: "switch_mode" },
                seq: 3,
                streamId: stream._id,
                text: "",
            });
            await ctx.db.patch("persistentStreams", stream._id, { hostPendingPermissions: ["r3"] });
        });

        await expect(as(ownerId).query(remote.getHostPendingPermissions as never, { threadId } as never)).resolves.toMatchObject([{ plan, requestId: "r3" }]);
    });

    describe("from the phone's alert (channel push-action)", () => {
        const request = async (streamId: string, seq: number, requestId: string, extra: Row) =>
            await run(async (ctx) => {
                await ctx.db.persistentChunks.insert({
                    event: {
                        kind: "permission_request",
                        options: [
                            { kind: "allow_once", name: "Allow", optionId: `${requestId}-allow_once` },
                            { kind: "reject_once", name: "Reject", optionId: `${requestId}-reject_once` },
                        ],
                        requestId,
                        tool: "Run",
                        ...extra,
                    },
                    seq,
                    streamId,
                    text: "",
                });
            });
        const alertAnswer = async (threadId: string, args: Row, channel: "push-action" | null = "push-action") =>
            await signedIn(harness, ownerId).mutation(
                remote.answerHostPermission as never,
                { ...(channel !== null && { channel }), requestId: "r7", threadId, ...args } as never,
            );
        const commandWaiting = async (extra?: Row) => {
            const { stream, threadId } = await waiting();

            await request(stream._id, 7, "r7", extra ?? { command: "npm test" });
            await run(async (ctx) => await ctx.db.patch("persistentStreams", stream._id, { hostPendingPermissions: ["r7"] }));

            return threadId;
        };

        it("refuses to allow a request that runs a command, and queues nothing", async () => {
            const threadId = await commandWaiting();

            await expect(alertAnswer(threadId, { optionId: "r7-allow_once" })).rejects.toThrow(COMMAND_ONLY_WHERE_SHOWN);
            expect(await rows("deviceCalls", { toolName: "acp_permission_answer" })).toHaveLength(0);
        });

        it("still declines a request that runs a command", async () => {
            const threadId = await commandWaiting();

            await expect(alertAnswer(threadId, { decline: true })).resolves.toEqual({ sent: true });
            await expect(alertAnswer(threadId, { optionId: "r7-reject_once" })).resolves.toEqual({ sent: true });
        });

        it("lets the web card and the computer allow it, which show the command and name no channel", async () => {
            const threadId = await commandWaiting();

            await expect(alertAnswer(threadId, { optionId: "r7-allow_once" }, null)).resolves.toEqual({ sent: true });
        });

        it("refuses to allow a plan the alert does not show, says so, and still declines it", async () => {
            const threadId = await commandWaiting({ plan: "1. Delete everything", toolKind: "switch_mode" });

            await expect(alertAnswer(threadId, { optionId: "r7-allow_once" })).rejects.toThrow(PLAN_ONLY_WHERE_SHOWN);
            // The alert cannot say that it showed the plan either.
            await expect(alertAnswer(threadId, { optionId: "r7-allow_once", planShown: true })).rejects.toThrow(PLAN_ONLY_WHERE_SHOWN);
            await expect(alertAnswer(threadId, { decline: true })).resolves.toEqual({ sent: true });
        });

        it("neither lists nor takes an option that ends the agent's permission checks, and lists what allows least first", async () => {
            const offered = [
                { kind: "allow_once", name: "Yes, and bypass permissions", optionId: "plan_bypass" },
                { kind: "allow_once", name: "Yes, auto-accept edits", optionId: "plan_accept_edits" },
                { kind: "allow_once", name: "Yes, manually approve edits", optionId: "plan_default" },
                { kind: "reject_once", name: "No", optionId: "no" },
            ];
            const threadId = await commandWaiting({ options: offered, plan: "1. Do it", toolKind: "switch_mode" });
            const [pending] = (await as(ownerId).query(remote.getHostPendingPermissions as never, { threadId } as never)) as Row[];

            expect(pending?.options.filter((option: Row) => option.kind === "allow_once").map((option: Row) => option.optionId)).toEqual([
                "plan_default",
                "plan_accept_edits",
            ]);
            await expect(alertAnswer(threadId, { optionId: "plan_bypass", planShown: true }, null)).rejects.toThrow("did not offer that option");
            expect(await rows("deviceCalls", { toolName: "acp_permission_answer" })).toHaveLength(0);
        });

        it("lets a card allow a plan only when it says that it showed it, so an app from before plans were shown cannot", async () => {
            const threadId = await commandWaiting({ plan: "1. Delete everything", toolKind: "switch_mode" });

            await expect(alertAnswer(threadId, { optionId: "r7-allow_once" }, null)).rejects.toThrow(PLAN_ONLY_WHERE_SHOWN);
            expect(await rows("deviceCalls", { toolName: "acp_permission_answer" })).toHaveLength(0);
            await expect(alertAnswer(threadId, { optionId: "r7-allow_once", planShown: true }, null)).resolves.toEqual({ sent: true });
        });

        it.each([
            ["an older computer, which sends the kind and not the plan", {}],
            ["an agent whose plan is blank", { plan: " \n" }],
        ])("refuses it from the alert and from a card for %s: nobody was shown a plan", async (_case, extra) => {
            const threadId = await commandWaiting({ ...extra, toolKind: "switch_mode" });
            const [listed] = (await as(ownerId).query(remote.getHostPendingPermissions as never, { threadId } as never)) as Row[];

            expect(listed).toMatchObject({ planMissing: true });
            expect(listed?.options.map((option: Row) => option.kind)).toEqual(["reject_once"]);
            await expect(alertAnswer(threadId, { optionId: "r7-allow_once" })).rejects.toThrow(PLAN_ONLY_WHERE_SHOWN);
            await expect(alertAnswer(threadId, { optionId: "r7-allow_once", planShown: true }, null)).rejects.toThrow(PLAN_ONLY_WHERE_SHOWN);
            await expect(alertAnswer(threadId, { decline: true }, null)).resolves.toEqual({ sent: true });
        });

        it("still allows a request that names only a target, the limit of the alert", async () => {
            const threadId = await commandWaiting({ target: "/work/notes.txt" });

            await expect(alertAnswer(threadId, { optionId: "r7-allow_once" })).resolves.toEqual({ sent: true });
        });

        it.each([
            ["a target", { target: "/work/a\u{202E}txt.md" }],
            ["a tool", { tool: "Write\u{200B}" }],
            ["a folder", { folder: "/work/\u{202E}app", target: "/work/notes.txt" }],
            [
                "an option name",
                {
                    options: [
                        { kind: "allow_once", name: "Allow\u{202E}", optionId: "r7-allow_once" },
                        { kind: "reject_once", name: "Reject", optionId: "r7-reject_once" },
                    ],
                },
            ],
        ])("refuses to allow a request whose %s holds a hidden character, queues nothing, and still declines", async (_case, extra) => {
            const threadId = await commandWaiting(extra);

            await expect(alertAnswer(threadId, { optionId: "r7-allow_once" })).rejects.toThrow("hidden characters");
            expect(await rows("deviceCalls", { toolName: "acp_permission_answer" })).toHaveLength(0);
            await expect(alertAnswer(threadId, { decline: true })).resolves.toEqual({ sent: true });
        });

        it("lets the web card allow a request whose target holds a hidden character, which spells it out", async () => {
            const threadId = await commandWaiting({ target: "/work/a\u{202E}txt.md" });

            await expect(alertAnswer(threadId, { optionId: "r7-allow_once" }, null)).resolves.toEqual({ sent: true });
        });

        it("still allows a target with a joiner a script explains from the alert", async () => {
            const threadId = await commandWaiting({ target: "/work/\u{645}\u{200C}\u{62E}.txt" });

            await expect(alertAnswer(threadId, { optionId: "r7-allow_once" })).resolves.toEqual({ sent: true });
        });

        describe("for an execute-kind request whose command the computer did not find", () => {
            it("refuses an allow from the alert, queues nothing, and still declines", async () => {
                const threadId = await commandWaiting({ toolKind: "execute" });

                await expect(alertAnswer(threadId, { optionId: "r7-allow_once" })).rejects.toThrow(COMMAND_ONLY_WHERE_SHOWN);
                expect(await rows("deviceCalls", { toolName: "acp_permission_answer" })).toHaveLength(0);
                await expect(alertAnswer(threadId, { decline: true })).resolves.toEqual({ sent: true });
            });

            it("lets the web card and the computer allow it, which name no channel", async () => {
                const threadId = await commandWaiting({ toolKind: "execute" });

                await expect(alertAnswer(threadId, { optionId: "r7-allow_once" }, null)).resolves.toEqual({ sent: true });
            });

            it("still allows an edit-kind request from the alert", async () => {
                const edit = await commandWaiting({ toolKind: "edit" });

                await expect(alertAnswer(edit, { optionId: "r7-allow_once" })).resolves.toEqual({ sent: true });
            });

            it("lists the kind in the pending requests", async () => {
                const threadId = await commandWaiting({ toolKind: "execute" });
                const pending = (await as(ownerId).query(remote.getHostPendingPermissions as never, { threadId } as never)) as Row[];

                expect(pending[0]).toMatchObject({ requestId: "r7", toolKind: "execute" });
            });
        });

        describe("for a chat locked after the alert went out", () => {
            const lockedWaiting = async () => {
                const threadId = await commandWaiting({ target: "/work/notes.txt" });

                await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { lockedAt: Date.now() }));

                return threadId;
            };

            it("refuses an Approve and a Deny from the alert, and queues nothing", async () => {
                const threadId = await lockedWaiting();

                await expect(alertAnswer(threadId, { optionId: "r7-allow_once" })).rejects.toThrow("This chat is locked.");
                await expect(alertAnswer(threadId, { decline: true })).rejects.toThrow("This chat is locked.");
                await expect(alertAnswer(threadId, { optionId: "r7-reject_once" })).rejects.toThrow("This chat is locked.");
                expect(await rows("deviceCalls", { toolName: "acp_permission_answer" })).toHaveLength(0);
            });

            it("carries the locked-chat code the cloud chat's refusal carries", async () => {
                const threadId = await lockedWaiting();

                await expect(alertAnswer(threadId, { optionId: "r7-allow_once" })).rejects.toMatchObject({
                    code: "FORBIDDEN",
                    data: { code: "THREAD_LOCKED" },
                });
            });

            it("still takes an answer from the chat's own card, which names no channel", async () => {
                const threadId = await lockedWaiting();

                await expect(alertAnswer(threadId, { optionId: "r7-allow_once" }, null)).resolves.toEqual({ sent: true });
            });
        });
    });

    describe("a decline that names no option", () => {
        it("is queued as its own signed action, which names no option, when the agent offered no way to say no", async () => {
            const { stream, threadId } = await waiting();

            // The agent offered an allow and nothing else: there is no reject option to send, and the request must still be declinable.
            await run(async (ctx) => {
                await ctx.db.persistentChunks.insert({
                    event: {
                        kind: "permission_request",
                        options: [{ kind: "allow_once", name: "Yes", optionId: "only-allow" }],
                        requestId: "r5",
                        tool: "Run tests",
                    },
                    seq: 5,
                    streamId: stream._id,
                    text: "",
                });
                await ctx.db.patch("persistentStreams", stream._id, { hostPendingPermissions: ["r5"] });
            });

            await expect(
                signedIn(harness, ownerId).mutation(remote.answerHostPermission as never, { decline: true, requestId: "r5", threadId } as never),
            ).resolves.toEqual({
                sent: true,
            });

            const [call] = await rows("deviceCalls", { toolName: "acp_permission_answer" });
            const input = (JSON.parse(call?.envelope as string) as Row).input as Row;

            expect(input).toEqual({ decline: true, requestId: "r5", sessionId: "host-s1" });
            expect(input).not.toHaveProperty("optionId");
            // Nor a chat title: the computer audits the envelope, and the chat may be locked by the time it is delivered.
            expect((JSON.parse(call?.envelope as string) as Row).threadTitle).toBe("");
        });

        it("is refused beside an option, or with neither, and for a request that is not waiting", async () => {
            const { threadId } = await waiting();
            const mutate = async (args: Row) =>
                await signedIn(harness, ownerId).mutation(remote.answerHostPermission as never, { requestId: "r1", threadId, ...args } as never);

            await expect(mutate({ decline: true, optionId: "r1-allow_once" })).rejects.toThrow("Name an option, or decline.");
            await expect(mutate({})).rejects.toThrow("Name an option, or decline.");
            await expect(mutate({ decline: false })).rejects.toThrow("Name an option, or decline.");
            await expect(mutate({ decline: true, requestId: "nope" })).resolves.toEqual({ reason: "not_waiting", sent: false });
            expect(await rows("deviceCalls", { toolName: "acp_permission_answer" })).toHaveLength(0);
        });

        it("goes through for a tainted session too", async () => {
            const { threadId } = await waiting();
            const [session] = await rows("acpSessions", { threadId });

            await run(async (ctx) => await ctx.db.patch("acpSessions", session!._id, { taintedBy: ["files"] }));
            await expect(
                signedIn(harness, ownerId).mutation(remote.answerHostPermission as never, { decline: true, requestId: "r1", threadId } as never),
            ).resolves.toEqual({
                sent: true,
            });
        });
    });

    describe("a session that was handed untrusted content", () => {
        it("keeps the taint a send carried on the session, signs it on later sends, and starts offering a decline alone", async () => {
            const device = await pairedDevice(ownerId);
            const threadId = await openSession(device);

            // The turn carries a taint of its own; the session keeps it for the turns after, which carry none.
            const [opened] = await rows("acpSessions", { threadId });

            expect(opened?.taintedBy).toBeUndefined();
            await run(
                async (ctx) =>
                    await queueHostTurn(
                        ctx,
                        {
                            origin: undefined,
                            session: opened as never,
                            taintedBy: ["files"],
                            text: "use my skill",
                            threadId: threadId as never,
                            userId: ownerId,
                        },
                        Date.now(),
                    ),
            );

            const [session] = await rows("acpSessions", { threadId });

            expect(session?.taintedBy).toEqual(["files"]);

            const [stream] = await rows("persistentStreams", { threadId });

            await run(async (ctx) => await ctx.db.patch("persistentStreams", stream!._id, { status: "completed" }));
            await sendText(threadId, "and another one");

            const sentCalls = await rows("deviceCalls", { toolName: "acp_send" });

            expect(sentCalls.map((call) => call.taintedBy)).toEqual([["files"], ["files"]]);

            const streams = await rows("persistentStreams", { threadId });
            const live = streams.find((candidate) => candidate._id !== stream!._id) as Row;

            await addRequest(live._id, 0, "r1");

            const pending = (await as(ownerId).query(remote.getHostPendingPermissions as never, { threadId } as never)) as Row[];

            expect(pending).toHaveLength(1);
            expect(pending[0]).toMatchObject({ requestId: "r1", tainted: true });
            expect(pending[0]?.options.map((option: Row) => option.kind)).toEqual(["reject_once"]);
        });

        it("refuses an allow, queues nothing for it, and still sends a decline", async () => {
            const { threadId } = await waiting();
            const [session] = await rows("acpSessions", { threadId });

            await run(async (ctx) => await ctx.db.patch("acpSessions", session!._id, { taintedBy: ["web", "device"] }));

            await expect(answer(threadId, "r1", "r1-allow_once")).rejects.toThrow(ONLY_ON_THE_COMPUTER);
            expect(await rows("deviceCalls", { toolName: "acp_permission_answer" })).toHaveLength(0);

            await expect(answer(threadId, "r1", "r1-reject_once")).resolves.toEqual({ sent: true });

            const [call] = await rows("deviceCalls", { toolName: "acp_permission_answer" });

            expect(JSON.parse(call?.input as string)).toMatchObject({ optionId: "r1-reject_once", requestId: "r1" });
        });
    });

    it("queues a signed acp_permission_answer for an option the agent offered, with no chat title in it", async () => {
        const { device, threadId } = await waiting();

        await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { title: "A private plan" }));
        await expect(answer(threadId, "r1", "r1-allow_once")).resolves.toEqual({ sent: true });

        const [call] = await rows("deviceCalls", { toolName: "acp_permission_answer" });
        const envelope = JSON.parse(call?.envelope as string) as Row;

        expect(envelope).toMatchObject({ deviceId: device.deviceId, threadTitle: "", tool: "acp_permission_answer" });
        expect(call?.envelope).not.toContain("A private plan");
        expect(envelope.input).toEqual({ optionId: "r1-allow_once", requestId: "r1", sessionId: "host-s1" });
    });

    it("never sends an 'always' option, one the agent did not offer, or an answer to a request that is not waiting", async () => {
        const { threadId } = await waiting();

        await expect(answer(threadId, "r1", "r1-allow_always")).rejects.toThrow(NOT_OFFERED);
        await expect(answer(threadId, "r1", "invented")).rejects.toThrow(NOT_OFFERED);
        await expect(answer(threadId, "r2", "r1-allow_once")).resolves.toEqual({ reason: "not_waiting", sent: false });
        expect(await rows("deviceCalls", { toolName: "acp_permission_answer" })).toHaveLength(0);
    });

    it("is the owner's alone", async () => {
        const { threadId } = await waiting();
        const stranger = await insertUser();

        await expect(answer(threadId, "r1", "r1-allow_once", stranger)).rejects.toThrow(NOT_FOUND);
        await expect(as(stranger).query(remote.getHostPendingPermissions as never, { threadId } as never)).resolves.toEqual([]);
    });

    it("reports a busy computer instead of queuing past the open-call budget", async () => {
        const { stream, threadId } = await waiting();

        await addRequests(stream._id, ["r1", "r2", "r3"]);

        // Three open commands is the budget (`MAX_OPEN_ACP_CALLS_PER_DEVICE`) and the send holds one; nothing is claimed
        // here, so the answers stay open.
        for (const id of ["r1", "r2"]) {
            await expect(answer(threadId, id, `${id}-allow_once`)).resolves.toEqual({ sent: true });
        }

        await expect(answer(threadId, "r3", "r3-allow_once")).resolves.toEqual({ reason: "busy", sent: false });
    });

    it("reports an outdated computer as outdated, not busy", async () => {
        const { device, threadId } = await waiting();

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId, { hostProtocol: MIN_DEVICE_PROTOCOL - 1 }));
        await expect(answer(threadId, "r1", "r1-allow_once")).resolves.toEqual({ reason: "outdated", sent: false });
    });

    it("does not report a still-pending answer as sent once its computer has gone outdated, but a claimed one stays sent", async () => {
        const { device, threadId } = await waiting();

        await expect(answer(threadId, "r1", "r1-allow_once")).resolves.toEqual({ sent: true });
        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId, { hostProtocol: MIN_DEVICE_PROTOCOL - 1 }));
        await expect(answer(threadId, "r1", "r1-allow_once")).resolves.toEqual({ reason: "outdated", sent: false });

        const [call] = await rows("deviceCalls", { toolName: "acp_permission_answer" });

        await run(async (ctx) => await ctx.db.patch("deviceCalls", call!._id, { claimedAt: Date.now(), status: "claimed" }));
        await expect(answer(threadId, "r1", "r1-allow_once")).resolves.toEqual({ sent: true });
    });

    it("queues one answer per request: a second tap, or the other device, finds the first on its way", async () => {
        const { threadId } = await waiting();

        await expect(answer(threadId, "r1", "r1-allow_once")).resolves.toEqual({ sent: true });
        await expect(answer(threadId, "r1", "r1-allow_once")).resolves.toEqual({ sent: true });
        // The allow is the one on its way: a decline now is not told as sent.
        await expect(answer(threadId, "r1", "r1-reject_once")).resolves.toEqual({ reason: "not_waiting", sent: false });

        const queued = await rows("deviceCalls", { toolName: "acp_permission_answer" });

        expect(queued).toHaveLength(1);
        expect(JSON.parse(queued[0]?.input as string)).toMatchObject({ optionId: "r1-allow_once" });
    });
});

describe("the last turn's end, for Continue", () => {
    it("reads off the last stream, so a restart after the reaper still offers it", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await openSession(device);

        await sendText(threadId);
        await as(ownerId).mutation(remote.cancelHostTurn as never, { threadId } as never);

        const session = (await as(ownerId).query(getHostSession as never, { threadId } as never)) as Row;

        expect(session).toMatchObject({ lastEndReason: "stopped", status: "idle" });
    });
});

describe("POST /hosts/send", () => {
    const post = async (body: unknown): Promise<number> => {
        const request = new Request("https://example.test/hosts/send", { body: typeof body === "string" ? body : JSON.stringify(body), method: "POST" });
        const response = await send.hostSendHttpAction({} as never, request);

        return response.status;
    };

    it("refuses a body that is not a send before it asks who is calling", async () => {
        vi.stubEnv("LLM_GATEWAY_SIGNING_SECRET", "secret");

        await expect(post("not json")).resolves.toBe(400);
        await expect(post({ requestId: "r", text: "hi" })).resolves.toBe(400);
        await expect(post({ requestId: "r", text: " ".repeat(3), threadId: "t" })).resolves.toBe(400);
        await expect(post({ requestId: "r", text: "x".repeat(30_001), threadId: "t" })).resolves.toBe(400);
        // A body far past a prompt's worth is refused unread, with or without a Content-Length.
        await expect(post({ extra: "x".repeat(200_000), requestId: "r", text: "hi", threadId: "t" })).resolves.toBe(413);
        await expect(post({ requestId: "", text: "hi", threadId: "t" })).resolves.toBe(400);
        await expect(post({ requestId: "r", text: "hi", threadId: "t", unlockProof: 5 })).resolves.toBe(400);
        await expect(post({ requestId: "r", text: "hi", threadId: "t", unlockProof: "x".repeat(5000) })).resolves.toBe(400);
    });

    it("takes hidden characters out before the checks, so the cap and the empty check apply to the text sent", async () => {
        vi.stubEnv("LLM_GATEWAY_SIGNING_SECRET", "secret");

        // Only hidden characters is an empty prompt.
        await expect(post({ requestId: "r", text: "\u{E0041}\u{202E}", threadId: "t" })).resolves.toBe(400);
        // 30,000 visible characters and one tag character: the tag goes, so the text is within the cap and the request
        // reaches the caller check (401 with no identity).
        await expect(post({ requestId: "r", text: `${"x".repeat(30_000)}\u{E0041}`, threadId: "t" })).resolves.toBe(401);
    });
});
