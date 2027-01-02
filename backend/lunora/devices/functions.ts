/**
 * Device execution — the procedures the web app calls.
 * A device is one paired install of the
 * desktop shell; every procedure here is its OWNER's alone, and every
 * `deviceId` from arguments is compared against the caller.
 *
 * The page is a dumb pipe: what it relays from the device (manifest, results)
 * carries the device's HMAC and is verified here, and what it relays to the
 * device (call envelopes) carries ours. Nothing here can approve a call — that
 * happens in the shell's local window.
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { ACP_CLEARED } from "../acp/lib/constants";
import { onAcpCallEnded, REFUSAL_PREFIX } from "../acp/lib/calls";
import { lacksSearchOff, type OriginRefusal, ORIGINS } from "../acp/lib/origin";
import { COMMIT_LOCKED_REASON, COMMIT_OUTDATED_REASON } from "../acp/lib/commit-input";
import { projectOfContextStamp } from "../acp/lib/context-stamp";
import { hasOpenCommit } from "../acp/lib/open-commit";
import { carryCallOf } from "../acp/lib/carry-calls";
import { MOVE_BUSY_WORD, MOVE_GONE_WORD, MOVE_OUTDATED_WORD } from "../acp/lib/move-result";
import { activeMove } from "../acp/lib/move-marker";
import { sessionOfThread } from "../acp/lib/sessions";
import { othersPlaceRefusal, placeRefusal } from "../acp/lib/run-place";
import { restoreOutputToKeep } from "../acp/lib/restore-end";
import { phraseOfRefusal, RESTORE_BUSY_REASON, RESTORE_LOCKED_REASON } from "../acp/lib/restore-reasons";
import { namesBlock } from "../acp/lib/restore-result";
import { liveHostStream } from "../acp/lib/waiting-requests";
import { CONTEXT_OFF_NOTICE, CONTEXT_SCOPE_NOTICE, OUTDATED_NOTICE } from "../acp/lib/start";
import { callerSessionNotOwn, callerSignInStanding } from "../auth/lib/caller-session";
import { requireLiveSignIn } from "../auth/lib/live-sign-in";
import { isThreadLocked } from "../lib/thread-lock";
import { internal } from "../_generated/internal";
import { authMutation, authQuery, rateLimit, refuseImpersonated } from "../lib/crpc";
import { patchRow } from "../lib/patch";
import { MAX_LENGTH } from "../lib/validators";
import { setShardRoute, shardRouteOwner } from "../lib/shard-routes";
import { decryptKey } from "../lib/encryption";
import {
    ACP_CLAIM_LEASE_MS,
    DEVICE_SIGNATURE_WINDOW_MS,
    isSettingsTool,
    MAX_APP_VERSION_INPUT_LENGTH,
    DEVICE_PICTURE_KEPT_MS,
    MAX_DEVICE_OUTPUT_BYTES,
    MAX_DEVICE_SCOPE_PROJECTS,
    MAX_DEVICE_SERVERS,
    MAX_DEVICES_PER_USER,
    MAX_MANIFEST_BYTES,
} from "./lib/constants";
import { isAppVersion } from "./lib/app-version";
import { recordJobResult, serversToKeep, stopJobOfCall } from "./lib/jobs";
import { relayRttOf } from "./lib/relay-rtt";
import { readCommandEnd, takeCommandEnd } from "./lib/wake";
import { noteShardActivity } from "../lib/shard-housekeeping";
import { readLoadWarnings } from "./lib/load";
import { loadChangeOf, loadView } from "./lib/load-agents";
import { isOwnBrowser, ownBrowserTools } from "./lib/extension";
import { announceNewDevice, assertMayPair, assertRoomForDevice, insertDevice } from "./lib/register";
import { removeDevice } from "./lib/remove-device";
import { isSimulatorTool } from "./lib/simulator-output";
import { parseAcpOffers, parseFilesFolders, parseFolderFacts, parseManifestTools, parseSwitchId, parseUnattended } from "./lib/manifest";
import { filterOwnProjectIds, isDeviceInScope, ownProjectTitles, resolveThreadProject } from "./lib/scope";
import {
    canTakeCommit,
    carriesContext,
    claimWindowMs,
    inputWithoutContext,
    isAcpAuthTool,
    isAcpUsageTool,
    isAcpTool,
    isBlockUndoCapable,
    isCheckpointCapable,
    folderFactsOf,
    isHandoffCapable,
    isKeyStartCapable,
    isMoveCapable,
    isRetireCapable,
    isContextCapable,
    isDeviceOnline,
    isDeviceOutdated,
    isForwardPhase,
    isLongRunningAcpCall,
    isUnattendedCapable,
    isWebhookRunCapable,
    keySwitchOf,
    othersSwitchOf,
    unattendedSwitchOf,
    worktreeRefusalOf,
} from "./lib/state";
import { capUtf8, clockSkewData, clockSkewMessage, isFreshTimestamp, parseSignedPayload, utf8Length, verifyDevicePayload } from "./lib/signing";
import { vDeviceCallView, vDevicePlatform, vDeviceView, vDeviceCallStatusView } from "./validators";
import { cutText } from "../lib/cut-text";

const vDeviceName = v.string().check((value) => value.trim().length > 0 && value.length <= 80, { message: "Name must be 1-80 characters" });

/** Results carry at most the output cap plus JSON overhead; the backend re-caps anyway. */
export const MAX_RESULT_PAYLOAD_CHARS = MAX_DEVICE_OUTPUT_BYTES * 2 + 8192;

// A payload the page relays is bounded before any crypto runs; its signature is a hex HMAC.
const vManifestPayload = v.string().check((value) => value.length > 0 && utf8Length(value) <= MAX_MANIFEST_BYTES, { message: "Payload too large" });
const vResultPayload = v.string().check((value) => value.length > 0 && value.length <= MAX_RESULT_PAYLOAD_CHARS, { message: "Payload too large" });
const HEX_SIGNATURE = /^[0-9a-f]{64}$/u;
const vSignature = v.string().check((value) => HEX_SIGNATURE.test(value), { message: "Invalid signature" });

/** A progress report is a few short fields; anything longer is not one. */
const vProgressPayload = v.string().check((value) => value.length > 0 && value.length <= 1024, { message: "Payload too large" });
const PHASES: ReadonlySet<string> = new Set(["prompting", "running"]);

const RESULT_STATUSES: ReadonlySet<string> = new Set(["completed", "denied", "failed"]);
const DECISIONS: ReadonlySet<string> = new Set(["always", "denied", "once", "rule", "timeout"]);
const OUTPUT_PREVIEW_CHARS = 4000;

/**
 * What the relaying desktop names when it acts for a server it reaches over SSH. An optional argument on every
 * relay procedure: a host is addressed WITH the desktop that holds it, and a desktop without one.
 */
const vViaDeviceId = v.optional(v.id("devices"));

/**
 * The caller's device, or NOT_FOUND — a stranger's id reads exactly like a missing one. `viaDeviceId` must be the
 * desktop the row names (`undefined` for a device without one), so a desktop cannot act for another desktop's host.
 * That is an ownership check, not a security control: a client can name any device it owns. What stops a
 * desktop that does not hold a host's secret is the signature check on its results.
 */
const requireOwnDevice = async (
    ctx: Pick<MutationCtx, "db">,
    deviceId: Id<"devices">,
    userId: string,
    viaDeviceId?: Id<"devices">,
    { primary = false }: { primary?: boolean } = {},
): Promise<Doc<"devices">> => {
    const device = await ctx.db.devices.findFirst({ where: { _id: deviceId, userId }, ...(primary && { consistency: "primary" as const }) });

    if (!device || device.viaDeviceId !== viaDeviceId) {
        throw new LunoraError("NOT_FOUND", "Device not found");
    }

    return device;
};

const deviceSecret = async (device: Doc<"devices">): Promise<string> => {
    if (device.encryptedSecret === undefined) {
        throw new LunoraError("FORBIDDEN", "Device is not paired");
    }

    return await decryptKey(device.encryptedSecret, "device-secrets");
};

/**
 * Pairs a new device. Returns its secret ONCE: the page hands it straight to
 * the shell (`device_pair`), which stores it only after a local confirmation
 * click. Guests and impersonating admins cannot pair — a device runs code as
 * the real person at the keyboard.
 */
