/**
 * The rules of a shared port preview (`acpSessions.preview`): a dev server on the owner's computer, shown to the owner on another device through the
 * relay (`services/preview-relay`) for an hour at most. The computer starts every share, after its owner confirmed it there; the backend only says
 * yes, names it, and hands out the tickets the relay checks. What passes never reaches the backend.
 *
 * Off unless the deploy has a preview domain: `previewConfig` is undefined then, and every way in answers as if the feature did not exist.
 */
import { SHARE_MS } from "@neore/preview-wire/limits";

import type { Doc } from "../../_generated/dataModel";
import { internal } from "../../_generated/internal";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { isDeviceInScope, resolveThreadProject } from "../../devices/lib/scope";
import { isAccountDeletionUnderway } from "../../gdpr/deletion-guard";
import { hmacSha256Hex, sha256Hex } from "../../lib/crypto";
import { enqueueJob } from "../../lib/job-queue";
import { logger } from "../../lib/logger";
import { patchById } from "../../lib/patch";
import { isServiceBound, SERVICE_ORIGIN, serviceFetch, type ServicesContext } from "../../lib/services";
import { isThreadLocked } from "../../lib/thread-lock";
import { isHostRunThread } from "./host-thread";

const previewLogger = logger.scope("acp-preview");

type Session = Doc<"acpSessions">;

/** How long a share lasts at most, from the moment it is allowed. */
export const PREVIEW_SHARE_MS = SHARE_MS;

/** Shares one person may have at once. */
export const MAX_PREVIEW_SHARES = 2;

/** The computer says every 15 seconds that it still serves; it is written down once a minute, because each write re-runs what the owner has open. */
export const PREVIEW_BEAT_WRITE_MS = 60_000;

/** A computer not heard of for this long is shown as not connected. */
export const PREVIEW_SILENT_MS = 150_000;

/** The relay answers at once or not at all; the person waits for it with the switch in their hand. */
const RELAY_DEADLINE_MS = 10_000;

const MIN_KEY_CHARS = 32;

export interface PreviewConfig {
    domain: string;
    ticketKey: string;
}

/** The domain and the key of the tickets, both or nothing. */
export const previewConfig = (): PreviewConfig | undefined => {
    const domain = process.env["PREVIEW_DOMAIN"]?.trim().toLowerCase() ?? "";
    const ticketKey = process.env["PREVIEW_TICKET_KEY"]?.trim() ?? "";

    // A key too short to sign with is no key: a share would begin and fail half-way.
    return domain === "" || ticketKey.length < MIN_KEY_CHARS ? undefined : { domain, ticketKey };
};

/** What the relay knows the owner by. Keyed, so the relay's side of it names nobody. */
export const previewOwner = async (config: PreviewConfig, userId: string): Promise<string> => await sha256Hex(`${config.ticketKey}\nowner\n${userId}`);

/**
 * The key two computers of the owner prove to each other with when they connect directly for a share: 32 bytes, the same for whoever asks, and never stored.
 * Only the computer that shares and the owner's signed-in app are given it.
 */
export const directKey = async (config: PreviewConfig, share: string): Promise<string> =>
    await hmacSha256Hex(config.ticketKey, `neore-preview-direct\n${share}`);

export interface PreviewPlace {
    address: string;
    port: number;
}

/** More than a computer has. */
const MAX_PLACES = 8;
const IPV4 = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/u;
/** Unique local addresses (RFC 4193): the IPv6 counterpart of a private network's. */
const PRIVATE_IPV6 = /^f[cd][\da-f]{2}(?::[\da-f]{0,4}){2,7}$/u;

/** An address of a private network, the ones of Tailscale and NetBird included. The owner's app is never sent to one on the internet. */
const isPrivateAddress = (address: string): boolean => {
    if (!IPV4.test(address)) {
        return PRIVATE_IPV6.test(address);
    }

    const [a = 0, b = 0, c = 0, d = 0] = address.split(".").map(Number);

    if (Math.max(a, b, c, d) > 255) {
        return false;
    }

    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
};

/** The places a computer says it listens on, or undefined for anything that is not that. */
export const readPlaces = (value: unknown): PreviewPlace[] | undefined => {
    if (!Array.isArray(value) || value.length > MAX_PLACES) {
        return undefined;
    }

    const places: PreviewPlace[] = [];

    for (const entry of value as unknown[]) {
        const { address, port } = (typeof entry === "object" && entry !== null ? entry : {}) as { address?: unknown; port?: unknown };

        if (
            typeof address !== "string" ||
            !isPrivateAddress(address) ||
            typeof port !== "number" ||
            !Number.isSafeInteger(port) ||
            port < 1024 ||
            port > 65_535
        ) {
            return undefined;
        }

        places.push({ address, port });
    }

    return places;
};

