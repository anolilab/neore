/**
 * The ticket that lets a person's own desktop window look at the files of a coding thread's folder (`issueTicket`).
 *
 * The bytes never pass through the backend. This procedure answers one question, "may this window ask the computer?", and answers it with
 * a short signed ticket of ids and times (`devices/lib/signing.ts`, domain `files`): which computer, which session, which folder and
 * worktree, and when it lapses. The computer's core (`device-core/src/envelope.rs#verify_files_ticket`) verifies it, checks that the session
 * is open there now and that the folder's own switch is on, and serves the folder from its own approval. A ticket never names a path, a
 * file or a folder's name, and nothing in it is a credential: the person's own switch on the computer is what lets a read happen.
 *
 * Every check is made in the same mutation as the signing, so no answer can outlive the state it was read from: the thread is the
 * caller's, not locked, not under an impersonating admin; its newest session is open on one of the caller's own computers (never a
 * server over SSH, never a machine paired by code); and that computer's signed manifest reports a build that checks tickets with this
 * folder's switch on.
 */
import { LunoraError, v } from "lunorash/server";

import { FILES_TICKET_LIFETIME_MS, MIN_FILES_PROTOCOL } from "../devices/lib/constants";
import { isDeviceInScope, resolveThreadProject } from "../devices/lib/scope";
import { signDevicePayload } from "../devices/lib/signing";
import { isFilesCapable } from "../devices/lib/state";
import { decryptKey } from "../lib/encryption";
import { authMutation, rateLimit } from "../lib/crpc";
import { isThreadLocked } from "../lib/thread-lock";
import { HOST_START_OUT_OF_SCOPE } from "./lib/start";
import { ownHostThread } from "./lib/host-thread";
import { sessionOfThread } from "./lib/sessions";

/** The reasons no ticket is signed, as a fixed list the web words itself; never a name, id or path. */
type FilesRefusal = "ended" | "outdated" | "starting" | "switched_off" | "unpaired";

/**
 * Asks for a ticket for the files of this thread's folder. The owner's own host thread only, not locked, never under an impersonating
 * admin, whose newest session is open on a computer of the caller's own at {@link MIN_FILES_PROTOCOL} or later that reports this
 * folder's files switch on. The ticket carries the session's host id, the folder id and the thread's worktree id (when its session holds
 * one), the time it was signed and when it lapses, and a nonce; nothing else.
 */
export const issueTicket = authMutation
    .use(rateLimit("hosts/files"))
    .input({ threadId: v.id("threads") })
    .output(
        v.union(
            v.object({ expiresAt: v.number(), issued: v.literal(true), payload: v.string(), signature: v.string() }),
            v.object({
                issued: v.literal(false),
                reason: v.union(v.literal("ended"), v.literal("outdated"), v.literal("starting"), v.literal("switched_off"), v.literal("unpaired")),
            }),
        ),
    )
    .mutation(async ({ args, ctx }) => {
        const { impersonatedBy, userId } = ctx.user;

        // The folder's files are the account holder's to look at, not support's.
        if (impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "Files cannot be viewed while impersonating");
        }

        const thread = await ownHostThread(ctx, args.threadId, userId);

        if (!thread) {
            throw new LunoraError("NOT_FOUND", "Thread not found");
        }

        // A locked chat shows nothing without its unlock proof, and its folder is as much its content as its messages.
        if (isThreadLocked(thread)) {
            throw new LunoraError("FORBIDDEN", "Unlock this chat to see its files.");
        }

        const refuse = (reason: FilesRefusal) => {
            ctx.log.event("acp.issue_files_ticket", { count: 0, status: reason });

            return { issued: false as const, reason };
        };

        const session = await sessionOfThread(ctx, args.threadId);

        if (!session || session.status === "ended") {
            return refuse("ended");
        }

        // Its agent has not opened yet: the computer does not list the session as open until it has, so a ticket would only be refused there.
        if (session.status === "starting") {
            return refuse("starting");
        }

        // From the primary: the pairing and the switch decide, and a replica can show them as they were.
        const device = await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: session.deviceId, userId } });

        // A server over SSH and a machine paired by code have no window to switch the view on or to confirm a first read.
        if (!device?.encryptedSecret || device.viaDeviceId !== undefined || device.transport !== undefined) {
            return refuse("unpaired");
        }

        // An older build has no ticket check (and reports no folders): never signed for, whatever its switches say.
        if (device.hostProtocol === undefined || device.hostProtocol < MIN_FILES_PROTOCOL) {
            return refuse("outdated");
        }

        if (!isFilesCapable(device, session.folderId)) {
            return refuse("switched_off");
        }

        // A computer limited to some projects is not asked about a chat outside them, the rule a send and a commit follow.
        if (!isDeviceInScope(device, await resolveThreadProject(ctx, thread, userId, [device], { primary: true }))) {
            throw new LunoraError("BAD_REQUEST", "That computer is not allowed in this project. Change which projects it may be used in, in its settings.", {
                data: { code: HOST_START_OUT_OF_SCOPE },
            });
        }

        const issuedAt = ctx.now;
        const expiresAt = issuedAt + FILES_TICKET_LIFETIME_MS;
        // `worktreeId` is left out, never null, when the session holds none.
        const payload = JSON.stringify({
            deviceId: device._id,
            expiresAt,
            folderId: session.folderId,
            issuedAt,
            kind: "files",
            nonce: crypto.randomUUID(),
            sessionId: session.hostSessionId,
            v: 1,
            ...(session.worktreeId !== undefined && { worktreeId: session.worktreeId }),
        });
        const signature = await signDevicePayload(await decryptKey(device.encryptedSecret, "device-secrets"), "files", payload);

        // A count and a status: never a thread, device, folder or session id.
        ctx.log.event("acp.issue_files_ticket", { count: 1, status: "issued" });

        return { expiresAt, issued: true as const, payload, signature };
    });