export const registerDevice = authMutation
    .use(rateLimit("devices/register"))
    .input({ name: vDeviceName, platform: vDevicePlatform, viaDeviceId: vViaDeviceId })
    .output(v.object({ deviceId: v.string(), secret: v.string() }))
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;

        // The pairing outlives the sign-in, so the sign-in must be live now.
        await requireLiveSignIn(ctx);

        // Its name is in every tool description of the device, and its secret answers the device's calls as the person's own computer:
        // only the owner's own sign-in pairs one, never an admin acting as them or a browser extension's grant.
        if (await callerSessionNotOwn(ctx)) {
            throw new LunoraError("FORBIDDEN", "A device cannot be paired while impersonating or from a browser extension");
        }

        await assertMayPair(ctx, userId);
        await assertRoomForDevice(ctx, userId);

        // A server is paired by a desktop of the caller's that is itself paired directly: no chains.
        if (args.viaDeviceId !== undefined) {
            const desktop = await requireOwnDevice(ctx, args.viaDeviceId, userId);

            // A headless machine (or another server) is paired directly too, but speaks for itself: no relay of ours
            // claims calls for what hangs off it, so a server under it could never answer.
            if (desktop.encryptedSecret === undefined || desktop.transport !== undefined) {
                throw new LunoraError("FORBIDDEN", "The desktop is not paired");
            }
        }

        const { deviceId, secret } = await insertDevice(ctx, {
            alertPending: true,
            name: args.name.trim(),
            platform: args.platform,
            userId,
            ...(args.viaDeviceId !== undefined && { transport: "ssh" as const, viaDeviceId: args.viaDeviceId }),
        });

        // Makes the owner's shard eligible for the pending-alert sweep even if it has been dormant for a while. Best-effort.
        await noteShardActivity(ctx, userId);

        ctx.log.event("devices.register_device", { platform: args.platform, ssh: args.viaDeviceId !== undefined });

        return { deviceId, secret };
    });

/**
 * Tells the owner that a device was just paired from the web. A separate call after `registerDevice` returns, not part of
 * it: the alert is scheduled work, and a failure to hand that work off after the commit must never cost the caller the
 * device's secret. Idempotent per device (the notification's dedupe key), so a repeat call adds nothing.
 */
export const announcePairedDevice = authMutation
    .input({ deviceId: v.id("devices") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const device = await ctx.db.devices.findFirst({ where: { _id: args.deviceId, userId } });

        if (!device) {
            throw new LunoraError("NOT_FOUND", "Device not found");
        }

        await announceNewDevice(ctx, device);

        return null;
    });

/** The caller's paired devices. Online state is the client's to derive from `lastSeenAt` (`DEVICE_ONLINE_WINDOW_MS`). */
export const listDevices = authQuery
    .input({})
    .output(v.array(vDeviceView))
    .query(async ({ ctx }) => {
        const { page } = await ctx.db.devices.findMany({ limit: MAX_DEVICES_PER_USER, orderBy: [{ createdAt: "asc" }], where: { userId: ctx.user.userId } });
        // A deleted project silently drops out of a device's list.
        const liveProjects = await ownProjectTitles(
            ctx,
            ctx.user.userId,
            page.flatMap((device) => device.projectIds ?? []),
        );

        const loads = new Map(await Promise.all(page.map(async (device) => [device._id, await loadView(ctx, ctx.user.userId, device)] as const)));

        return page.map((device) => {
            const load = loads.get(device._id);

            return {
                _id: device._id as string,
                createdAt: device.createdAt,
                name: device.name,
                platform: device.platform,
                toolNames: (device.manifest ?? []).map((tool) => tool.name),
                updateRequired: isDeviceOutdated(device),
                ...(device.acpOffers !== undefined &&
                    device.acpOffers.length > 0 && {
                        acpOffers: device.acpOffers.map((offer) => {
                            const { repoKey, worktreesLeft } = folderFactsOf(device, offer.folderId);
                            const worktreeRefusal = worktreeRefusalOf(device, offer.folderId);
                            const unattendedRefusal = placeRefusal(device, offer);
                            const othersRefusal = othersPlaceRefusal(device, offer);

                            return {
                                ...offer,
                                ...(repoKey !== undefined && { repoKey }),
                                ...(isUnattendedCapable(device) && { unattended: unattendedSwitchOf(device, offer) !== undefined }),
                                ...(isWebhookRunCapable(device) && { unattendedOthers: othersSwitchOf(device, offer) !== undefined }),
                                ...(unattendedRefusal !== undefined && { unattendedRefusal }),
                                ...(othersRefusal !== undefined && { othersRefusal }),
                                ...(worktreeRefusal !== undefined && { worktreeRefusal }),
                                ...(worktreesLeft !== undefined && { worktreesLeft }),
                            };
                        }),
                    }),
                ...(device.appVersion !== undefined && { appVersion: device.appVersion }),
                ...(device.contextPush !== undefined && { contextPush: device.contextPush }),
                ...(isKeyStartCapable(device) && { keyStarts: keySwitchOf(device) !== undefined }),
                ...(device.lastSeenAt !== undefined && { lastSeenAt: device.lastSeenAt }),
                ...(load !== undefined && { load }),
                ...(device.relayRttMs !== undefined && { relayRttMs: device.relayRttMs }),
                ...(device.projectIds !== undefined && {
                    projectIds: device.projectIds.filter((id) => liveProjects.has(id)),
                    scopeProjects: device.projectIds.flatMap((id) => {
                        const title = liveProjects.get(id);

                        return title === undefined ? [] : [{ _id: id as string, title }];
                    }),
                }),
                ...(device.transport !== undefined && { transport: device.transport }),
                ...(device.viaDeviceId !== undefined && { viaDeviceId: device.viaDeviceId as string }),
            };
        });
    });

/**
 * Switches starts from API keys off for one computer. Off only: the computer's own window is the one place that turns them on, and doing so there makes a new
 * switch-on this does not hold for. What a key started already goes on, until it is stopped.
 */
export const switchOffKeyStarts = authMutation
    .use(rateLimit("devices/manage"))
    .input({ deviceId: v.id("devices") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const device = await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: args.deviceId, userId: ctx.user.userId } });

        if (!device) {
            throw new LunoraError("NOT_FOUND", "Device not found");
        }

        if (device.keyStarts !== undefined) {
            await ctx.db.patch("devices", device._id, { keyStartsOffFor: device.keyStarts });
        }

        ctx.log.event("devices.switch_off_key_starts", {});

        return null;
    });

/** The switch-ons the web switched off that are remembered, the newest: far more than a computer has pairs. */
const MAX_SWITCHED_OFF = 200;

/** Switches starts while nobody is there off for one agent in one folder. Off only, as {@link switchOffKeyStarts}. A run at work goes on, until it is stopped. */
export const switchOffUnattended = authMutation
    .use(rateLimit("devices/manage"))
    .input({
        agentKey: v.string().max(128),
        deviceId: v.id("devices"),
        folderId: v.string().max(128),
        // Only the switch under it, for runs that bring what others wrote.
        onlyOthers: v.optional(v.boolean()),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const device = await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: args.deviceId, userId: ctx.user.userId } });

        if (!device) {
            throw new LunoraError("NOT_FOUND", "Device not found");
        }

        const switchId = args.onlyOthers === true ? othersSwitchOf(device, args) : unattendedSwitchOf(device, args);

        if (switchId !== undefined) {
            await ctx.db.patch("devices", device._id, { unattendedOffFor: [...(device.unattendedOffFor ?? []), switchId].slice(-MAX_SWITCHED_OFF) });
        }

        ctx.log.event("devices.switch_off_unattended", {});

        return null;
    });

export const renameDevice = authMutation
    .use(rateLimit("devices/manage"))
    .input({ deviceId: v.id("devices"), name: vDeviceName })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        // The name is in every tool description of the device (`chat/lib/device-tools.ts`): only the owner's own sign-in writes it.
        if (await callerSessionNotOwn(ctx)) {
            throw new LunoraError("FORBIDDEN", "A device cannot be renamed while impersonating or from a browser extension");
        }

        // The owner renames any of their devices, a server included: `viaDeviceId` guards the relay, not this.
        const device = await ctx.db.devices.findFirst({ where: { _id: args.deviceId, userId: ctx.user.userId } });

        if (!device) {
            throw new LunoraError("NOT_FOUND", "Device not found");
        }

        await ctx.db.patch("devices", device._id, { name: args.name.trim() });

        ctx.log.event("devices.rename_device", { renamed: true });

        return null;
    });

/**
 * Where a device's tools are offered: any of the owner's chats, or only threads of the listed projects. Applies to
 * the next turn (the tool set is built per run and re-checked when a call is created). An owner's setting for any
 * of their devices, a server included, like a rename. Never an admin's acting as them: at a machine paired by code nobody is
 * asked before a call runs, so this is where the owner says which chats may use it.
 */