/** The share of a session, while it lasts. */
export const livePreview = (session: Pick<Session, "preview" | "previewUntil" | "status"> | null, now: number): NonNullable<Session["preview"]> | undefined =>
    session?.preview !== undefined && session.previewUntil !== undefined && session.previewUntil > now && session.status !== "ended"
        ? session.preview
        : undefined;

export type PreviewRefusal = "ended" | "locked" | "not_allowed" | "unknown_session";

/**
 * Whether this session may be shared, and still may: asked when a share begins, with every beat of the computer and before every ticket, so a chat
 * that is locked, deleted or taken out of the computer's projects ends its share within seconds without a hook in each of those places.
 */
export const judgePreview = async (
    ctx: Pick<QueryCtx, "db">,
    session: Session | null,
    device: Doc<"devices"> | null,
): Promise<PreviewRefusal | { session: Session; userId: string }> => {
    // A server over SSH and a machine paired by code have no window to confirm a share in.
    if (!device?.encryptedSecret || device.viaDeviceId !== undefined || device.transport !== undefined) {
        return "unknown_session";
    }

    if (!session || session.userId !== device.userId || session.deviceId !== device._id) {
        return "unknown_session";
    }

    if (session.status === "ended") {
        return "ended";
    }

    const thread = await ctx.db.threads.findFirst({ where: { _id: session.threadId, userId: device.userId } });

    if (!thread || thread.deleted === true || thread.deletingAt !== undefined || !isHostRunThread(thread)) {
        return "unknown_session";
    }

    // The app shows and stops the share of the chat's newest session: an older one that is still open would be shared out of sight.
    const newest = await ctx.db.acpSessions.findFirst({ orderBy: [{ _creationTime: "desc" }], where: { threadId: thread._id } });

    if (newest?._id !== session._id) {
        return "unknown_session";
    }

    if (isThreadLocked(thread)) {
        return "locked";
    }

    if (await isAccountDeletionUnderway(ctx as MutationCtx, device.userId)) {
        return "not_allowed";
    }

    return isDeviceInScope(device, await resolveThreadProject(ctx as MutationCtx, thread, device.userId, [device], { primary: true }))
        ? { session, userId: device.userId }
        : "not_allowed";
};

/**
 * Has the relay end a share, from a mutation, which cannot call it itself. Never throws: a queue that is down must not undo the end of a session. The
 * computer hears it with its next beat all the same, and the relay ends the share by itself at its time.
 */
export const queuePreviewClose = async (share: string | undefined, userId: Session["userId"]): Promise<void> => {
    if (share === undefined) {
        return;
    }

    try {
        await enqueueJob(internal.acp.preview.closeAtRelay, { share }, { shardKey: userId });
    } catch (error) {
        previewLogger.error("Queueing the end of a preview share failed; it ends with the computer's next beat", { error });
    }
};

/** Ends a session's share: nobody gets a ticket for it any more, and the relay is told. Does nothing for a session without one. */
export const endPreview = async (ctx: Pick<MutationCtx, "db">, session: Pick<Session, "_id" | "preview" | "userId">): Promise<void> => {
    if (session.preview === undefined) {
        return;
    }

    await patchById(ctx.db, "acpSessions", session._id, { preview: undefined, previewUntil: undefined });
    await queuePreviewClose(session.preview.share, session.userId);
};

/** Whether the relay took the order. A relay that is not there or does not answer is a no. */
export const orderAtRelay = async (ctx: ServicesContext, path: "/close" | "/open", order: Record<string, number | string>): Promise<boolean> => {
    if (!isServiceBound(ctx, "previewRelay")) {
        return false;
    }

    try {
        const response = await serviceFetch(ctx, "previewRelay")(`${SERVICE_ORIGIN.previewRelay}${path}`, {
            body: JSON.stringify(order),
            headers: { "Content-Type": "application/json" },
            method: "POST",
            signal: AbortSignal.timeout(RELAY_DEADLINE_MS),
        });

        await response.body?.cancel();

        return response.ok;
    } catch (error) {
        previewLogger.warn("The preview relay could not be reached", { error });

        return false;
    }
};