export const setDeviceProjectScope = authMutation
    .use(refuseImpersonated("A device's projects cannot be changed while impersonating"))
    .use(rateLimit("devices/manage"))
    .input({
        deviceId: v.id("devices"),
        scope: v.union(
            v.object({ kind: v.literal("any") }),
            v.object({
                kind: v.literal("projects"),
                projectIds: v.array(v.id("projects")).check((ids) => ids.length <= MAX_DEVICE_SCOPE_PROJECTS, { message: "Too many projects" }),
            }),
        ),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const device = await ctx.db.devices.findFirst({ where: { _id: args.deviceId, userId } });

        if (!device) {
            throw new LunoraError("NOT_FOUND", "Device not found");
        }

        let projectIds: Id<"projects">[] | undefined;

        if (args.scope.kind === "projects") {
            // Only the caller's own projects: another member's project in a shared organization is not theirs to scope by.
            projectIds = [...new Set(args.scope.projectIds)];

            const own = await filterOwnProjectIds(ctx, userId, projectIds);

            if (projectIds.some((id) => !own.has(id))) {
                throw new LunoraError("NOT_FOUND", "Project not found");
            }
        }

        await patchRow(ctx.db, "devices", device, { projectIds });

        ctx.log.event("devices.set_device_project_scope", { projects: projectIds?.length ?? null });

        return null;
    });

/**
 * Unpairs a device from the web — the way out for a lost laptop. The row (and
 * with it the secret) is deleted, so nothing is ever signed for it again; its
 * audit rows stay, carrying the device's name. Revoking a desktop revokes the
 * servers it holds in the same mutation (their secrets live on that desktop);
 * revoking a server alone leaves the desktop paired.
 */
export const revokeDevice = authMutation
    .use(rateLimit("devices/manage"))
    .input({ deviceId: v.id("devices") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const device = await ctx.db.devices.findFirst({ where: { _id: args.deviceId, userId } });

        if (!device) {
            throw new LunoraError("NOT_FOUND", "Device not found");
        }

        const { page: owned } = await ctx.db.devices.findMany({ limit: MAX_DEVICES_PER_USER, where: { userId } });
        const hosts = owned.filter((other) => other.viaDeviceId === device._id);

        for (const revoked of [device, ...hosts]) {
            await removeDevice(ctx, revoked, { actorId: userId, userId });
        }

        ctx.log.event("devices.revoke_device", { hosts: hosts.length, revoked: true });

        return null;
    });

/** When this isolate last confirmed a device's ingest route, so a heartbeat reads the route table once in a while, not every 30 s. */
const routeCheckedAt = new Map<string, number>();
const ROUTE_RECHECK_MS = 10 * 60_000;

/**
 * A device paired before the host ingest existed has no `shardRoutes` row. Its next heartbeat writes it, so it
 * works without re-pairing.
 */
const ensureDeviceRoute = async (ctx: Pick<MutationCtx, "db">, deviceId: string, userId: string, now: number): Promise<void> => {
    if (now - (routeCheckedAt.get(deviceId) ?? 0) < ROUTE_RECHECK_MS) {
        return;
    }

    try {
        if ((await shardRouteOwner(ctx, "device", deviceId)) === null) {
            await setShardRoute(ctx, "device", deviceId, userId);
        }

        routeCheckedAt.set(deviceId, now);
    } catch (error) {
        // A heartbeat must not fail for a route hint; the next one tries again.
        console.error("[devices] Failed to record the ingest route:", error);
    }
};

/**
 * The shell's page beats every 30 s while open. `paired: false` tells it this
 * device is gone (revoked elsewhere), so it offers pairing again. `load` is the
 * computer's signed warnings (`lib/load.ts`); a beat without one clears them,
 * and the agent named beside them.
 */
export const heartbeatDevice = authMutation
    .use(rateLimit("devices/heartbeat"))
    .input({
        deviceId: v.id("devices"),
        load: v.optional(v.object({ payload: v.string().max(512), signature: vSignature })),
        // How long this page's previous beat took to come back (ms). A bad value is dropped, never an error (`lib/relay-rtt.ts`).
        rttMs: v.optional(v.number()),
        viaDeviceId: vViaDeviceId,
    })
    .output(v.object({ paired: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const device = await ctx.db.devices.findFirst({ where: { _id: args.deviceId, userId: ctx.user.userId } });

        if (!device || device.viaDeviceId !== args.viaDeviceId) {
            return { paired: false };
        }

        const report = await readLoadWarnings(args.load, {
            deviceId: device._id as string,
            now: ctx.now,
            secret: async () => await deviceSecret(device),
            windowMs: DEVICE_SIGNATURE_WINDOW_MS,
        });

        // A server's beat is sent by the desktop that holds it, so its round trip is the desktop's, not the server's: none is kept for it.
        const relayRttMs = args.viaDeviceId === undefined ? relayRttOf(args.rttMs) : undefined;

        await patchRow(ctx.db, "devices", device, { lastSeenAt: ctx.now, relayRttMs, ...(await loadChangeOf(ctx, device, report, ctx.now)) });
        await ensureDeviceRoute(ctx, device._id as string, ctx.user.userId, ctx.now);

        ctx.log.event("devices.heartbeat_device", { paired: true });

        return { paired: true };
    });

/**
 * The wire protocol a signed manifest reports: `undefined` only when it is ABSENT (a computer that predates the field).
 * A present but invalid value (a string, a fraction, out of range) is reported as 0, which reads as outdated, never as current.
 */
const parseProtocol = (value: unknown): number | undefined => {
    if (value === undefined) {
        return undefined;
    }

    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1000 ? value : 0;
};

/** The computer's switch for sharing guidance with its agents: a non-boolean (or an absent key) is dropped, never read as on. */
const parseAcpContext = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);

/** The computer's switch for sign-ins from other devices (`acpSignIn`): a non-boolean (or an absent key) is dropped, never read as on. */
const parseAcpSignIn = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);

/** A document a device signed, as it is relayed: the exact string and its signature. */
interface SignedDocument {
    payload: string;
    signature: string;
}

/**
 * Checks and stores a tool list `device` signed, whoever relayed it: the page (`updateDeviceManifest`) or, for a machine paired by code, the
 * machine itself (`service.ts`). The caller has established that the device is its to act for.
 */
export const storeSignedManifest = async (
    ctx: MutationCtx,
    device: Doc<"devices">,
    args: SignedDocument & { appVersion?: string },
): Promise<{ toolCount: number }> => {
    const secret = await deviceSecret(device);

    if (!(await verifyDevicePayload(secret, "manifest", args.payload, args.signature))) {
        throw new LunoraError("FORBIDDEN", "Manifest signature is invalid");
    }

    const { now } = ctx;
    const manifest = parseSignedPayload(args.payload, "manifest", device._id as string);
    const issuedAt = manifest?.issuedAt;

    const retransmit = typeof issuedAt === "number" && device.manifestIssuedAt !== undefined && issuedAt <= device.manifestIssuedAt;

    // A stale stamp is the clock only when it is not an old retransmit of a manifest already taken (or the stamp is ahead).
    if (
        manifest &&
        typeof issuedAt === "number" &&
        Number.isFinite(issuedAt) &&
        !isFreshTimestamp(issuedAt, now, DEVICE_SIGNATURE_WINDOW_MS) &&
        (issuedAt > now || !retransmit)
    ) {
        throw new LunoraError("BAD_REQUEST", clockSkewMessage(issuedAt, now), { data: clockSkewData(issuedAt, now) });
    }

    if (!manifest || !isFreshTimestamp(issuedAt, now, DEVICE_SIGNATURE_WINDOW_MS) || retransmit) {
        throw new LunoraError("BAD_REQUEST", "Manifest is stale or malformed");
    }

    const listed = parseManifestTools(manifest.tools);
    // The person's own browser is that and nothing more, whatever it signs.
    const tools = listed && isOwnBrowser(device) ? ownBrowserTools(listed) : listed;
    const offers = isOwnBrowser(device) ? [] : parseAcpOffers(manifest.acpOffers);

    if (!tools || !offers) {
        throw new LunoraError("BAD_REQUEST", "Manifest tools are invalid");
    }

    // The switches and folders of a computer mean nothing for a browser, so none it signs is kept.
    const facts: Record<string, unknown> = isOwnBrowser(device) ? {} : manifest;
    // Signed with the rest: a computer that predates the field reports none, which is not "outdated".
    const protocol = parseProtocol(facts.protocol);
    const contextPush = parseAcpContext(facts.acpContext);
    const remoteSignIn = parseAcpSignIn(facts.acpSignIn);
    const filesFolders = parseFilesFolders(facts.filesFolders);
    const { folderRepoKeys, worktreeFolders, worktreesLeft } = parseFolderFacts(facts.acpOffers, offers);
    const unattended = parseUnattended(facts.unattended, offers);
    // Not covered by the signature: display-only, so a value that is not shaped like a version is ignored, never an error.
    const appVersion = args.appVersion !== undefined && isAppVersion(args.appVersion) ? args.appVersion : undefined;

    // `undefined` removes the field: a later build that stops reporting the protocol is judged as unreported, not by the old number.
    // The app version is left out of the patch when none was reported, so the stored one stays.
    await patchRow(ctx.db, "devices", device, {
        acpOffers: offers,
        // `undefined` clears it, as for the guidance switch: a manifest that stops reporting it is not still "on".
        acpRemoteSignIn: remoteSignIn,
        // `undefined` clears it: an app put back to an earlier build no longer says it takes a block.
        blockUndo: facts.acpBlockUndo === true ? true : undefined,
        // `undefined` clears it: an app that stops saying so is not still taken to do it.
        codexSearchOff: facts.codexSearchOff === true ? true : undefined,
        // Like the protocol, `undefined` clears it: a manifest that stops reporting the switch is not still "on".
        contextPush,
        // `undefined` clears it, as for the protocol: a build that stops reporting the folders has none on.
        filesFolders,
        // The same: a manifest that names none has none, and a folder that lost its remote must not keep the old one's.
        folderRepoKeys: folderRepoKeys.length > 0 ? folderRepoKeys : undefined,
        hostProtocol: protocol,
        keyStarts: parseSwitchId(facts.keyStarts),
        lastSeenAt: now,
        manifest: tools,
        manifestIssuedAt: issuedAt,
        // `undefined` clears it, as for the others. What the web switched off stays so, whatever the computer reports: only another switch-on has another id.
        unattended: unattended.length > 0 ? unattended : undefined,
        worktreeFolders: worktreeFolders.length > 0 ? worktreeFolders : undefined,
        worktreesLeft: worktreesLeft.length > 0 ? worktreesLeft : undefined,
        ...(appVersion !== undefined && { appVersion }),
    });

    ctx.log.event("devices.update_device_manifest", { toolCount: tools.length });

    return { toolCount: tools.length };
};

/**
 * Stores the device's tool list. The manifest is SIGNED by the device's Rust
 * core, must be fresh and newer than the stored one (no rollback to an older
 * tool set), and is re-validated (`lib/manifest.ts`).
 */
export const updateDeviceManifest = authMutation
    .use(rateLimit("devices/manifest"))
    .input({
        // Wider than what is kept (`MAX_APP_VERSION_LENGTH`): an over-long value is ignored by `isAppVersion`, not a failed manifest update.
        appVersion: v.optional(v.string().max(MAX_APP_VERSION_INPUT_LENGTH)),
        deviceId: v.id("devices"),
        payload: vManifestPayload,
        signature: vSignature,
        viaDeviceId: vViaDeviceId,
    })
    .output(v.object({ toolCount: v.number() }))
    .mutation(async ({ args, ctx }) => {
        const device = await requireOwnDevice(ctx, args.deviceId, ctx.user.userId, args.viaDeviceId);

        return await storeSignedManifest(ctx, device, args);
    });

/**
 * Why a send that carries the account's guidance is not handed to this computer now, or `undefined`: its owner switched sharing off, the
 * thread moved to another project than the one the guidance was read from, or the computer was limited to other projects than that one.
 * Consent and scope are the computer's as they stand when the call is listed or claimed, not as they stood when the send was queued, and
 * the text in the envelope is that of the project the turn's stream was stamped with (`context-stamp.ts`). An ordinary send is never
 * refused here.
 */
const guidanceRefusal = async (ctx: Pick<QueryCtx, "db">, call: Doc<"deviceCalls">, device: Doc<"devices">): Promise<string | undefined> => {
    if (!carriesContext(call)) {
        return undefined;
    }

    if (!isContextCapable(device)) {
        return CONTEXT_OFF_NOTICE;
    }

    // Every row this rests on is read from the primary (the thread, the turn's stream and its stamp, the project; the caller reads the device the
    // same way): a replica that has not seen one must not read it as missing, and refuse a send the owner sees.
    const thread =
        call.threadId === undefined ? null : await ctx.db.threads.findFirst({ consistency: "primary", where: { _id: call.threadId, userId: call.userId } });
    const stream = thread === null ? null : await ctx.db.persistentStreams.findFirst({ consistency: "primary", where: { hostTurnId: turnOf(call) } });
    const stamped = stream?.contextStamp === undefined ? undefined : projectOfContextStamp(stream.contextStamp);

    // A thread that is gone, a send with no stamp, or a thread that moved since cannot show the computer is in scope for the project whose
    // rules the envelope holds: refused, not read as unscoped. A stamp naming no project (the project was unreadable to the person when the
    // send was composed) means the envelope holds no project rules, so there is no project to match: only the computer's own scope applies.
    if (thread === null || stamped === undefined || (stamped !== "" && stamped !== (thread.projectId ?? ""))) {
        return CONTEXT_SCOPE_NOTICE;
    }

    return isDeviceInScope(device, await resolveThreadProject(ctx, thread, call.userId, [device], { primary: true })) ? undefined : CONTEXT_SCOPE_NOTICE;
};

/** Pending calls listed to the relay at most per device, and how many pages of a queue are walked to fill them. */
const PENDING_PER_LIST = 10;
const MAX_PENDING_PAGES = 5;

/** The turn an `acp_send` carries, `""` when its input has none. */
const turnOf = (call: Pick<Doc<"deviceCalls">, "input">): string => {
    try {
        const parsed = JSON.parse(call.input) as { turnId?: unknown };

        return typeof parsed.turnId === "string" ? parsed.turnId : "";
    } catch {
        return "";
    }
};

/**
 * Calls waiting for this device and for the servers it holds — the relay's live
 * query. The page forwards each envelope to the shell, which verifies our
 * signature before anything else. `hostDeviceIds` are the servers the relay
 * speaks for; one that is not the caller's, or is held by another desktop,
 * contributes nothing.
 */
export const listPendingDeviceCalls = authQuery
    .input({
        deviceId: v.id("devices"),
        hostDeviceIds: v.optional(v.array(v.id("devices")).check((ids) => ids.length <= MAX_DEVICES_PER_USER, { message: "Too many servers" })),
    })
    .output(v.array(v.object({ callId: v.string(), deviceId: v.string(), envelope: v.string(), signature: v.string() })))
    .query(async ({ args, ctx }) => {
        const { userId } = ctx.user;

        // Ask `deviceCalls` before `devices` is read, never after: a live query depends on every table it reads, and the heartbeat writes
        // `devices.lastSeenAt` every 30 s, so reading `devices` first re-runs an idle desktop's query on each beat to answer `[]`.
        // Any pending row counts, also one this sign-in is not handed: with a call waiting the query must keep reading `devices`, or a
        // change there would no longer wake it. At most 11 ids, on a shard-local table: no batching of the `in`.
        const waiting = await ctx.db.deviceCalls.findFirst({
            where: { deviceId: { in: [args.deviceId, ...(args.hostDeviceIds ?? [])] }, status: "pending", userId },
        });

        if (!waiting) {
            return [];
        }

        const primary = await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: args.deviceId, userId } });

        // The desktop is the primary device: a server's id is reached only through the desktop that holds it.
        if (!primary || primary.viaDeviceId !== undefined) {
            return [];
        }

        const held = await Promise.all(
            (args.hostDeviceIds ?? []).map(async (id) => await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: id, userId } })),
        );
        const hosts = held.flatMap((host) => (host?.viaDeviceId === args.deviceId ? [host] : []));
        const deviceIds = [args.deviceId, ...hosts.map((host) => host._id)];
        // Whether the request's own sign-in is verifiably the owner's (a live session or grant, from the primary, with no impersonation mark),
        // read once and only when a call carries guidance. A replica that cannot see the session row, or an admin acting as the person, is not that.
        let standing: Promise<boolean> | undefined;
        const verified = async (): Promise<boolean> => {
            standing ??= callerSignInStanding(ctx).then((result) => result === "own");

            return await standing;
        };
        // Calls this sign-in may be listed come first and the page limit applies to them: guidance-bearing calls it cannot receive are skipped,
        // so older hidden ones cannot fill the page and keep a Stop out. The walk is bounded, and each device's own queue is drained oldest first.
        const pendingOf = async (deviceId: Id<"devices">): Promise<Doc<"deviceCalls">[]> => {
            const found: Doc<"deviceCalls">[] = [];
            let cursor: string | undefined;

            for (let pageNumber = 0; pageNumber < MAX_PENDING_PAGES && found.length < PENDING_PER_LIST; pageNumber += 1) {
                const result = await ctx.db.deviceCalls.findMany({
                    cursor,
                    limit: PENDING_PER_LIST,
                    orderBy: [{ createdAt: "asc" }],
                    where: { deviceId, status: "pending", userId },
                });

                for (const call of result.page) {
                    if (!carriesContext(call) || (await verified())) {
                        found.push(call);
                    }
                }

                if (result.isDone) {
                    break;
                }

                cursor = result.continueCursor ?? undefined;
            }

            return found;
        };
        const queues = await Promise.all(deviceIds.map(async (deviceId) => await pendingOf(deviceId)));
        const listed = queues
            .flat()
            .toSorted((a, b) => a.createdAt - b.createdAt)
            .slice(0, PENDING_PER_LIST);
        const devicesById = new Map([primary, ...hosts].map((device) => [device._id as string, device]));
        const calls: { callId: string; deviceId: string; envelope: string; signature: string }[] = [];

        for (const call of listed) {
            const entry = { callId: call._id as string, deviceId: call.deviceId as string };

            if (!carriesContext(call)) {
                calls.push({ ...entry, envelope: call.envelope, signature: call.signature });
                continue;
            }

            const device = devicesById.get(call.deviceId as string);
            const refusal = device ? await guidanceRefusal(ctx, call, device) : CONTEXT_SCOPE_NOTICE;

            // A call the claim will refuse is listed without its envelope, so the text never leaves; the relay still claims it, the claim fails it and
            // the turn ends with the notice.
            calls.push({ ...entry, envelope: refusal === undefined ? call.envelope : "", signature: refusal === undefined ? call.signature : "" });
        }

        return calls;
    });

/** A queued commit's input. One that cannot be read is judged as naming a worktree: the stricter gate. */
const commitInputOf = (input: string): Record<string, unknown> => {
    try {
        return JSON.parse(input) as Record<string, unknown>;
    } catch {
        return { worktreeId: null };
    }
};

/**
 * Whether a commit that was handed out before is not handed out again: the computer's app now lacks a key the call names, and would drop it and
 * commit without what it asks for (the check of a plan, or the worktree). The call is not ended for it: the app that had it may still be
 * running the commit, and its result is taken until the deadline.
 */
const isHeldFromApp = (call: Doc<"deviceCalls">, device: Doc<"devices">): boolean =>
    call.toolName === "acp_commit" && call.claimedAt !== undefined && !canTakeCommit(device, commitInputOf(call.input));

/**
 * Why a queued commit is not handed out as it stands now, or `undefined`: the computer fell below the commit protocol after it was queued,
 * or the chat was locked or removed since. The commit writes to the person's repository and pushes, so it is judged again at the claim.
 */
const commitRefusalNow = async (ctx: MutationCtx, call: Doc<"deviceCalls">, device: Doc<"devices">): Promise<string | undefined> => {
    if (call.toolName !== "acp_commit") {
        return undefined;
    }

    if (!canTakeCommit(device, commitInputOf(call.input))) {
        return COMMIT_OUTDATED_REASON;
    }

    const thread = call.threadId === undefined ? null : await ctx.db.threads.findFirst({ where: { _id: call.threadId, userId: call.userId } });

    return !thread || thread.deleted === true || thread.deletingAt !== undefined || isThreadLocked(thread) ? COMMIT_LOCKED_REASON : undefined;
};

/**
 * Why a queued restore is not handed out as it stands now, or `undefined`: the computer reports a protocol that no longer answers it (an older build
 * never signs a result for it), the chat was locked or removed since, a turn started on it (a prompt typed on the computer is not held by the send guard),
 * or a commit began. A restore writes the person's files, so it is judged again at its first hand-out; one whose lease lapsed while it ran is claimed
 * again and not judged, since it may be half done and its result is wanted.
 */
const restoreRefusalNow = async (ctx: MutationCtx, call: Doc<"deviceCalls">, device: Doc<"devices">): Promise<string | undefined> => {
    if (call.toolName !== "acp_restore" || call.threadId === undefined) {
        return undefined;
    }

    if (!isCheckpointCapable(device)) {
        return OUTDATED_NOTICE;
    }

    const thread = await ctx.db.threads.findFirst({ where: { _id: call.threadId, userId: call.userId } });

    if (!thread || thread.deleted === true || thread.deletingAt !== undefined || isThreadLocked(thread)) {
        return RESTORE_LOCKED_REASON;
    }

    return (await liveHostStream(ctx, call.threadId)) || (await hasOpenCommit(ctx, call.deviceId, call.threadId, ctx.now)) ? RESTORE_BUSY_REASON : undefined;
};

/**
 * Why a block undo is not handed out, or `undefined`. Unlike the rest of a restore's checks this is asked at every hand-out, a reclaim of a
 * lapsed lease included: a computer that cannot compare the file for itself never gets the call.
 */
const blockRefusalNow = (call: Doc<"deviceCalls">, device: Doc<"devices">): string | undefined =>
    call.toolName === "acp_restore" && namesBlock(call.input) && !isBlockUndoCapable(device) ? OUTDATED_NOTICE : undefined;

/** The mode a move's or a handoff's signed input asks for. */
const modeOfCarry = (input: string): unknown => {
    try {
        return (JSON.parse(input) as { mode?: unknown }).mode;
    } catch {
        return undefined;
    }
};

/**
 * Why a queued move is not handed out as it stands now, or `undefined`: the computer reports a protocol that no longer answers it, the chat was locked or
 * removed since, a turn started on it (a prompt typed on the computer is not held by the send guard, but a turn does hold off a plan or an apply), or an apply
 * whose marker is no longer the chat's (the chat's session ended, or a newer move took the row). A move writes the person's folder's neighbour, so it is judged
 * again at its first hand-out; one whose lease lapsed while it ran is claimed again and not judged, since it may be half done and its result is wanted.
 */
const moveRefusalNow = async (ctx: MutationCtx, call: Doc<"deviceCalls">, device: Doc<"devices">): Promise<string | undefined> => {
    if ((call.toolName !== "acp_move" && call.toolName !== "acp_handoff") || call.threadId === undefined) {
        return undefined;
    }

    if (!(call.toolName === "acp_move" ? isMoveCapable(device) : isHandoffCapable(device))) {
        return MOVE_OUTDATED_WORD;
    }

    const thread = await ctx.db.threads.findFirst({ where: { _id: call.threadId, userId: call.userId } });

    if (!thread || thread.deleted === true || thread.deletingAt !== undefined || isThreadLocked(thread)) {
        return MOVE_GONE_WORD;
    }

    // A delete reads and writes no file of the chat's folder, so it waits for no turn.
    const mode = modeOfCarry(call.input);

    if (mode !== "delete" && (await liveHostStream(ctx, call.threadId))) {
        return MOVE_BUSY_WORD;
    }

    // An apply (a handoff's capture) is the marker's own: without it (the session ended, or the marker was settled or replaced) nothing may make a worktree or push.
    if (mode === "apply" || mode === "capture") {
        const session = await sessionOfThread(ctx, call.threadId);

        if (activeMove(session, ctx.now)?.callId !== (call._id as string)) {
            return MOVE_GONE_WORD;
        }
    }

    return undefined;
};

/** Why a queued retire is not handed out as it stands now, or `undefined`: the computer went back to an app that does not know it, or the chat is not on its way out by this call any more. */
const retireRefusalNow = async (ctx: MutationCtx, call: Doc<"deviceCalls">, device: Doc<"devices">): Promise<string | undefined> => {
    if (call.toolName !== "acp_retire" || call.threadId === undefined) {
        return undefined;
    }

    if (!isRetireCapable(device)) {
        return "outdated";
    }

    const session = await sessionOfThread(ctx, call.threadId);

    return session?.retire?.callId === (call._id as string) && session.retire.state === "running" ? undefined : "failed";
};

/** Why a call that somebody else than the person made is not handed out now: what is behind it may not do it any more, or its switch is off since. */
const originRefusalNow = async (ctx: Pick<QueryCtx, "db" | "now">, call: Doc<"deviceCalls">, device: Doc<"devices">): Promise<OriginRefusal | undefined> =>
    call.origin && (await ORIGINS[call.origin.kind].refusalNow(ctx, { device, origin: call.origin, userId: call.userId }));

/**
 * Why a message that goes on with work nobody typed (`holdToAsking`) is not handed out now: it is Codex's, and the app no longer says it starts Codex with web
 * search off. A call with an origin of its own is judged by that ({@link originRefusalNow}).
 */
const continuedRefusalNow = async (ctx: Pick<QueryCtx, "db">, call: Doc<"deviceCalls">, device: Doc<"devices">): Promise<string | undefined> => {
    if (call.toolName !== "acp_send" || call.origin !== undefined || call.input === undefined) {
        return undefined;
    }

    const { holdToAsking, sessionId } = JSON.parse(call.input) as { holdToAsking?: unknown; sessionId?: unknown };

    if (holdToAsking !== true || typeof sessionId !== "string") {
        return undefined;
    }

    const session = await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId: sessionId } });

    return session && lacksSearchOff(device, session.agentKey, session.agentLabel) ? OUTDATED_NOTICE : undefined;
};

/**
 * Why a call is not handed to `device` now, in the order the rules apply: the account's guidance, the origin behind the call, work nobody typed that
 * is Codex's, and a blocked kind. One chain for a first hand-out and for a retry, so a new rule cannot reach only one of them.
 */
const handOutRefusal = async (ctx: Pick<QueryCtx, "db" | "now">, call: Doc<"deviceCalls">, device: Doc<"devices">): Promise<string | undefined> =>
    (await guidanceRefusal(ctx, call, device)) ??
    (await originRefusalNow(ctx, call, device)) ??
    (await continuedRefusalNow(ctx, call, device)) ??
    blockRefusalNow(call, device);

/** Ends a call the computer is not given: failed with `notice`, its payload cleared, its turn told (`onAcpCallEnded`). */
const refuseClaim = async (ctx: MutationCtx, call: Doc<"deviceCalls">, notice: string, now: number): Promise<void> => {
    // A move's reason is kept as a closed code, however the backend worded it.
    const error = carryCallOf(call.toolName)?.reasonOf(notice) ?? notice;

    await ctx.db.patch("deviceCalls", call._id, {
        completedAt: now,
        error,
        status: "failed",
        ...(isAcpTool(call.toolName) && ACP_CLEARED),
    });
    await onAcpCallEnded(ctx, call, { error, status: "failed" }, now);
};

/**
 * Claim-once: the first relay to claim a call runs it; a second window, a
 * stale page or a late claim past the claim window gets `claimed: false`.
 *
 * A coding-agent command is claimed on a lease (acp-agent-host.md §4.1): one that is not completed in time
 * goes back to `pending` (`acp/calls.ts`) and is claimed again, until its deadline, however long ago it was first
 * taken. The claim window only decides whether it is ever taken.
 */
export const claimDeviceCall = authMutation
    .use(rateLimit("devices/relay"))
    .input({ callId: v.id("deviceCalls"), claimId: v.optional(v.string().max(MAX_LENGTH.id)), deviceId: v.id("devices"), viaDeviceId: vViaDeviceId })
    // Never the call's text: the runtime keeps a mutation's result for a day (`IDEMPOTENCY_TABLE`, past the call's own cleanup), so a call whose
    // listed entry was blank is read by the relay it was claimed for through `getClaimedDeviceCall`, a query.
    .output(v.object({ claimed: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const call = await ctx.db.deviceCalls.findFirst({ consistency: "primary", where: { _id: args.callId, deviceId: args.deviceId, userId } });
        const { now } = ctx;

        // A call that carries the account's guidance is acted on, whether taken or failed, only by the owner's own verified sign-in (as the list):
        // any other, an admin acting as the person included, is told it is not claimed before anything else is decided, and the call stays as it
        // was for the relay that may take it, its turn untouched.
        if (call !== null && carriesContext(call) && (await callerSignInStanding(ctx)) !== "own") {
            return { claimed: false };
        }

        // The same window asking again: its claim was saved and the answer was lost, so it is told so. No other
        // window, and no claim without an id, is ever handed a call that is already taken.
        if (call?.status === "claimed" && args.claimId !== undefined && call.claimId === args.claimId) {
            const holder = await requireOwnDevice(ctx, args.deviceId, userId, args.viaDeviceId, { primary: true });

            if (isHeldFromApp(call, holder)) {
                return { claimed: false };
            }

            // It fell below the minimum protocol since the first claim: the retry must not run it. A stop is always let through.
            if (call.toolName !== "acp_cancel" && isDeviceOutdated(holder)) {
                await refuseClaim(ctx, call, OUTDATED_NOTICE, now);

                return { claimed: false };
            }

            // The computer reported its switch off (or an app that cannot take guidance), or was narrowed away from the thread's project,
            // after the first claim: the retry must not run it.
            const retryRefusal = await handOutRefusal(ctx, call, holder);

            if (retryRefusal !== undefined) {
                await refuseClaim(ctx, call, retryRefusal, now);

                return { claimed: false };
            }

            // A commit's chat is judged at its first hand-out only: this window may already be running it, and its result is still wanted.
            return { claimed: true };
        }

        if (call?.status !== "pending" || now >= call.deadline) {
            return { claimed: false };
        }

        // `claimedAt` on a pending call means it was claimed before and its lease lapsed.
        const withinWindow = call.claimedAt === undefined ? now - call.createdAt <= claimWindowMs(call.toolName) : isAcpTool(call.toolName);

        if (!withinWindow) {
            return { claimed: false };
        }

        const device = await requireOwnDevice(ctx, args.deviceId, userId, args.viaDeviceId, { primary: true });

        if (isHeldFromApp(call, device)) {
            return { claimed: false };
        }

        // The computer was marked outdated after this call was queued: it would fail the call, so say why instead. A stop is always let through.
        if (call.toolName !== "acp_cancel" && isDeviceOutdated(device)) {
            await refuseClaim(ctx, call, OUTDATED_NOTICE, now);

            return { claimed: false };
        }

        // A guidance-bearing send is never handed out once the computer reported its switch off or was narrowed away from the
        // thread's project. An ordinary send is unaffected.
        const refusal = await handOutRefusal(ctx, call, device);

        if (refusal !== undefined) {
            await refuseClaim(ctx, call, refusal, now);

            return { claimed: false };
        }

        // A commit's chat is judged at its first hand-out only: one whose lease lapsed while git ran is claimed again and its result is still wanted.
        const commitRefusal = call.claimedAt === undefined ? await commitRefusalNow(ctx, call, device) : undefined;

        if (commitRefusal !== undefined) {
            await refuseClaim(ctx, call, commitRefusal, now);

            return { claimed: false };
        }

        // Only a first hand-out is judged again, as a commit's: a restore whose lease lapsed while it ran is claimed again and its result is wanted.
        const restoreRefusal = call.claimedAt === undefined ? await restoreRefusalNow(ctx, call, device) : undefined;

        if (restoreRefusal !== undefined) {
            await refuseClaim(ctx, call, restoreRefusal, now);

            return { claimed: false };
        }

        // Only a first hand-out is judged again, as a restore's.
        const moveRefusal = call.claimedAt === undefined ? await moveRefusalNow(ctx, call, device) : undefined;

        if (moveRefusal !== undefined) {
            await refuseClaim(ctx, call, moveRefusal, now);

            return { claimed: false };
        }

        const retireRefusal = call.claimedAt === undefined ? await retireRefusalNow(ctx, call, device) : undefined;

        if (retireRefusal !== undefined) {
            await refuseClaim(ctx, call, retireRefusal, now);

            return { claimed: false };
        }

        await ctx.db.patch("deviceCalls", call._id, { claimedAt: now, status: "claimed", ...(args.claimId !== undefined && { claimId: args.claimId }) });

        if (isAcpTool(call.toolName)) {
            await ctx.scheduler.runAfter(ACP_CLAIM_LEASE_MS + 1000, internal.acp.calls.checkAcpCall, { callId: call._id });
        }

        ctx.log.event("devices.claim_device_call", { claimed: true });

        return { claimed: true };
    });

/**
 * What the relay that claimed a guidance-bearing call runs, when the entry it was listed with was blank (the computer was refused the
 * guidance at that moment and the claim approved it since). A query, because a claim's result is kept by the runtime beyond the call's own
 * cleanup and must not carry the text. The same checks as the list: the owner's own verified sign-in, the call this window's own claim
 * (`claimId`), and the computer still allowed it. `null` otherwise, which the relay treats as not runnable now.
 */
export const getClaimedDeviceCall = authQuery
    .input({ callId: v.id("deviceCalls"), claimId: v.string().max(MAX_LENGTH.id), deviceId: v.id("devices"), viaDeviceId: vViaDeviceId })
    .output(v.union(v.null(), v.object({ envelope: v.string(), signature: v.string() })))
    .query(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const device = await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: args.deviceId, userId } });
        // From the primary: the claim that made it this window's has just committed.
        const call = await ctx.db.deviceCalls.findFirst({ consistency: "primary", where: { _id: args.callId, deviceId: args.deviceId, userId } });

        if (!device || device.viaDeviceId !== args.viaDeviceId || call?.status !== "claimed" || call.claimId !== args.claimId || !carriesContext(call)) {
            return null;
        }

        if ((await callerSignInStanding(ctx)) !== "own" || (await guidanceRefusal(ctx, call, device)) !== undefined) {
            return null;
        }

        return { envelope: call.envelope, signature: call.signature };
    });

/**
 * Checks and records a result `device` signed for one of its calls, whoever relayed it (as for {@link storeSignedManifest}): see
 * {@link completeDeviceCall} for the rules.
 */
export const recordSignedResult = async (
    ctx: MutationCtx,
    device: Doc<"devices">,
    args: SignedDocument & { callId: Id<"deviceCalls">; claimId?: string },
): Promise<{ accepted: boolean }> => {
    const { userId } = device;
    const secret = await deviceSecret(device);

    if (!(await verifyDevicePayload(secret, "result", args.payload, args.signature))) {
        throw new LunoraError("FORBIDDEN", "Result signature is invalid");
    }

    const result = parseSignedPayload(args.payload, "result", device._id as string);

    if (result?.callId !== args.callId || typeof result.status !== "string" || !RESULT_STATUSES.has(result.status)) {
        throw new LunoraError("BAD_REQUEST", "Result is malformed");
    }

    const call = await ctx.db.deviceCalls.findFirst({ where: { _id: args.callId, deviceId: device._id, userId } });

    // A clone, a commit and a restore answer when their work ends, long after the 30 s lease: the window that claimed it may still give its result while the call
    // waits in the queue, until another window claims it (which names a new `claimId`).
    const lapsedLongCall =
        call !== null && isLongRunningAcpCall(call.toolName) && call.status === "pending" && call.claimedAt !== undefined && ctx.now < call.deadline;

    if (!call || (call.status !== "claimed" && !lapsedLongCall) || (call.claimId !== undefined && args.claimId !== call.claimId)) {
        return { accepted: false };
    }

    const { now } = ctx;
    const output = typeof result.output === "string" ? capUtf8(result.output, MAX_DEVICE_OUTPUT_BYTES) : undefined;
    const signedError = typeof result.error === "string" ? result.error.slice(0, 1000) : undefined;
    const decision = typeof result.decision === "string" && DECISIONS.has(result.decision) ? result.decision : undefined;
    const exitCode = typeof result.exitCode === "number" && Number.isSafeInteger(result.exitCode) ? result.exitCode : undefined;

    let status = result.status as "completed" | "denied" | "failed";
    const isRestore = call.toolName === "acp_restore";
    // A move or a handoff: a plan's answer lists the person's paths.
    const carry = carryCallOf(call.toolName);
    // A sign-in call's answer may hold the link a person opens, and a Diagnostics page's what runs on the computer: either is handed to `onAcpCallEnded`
    // once and never kept as the call's output.
    const isPassedOn = isAcpAuthTool(call.toolName) || isAcpUsageTool(call.toolName);
    // A restore's reason is kept as one of the fixed phrases, never as the computer worded it: the call is listed and exported, and free text there could
    // name a path. The audit list and the export show it as it is stored.
    // A move's reason is kept as a closed code too (the audit list and the export show it as stored): the computer's word, mapped to the reason list.
    const refusalReason = signedError === undefined ? undefined : signedError.replace(REFUSAL_PREFIX, "");
    let error = isRestore && refusalReason !== undefined ? phraseOfRefusal(refusalReason) : signedError;

    if (carry && refusalReason !== undefined) {
        error = carry.reasonOf(refusalReason);
    }

    // A restore's answer is never kept as the computer sent it: only its closed document stays (a dry run's list until it is acknowledged or ten minutes
    // pass, an apply's phrase and counts), and none for a thread deleted since the call was claimed (`acp/lib/restore-end.ts`).
    const restoreThread = isRestore && call.threadId !== undefined ? await ctx.db.threads.findFirst({ where: { _id: call.threadId, userId } }) : null;
    const carryThread = carry && call.threadId !== undefined ? await ctx.db.threads.findFirst({ where: { _id: call.threadId, userId } }) : null;
    const carryLive = carryThread !== null && carryThread.deleted !== true && carryThread.deletingAt === undefined;
    const keptCarryOutput = carry?.outputToKeep(call.input, status, output?.text, carryLive);

    // A completed move or handoff whose answer is not the closed shape for what it asked is no answer: told as the reason it is (a redelivered plan signs a bare
    // `accepted`, "ask again"), and the call ends failed, so nothing reads it as a move that happened.
    if (status === "completed" && carryLive && keptCarryOutput === "") {
        status = "failed";
        error = output?.text.trim() === "accepted" ? "interrupted" : "failed";
    }

    const keptRestoreOutput = isRestore
        ? restoreOutputToKeep(
              call.input,
              status,
              output?.text,
              restoreThread !== null && restoreThread.deleted !== true && restoreThread.deletingAt === undefined,
          )
        : undefined;

    await ctx.db.patch("deviceCalls", call._id, {
        completedAt: now,
        status,
        ...(!isRestore && !carry && !isPassedOn && output && { output: output.text, truncated: output.truncated || result.truncated === true }),
        ...(keptRestoreOutput !== undefined && { output: keptRestoreOutput }),
        ...(keptCarryOutput !== undefined && { output: keptCarryOutput }),
        ...(error !== undefined && { error }),
        ...(decision !== undefined && { decision }),
        ...(exitCode !== undefined && { exitCode }),
        ...(isAcpTool(call.toolName) && ACP_CLEARED),
    });
    await recordJobResult(ctx, call, { job: result.job, status, ...(signedError !== undefined && { error: signedError }) }, now);
    await onAcpCallEnded(
        ctx,
        call,
        {
            signed: true,
            status,
            ...(error !== undefined && { error }),
            ...((isRestore || carry !== undefined || isPassedOn) && output && { output: output.text }),
        },
        now,
    );

    if (output !== undefined && isSimulatorTool(call.toolName)) {
        await ctx.scheduler.runAfter(DEVICE_PICTURE_KEPT_MS, internal.devices.internal.dropDeviceCallPicture, { callId: call._id });
    }

    ctx.log.event("devices.complete_device_call", { accepted: true, status: result.status });

    return { accepted: true };
};

/**
 * Records a device's SIGNED result. A terminal call is never rewritten, so a
 * replayed result for a finished call is ignored (`accepted: false`).
 *
 * A call claimed under a `claimId` takes its result only from that window: a coding-agent command whose lease
 * lapsed is claimed again, and the first window's late result must not finish it under the second.
 */
export const completeDeviceCall = authMutation
    .use(rateLimit("devices/relay"))
    .input({
        callId: v.id("deviceCalls"),
        claimId: v.optional(v.string().max(MAX_LENGTH.id)),
        deviceId: v.id("devices"),
        // A restore's dry run answers with the person's relative paths: the payload stays out of request logs, as a commit's paths do.
        payload: v.sensitive(vResultPayload),
        signature: vSignature,
        viaDeviceId: vViaDeviceId,
    })
    .output(v.object({ accepted: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const device = await requireOwnDevice(ctx, args.deviceId, ctx.user.userId, args.viaDeviceId);

        return await recordSignedResult(ctx, device, args);
    });

/** Checks and records a progress report `device` signed, whoever relayed it: see {@link reportDeviceCallProgress} for the rules. */
export const recordSignedProgress = async (
    ctx: MutationCtx,
    device: Doc<"devices">,
    args: SignedDocument & { callId: Id<"deviceCalls"> },
): Promise<{ accepted: boolean }> => {
    const { userId } = device;
    const secret = await deviceSecret(device);

    if (!(await verifyDevicePayload(secret, "progress", args.payload, args.signature))) {
        throw new LunoraError("FORBIDDEN", "Progress signature is invalid");
    }

    const { now } = ctx;
    const report = parseSignedPayload(args.payload, "progress", device._id as string);
    const phase = report?.phase;

    const wellFormed = report?.callId === args.callId && typeof phase === "string" && PHASES.has(phase);
    const call = await ctx.db.deviceCalls.findFirst({ where: { _id: args.callId, deviceId: device._id, userId } });
    const next = phase as "prompting" | "running";
    const current = wellFormed && call?.status === "claimed" && isForwardPhase(call.phase, next);
    const issuedAt = report?.issuedAt;

    // A stamp outside the window is the clock only when it is ahead, or when this report is about a call that is current:
    // a late but correctly stamped report for a finished call is just old.
    if (
        wellFormed &&
        typeof issuedAt === "number" &&
        Number.isFinite(issuedAt) &&
        !isFreshTimestamp(issuedAt, now, DEVICE_SIGNATURE_WINDOW_MS) &&
        (issuedAt > now || current)
    ) {
        throw new LunoraError("BAD_REQUEST", clockSkewMessage(issuedAt, now), { data: clockSkewData(issuedAt, now) });
    }

    if (!wellFormed || !isFreshTimestamp(issuedAt, now, DEVICE_SIGNATURE_WINDOW_MS)) {
        throw new LunoraError("BAD_REQUEST", "Progress report is malformed");
    }

    if (!current) {
        return { accepted: false };
    }

    await ctx.db.patch("deviceCalls", call._id, { phase: next, phaseAt: now });

    ctx.log.event("devices.report_device_call_progress", { phase: next });

    return { accepted: true };
};

/**
 * Records where a claimed call is on the device — the approval window is
 * showing it (`prompting`), or it is running — so the chat can say so. SIGNED
 * by the device like a result (domain `progress`), fresh, for this call, and
 * forward-only: a replayed or reordered report can never move a call back, and
 * no report can finish one. Display only — nothing reads `phase` to decide.
 */
export const reportDeviceCallProgress = authMutation
    .use(rateLimit("devices/relay"))
    .input({ callId: v.id("deviceCalls"), deviceId: v.id("devices"), payload: vProgressPayload, signature: vSignature, viaDeviceId: vViaDeviceId })
    .output(v.object({ accepted: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const device = await requireOwnDevice(ctx, args.deviceId, ctx.user.userId, args.viaDeviceId);

        return await recordSignedProgress(ctx, device, args);
    });

/** Fails a call its device was handed and will not run: `reason` is the device's own word, so it is said to be. */
export const failRefusedCall = async (ctx: MutationCtx, call: Doc<"deviceCalls">, reason: string): Promise<void> => {
    // A move's reason is kept as a closed code (the audit list and the export show it as stored), never as the relay worded it.
    const error = carryCallOf(call.toolName)?.reasonOf(reason) ?? `The device refused the request: ${reason}`;

    await ctx.db.patch("deviceCalls", call._id, { completedAt: ctx.now, error, status: "failed", ...(isAcpTool(call.toolName) && ACP_CLEARED) });
    await onAcpCallEnded(ctx, call, { error, status: "failed" }, ctx.now);
};

/**
 * The shell refused a claimed call's envelope before running anything (not
 * paired any more, expired, not signed for it) and so has no signed result to
 * send. Fails the call at once instead of leaving the agent waiting for the
 * deadline. Unsigned on purpose: all it can do is stop the caller's OWN call.
 */
export const releaseDeviceCall = authMutation
    .use(rateLimit("devices/relay"))
    .input({
        callId: v.id("deviceCalls"),
        deviceId: v.id("devices"),
        reason: v.string().check((value) => value.length <= 500, { message: "Reason too long" }),
        viaDeviceId: vViaDeviceId,
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const device = await ctx.db.devices.findFirst({ where: { _id: args.deviceId, userId } });
        const call = await ctx.db.deviceCalls.findFirst({ where: { _id: args.callId, deviceId: args.deviceId, userId } });

        const released = call?.status === "claimed" && device !== null && device.viaDeviceId === args.viaDeviceId;

        if (released) {
            await failRefusedCall(ctx, call, args.reason);
        }

        ctx.log.event("devices.release_device_call", { released });

        return null;
    });

/**
 * The audit list: the caller's recent device calls, newest first, optionally for one device. An impersonating admin
 * sees no output of a call that read the person's local instruction files (`global-instructions.ts`).
 */
export const listDeviceCalls = authQuery
    .input({
        deviceId: v.optional(v.id("devices")),
        limit: v.optional(v.number().check((value) => Number.isSafeInteger(value) && value >= 1 && value <= 100, { message: "limit must be 1-100" })),
    })
    .output(v.array(vDeviceCallView))
    .query(async ({ args, ctx }) => {
        const { page } = await ctx.db.deviceCalls.findMany({
            limit: args.limit ?? 50,
            orderBy: [{ createdAt: "desc" }],
            where: { userId: ctx.user.userId, ...(args.deviceId !== undefined && { deviceId: args.deviceId }) },
        });

        const { impersonatedBy } = ctx.user;

        return page.map((call) => {
            // A restore's output is a list of the person's relative paths until it is acknowledged: no audit list previews it, whoever asks.
            const output =
                (impersonatedBy && isSettingsTool(call.toolName)) || call.toolName === "acp_restore" || carryCallOf(call.toolName) !== undefined
                    ? undefined
                    : call.output;

            return {
                _id: call._id as string,
                createdAt: call.createdAt,
                deviceId: call.deviceId as string,
                deviceName: call.deviceName,
                // A send's guidance is the person's own text and is never previewed, to an admin acting as them or to anyone else.
                input: cutText(inputWithoutContext(call) ?? "", OUTPUT_PREVIEW_CHARS),
                status: call.status,
                taintedBy: call.taintedBy,
                toolName: call.toolName,
                ...(call.threadId !== undefined && { threadId: call.threadId as string }),
                ...(call.claimedAt !== undefined && { claimedAt: call.claimedAt }),
                ...(call.completedAt !== undefined && { completedAt: call.completedAt }),
                ...(call.decision !== undefined && { decision: call.decision }),
                ...(call.error !== undefined && { error: call.error }),
                ...(call.exitCode !== undefined && { exitCode: call.exitCode }),
                ...(output !== undefined && { output: cutText(output, OUTPUT_PREVIEW_CHARS) }),
                ...(call.truncated !== undefined && { truncated: call.truncated }),
            };
        });
    });

/**
 * Where one device call is, by the AI SDK tool call it answers — what the
 * chat's device row shows ("waiting for approval on …"). The chat mounts it
 * only while that call is still running, never on first paint. `null` until
 * the tool created its row, and for anyone but the caller who owns it.
 */
export const getDeviceCallByToolCall = authQuery
    .input({ toolCallId: v.string().max(MAX_LENGTH.short) })
    .output(v.union(v.null(), vDeviceCallStatusView))
    .query(async ({ args, ctx }) => {
        const call = await ctx.db.deviceCalls.findFirst({ where: { toolCallId: args.toolCallId, userId: ctx.user.userId } });

        if (!call) {
            return null;
        }

        return {
            _id: call._id as string,
            deviceName: call.deviceName,
            status: call.status,
            toolName: call.toolName,
            // An ended command stays shown only while a reply about it is still owed.
            ...(call.jobExpiresAt !== undefined &&
                call.jobExpiresAt > 0 &&
                (call.jobEndedAt === undefined || call.jobWake === true) && { jobExpiresAt: call.jobExpiresAt }),
            ...(call.jobWake === true && (call.jobExpiresAt ?? 0) > 0 && { jobWakes: true }),
            ...(call.jobEndedAt !== undefined && call.jobWake === true && { jobEnded: true }),
            ...(call.phase !== undefined && { phase: call.phase }),
        };
    });

/**
 * The computer's SIGNED report that a command which wakes its chat has ended (`lib/wake.ts`). `settled: false` asks for it again with the next beat. Only the
 * desktop app itself runs background commands, so no server or `viaDeviceId` reports one.
 */
export const reportDeviceJobEnd = authMutation
    .use(rateLimit("devices/relay"))
    // The payload holds what the command printed: it stays out of request logs.
    .input({ deviceId: v.id("devices"), payload: v.sensitive(vResultPayload), signature: vSignature })
    .output(v.object({ settled: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const device = await requireOwnDevice(ctx, args.deviceId, ctx.user.userId, undefined, { primary: true });

        if (!(await verifyDevicePayload(await deviceSecret(device), "job_end", args.payload, args.signature))) {
            throw new LunoraError("FORBIDDEN", "Report signature is invalid");
        }

        const report = parseSignedPayload(args.payload, "job_end", device._id as string);
        const ended = report === null ? null : readCommandEnd(report);

        if (report === null || ended === null) {
            throw new LunoraError("BAD_REQUEST", "Report is malformed");
        }

        const { now } = ctx;
        const { issuedAt } = report;

        if (typeof issuedAt !== "number" || !isFreshTimestamp(issuedAt, now, DEVICE_SIGNATURE_WINDOW_MS)) {
            throw new LunoraError("BAD_REQUEST", clockSkewMessage(Number(issuedAt), now), { data: clockSkewData(Number(issuedAt), now) });
        }

        const settled = await takeCommandEnd(ctx, device, ended);

        ctx.log.event("devices.report_device_job_end", { settled });

        return { settled };
    });

/** Which of the servers this computer runs in the background may go on between answers (`serversToKeep`). Asked with a beat while it runs any. */
export const checkDeviceServers = authMutation
    .use(rateLimit("devices/relay"))
    .input({
        deviceId: v.id("devices"),
        servers: v
            .array(v.object({ id: v.string().max(64), threadId: v.id("threads") }))
            .check((servers) => servers.length <= MAX_DEVICE_SERVERS, { message: "Too many servers" }),
    })
    .output(v.object({ kept: v.array(v.string()) }))
    .mutation(async ({ args, ctx }) => {
        const device = await ctx.db.devices.findFirst({ where: { _id: args.deviceId, userId: ctx.user.userId } });
        const kept = device ? await serversToKeep(ctx, device, args.servers, ctx.now) : [];

        ctx.log.event("devices.check_device_servers", { asked: args.servers.length, kept: kept.length });

        return { kept };
    });

/** The person's stop of a background command, from the chat row of the call that left it running. */
export const stopDeviceJob = authMutation
    .use(rateLimit("devices/manage"))
    .input({ toolCallId: v.string().max(MAX_LENGTH.short) })
    // `noted`: the computer cannot be told now, and the command ends soon after it is back.
    .output(v.object({ noted: v.optional(v.boolean()), requested: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const call = await ctx.db.deviceCalls.findFirst({ where: { toolCallId: args.toolCallId, userId: ctx.user.userId } });
        const device = call ? await ctx.db.devices.findFirst({ where: { _id: call.deviceId, userId: ctx.user.userId } }) : null;

        if (!call || !device) {
            return { requested: false };
        }

        const outcome = await stopJobOfCall(ctx, call, ctx.now, isDeviceOnline(device, ctx.now));

        ctx.log.event("devices.stop_device_job", { requested: outcome === "asked" });

        return { requested: outcome === "asked", ...(outcome === "noted" && { noted: true }) };
    });
