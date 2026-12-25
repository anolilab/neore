/**
 * Starting a coding agent on one of the user's own computers for Develop, in a local checkout of the repository it is about: the
 * guide of a pull request (`guide-host.ts`) and the work on an issue (`issue-work.ts`). The caller's mutation holds both calls, so a
 * refused start or send rolls back whatever it wrote beside them.
 */
import type { Infer } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { hostOrganizationRefusal } from "../acp/lib/organization-cap";
import { isOutOfScopeStart, OUTDATED_NOTICE } from "../acp/lib/start";
import { WORKTREE_UNAVAILABLE_NOTICE } from "../acp/lib/worktree";
import { startHostSessionFor } from "../acp/remote";
import { sendToHostFor } from "../acp/send";
import { isDeviceOnline } from "../devices/lib/state";
import type { DeviceTaintSource } from "../devices/lib/taint";
import type { StoredRow } from "../lib/stored-row";
import { MAX_LENGTH } from "../lib/validators";
import { ownProjectIdsListingRepo, writableProject } from "../projects/functions";
import { folderMatchesRepo } from "./guide-logic";

const HOST_ROLLBACK = "guide_host:";

/** What a Develop prompt reads: text other people wrote on the host. */
const HOST_TEXT_TAINT: ReadonlyArray<DeviceTaintSource> = ["web"];

/** The refusals of a send that the page words for itself; any other is a "busy" in effect. */
const REPORTED_OUTCOMES: ReadonlySet<string> = new Set(["busy", "offline", "outdated", "rate_limited", "session_ended", "too_large"]);

/**
 * The project the session is filed under: on a computer limited to some projects (`devices/lib/scope.ts`), the
 * oldest of the caller's own projects that lists this repository, is in the computer's scope and is one they may write to;
 * `null` when there is none, which the start would refuse. A computer offered in any chat files it under no
 * project.
 */
const projectOf = async (
    ctx: MutationCtx,
    device: Doc<"devices">,
    userId: string,
    repo: string,
): Promise<{ project: StoredRow<Doc<"projects">> | undefined } | null> => {
    if (device.projectIds === undefined) {
        return { project: undefined };
    }

    const listing = await ownProjectIdsListingRepo(ctx, userId, repo, device.projectIds);
    let oldest: StoredRow<Doc<"projects">> | undefined;

    for (const projectId of listing) {
        // The same check the start makes: the caller's client never names this project, the repository does.
        const project = await writableProject(ctx, projectId, userId, { primary: true });

        // By the project's age, not the repository entry's: an older project may have listed the repository later.
        if (project && (oldest === undefined || project._creationTime < oldest._creationTime)) {
            oldest = project;
        }
    }

    return oldest ? { project: oldest } : null;
};

export const vUnavailable = v.object({
    reason: v.union(
        v.literal("busy"),
        v.literal("no_worktree"),
        v.literal("offline"),
        v.literal("outdated"),
        v.literal("rate_limited"),
        v.literal("session_ended"),
        v.literal("out_of_scope"),
        v.literal("too_large"),
    ),
    status: v.literal("unavailable"),
});

type Unavailable = Infer<typeof vUnavailable>;

/** The (agent, folder) pair on one of the caller's computers that a person picked. */
export const vHostOffer = {
    agentKey: v.string().max(MAX_LENGTH.id),
    deviceId: v.id("devices"),
    folderId: v.string().max(MAX_LENGTH.id),
};

/** The same, with where the agent works: a git worktree of its own, or the folder itself with whatever the person has in it. */
export const vHostRunner = { ...vHostOffer, worktree: v.boolean() };

interface HostTarget {
    agentKey: string;
    deviceId: Id<"devices">;
    folderId: string;
    /** An admin acting as the person: the computer is sent no account guidance with the prompt. */
    impersonated?: boolean;
    /** The caller's verified active organization: the agent is started under its cap, and the thread is filed there. */
    organizationId?: string;
    repository: string;
    userId: string;
}

/** Whether the pair may be started for this repository, and the project it is filed under. Asked before the caller writes anything. */
export const checkHostTarget = async (
    ctx: MutationCtx,
    target: HostTarget,
): Promise<Unavailable | { project: StoredRow<Doc<"projects">> | undefined; status: "ready" } | { status: "folder_mismatch" | "not_allowed" }> => {
    const { userId } = target;
    // From the primary, as the start reads it: its project scope decides the project the session is filed under.
    const device = await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: target.deviceId, userId } });
    const offer = device?.acpOffers?.find((candidate) => candidate.agentKey === target.agentKey && candidate.folderId === target.folderId);

    // A folder is offered by its label, which is the user's own text: it must at least look like this repository.
    if (!device || !offer || !folderMatchesRepo(offer.folderLabel, target.repository)) {
        return { status: "folder_mismatch" };
    }

    if (!isDeviceOnline(device, ctx.now)) {
        return { reason: "offline", status: "unavailable" };
    }

    // The session start refuses a computer limited to projects this repository is in none of.
    const filed = await projectOf(ctx, device, userId, target.repository);

    if (filed === null) {
        return { reason: "out_of_scope", status: "unavailable" };
    }

    // The session start would refuse it too, but its refusal reads as "busy" here. It holds the thread to one cap, the project's
    // organization's or else the caller's active one: here both must allow the agent, so filing it elsewhere is no way around either.
    for (const organizationId of [filed.project?.organizationId, target.organizationId]) {
        if (await hostOrganizationRefusal(ctx, organizationId, userId)) {
            return { status: "not_allowed" };
        }
    }

    return { ...filed, status: "ready" };
};

/**
 * Starts the session, in the agent's own permission mode, and sends the prompt; answers the new chat. A refusal THROWS (`unavailableReason` reads it), so the thread, the
 * session, the claim and the caller's own rows are rolled back together.
 */
export const startHostTurn = async (
    ctx: MutationCtx,
    target: HostTarget,
    turn: { plan: "free" | "premium"; project: StoredRow<Doc<"projects">> | undefined; text: string; worktree: boolean },
): Promise<string> => {
    // The session start refuses only when the computer is busy, or went offline or out of scope between `checkHostTarget` and now.
    const started = await startHostSessionFor(ctx, target.userId, {
        agentKey: target.agentKey,
        clientId: ctx.newId(),
        deviceId: target.deviceId,
        folderId: target.folderId,
        organizationId: target.organizationId,
        ...(turn.project && { projectId: turn.project._id }),
        worktree: turn.worktree,
    }).catch((error: unknown) => {
        // A computer too old to start an agent, or one limited to other projects, says so, rather than passing for busy.
        let reason = "busy";

        if (isOutOfScopeStart(error)) {
            reason = "out_of_scope";
        } else if (error instanceof Error && error.message === OUTDATED_NOTICE) {
            reason = "outdated";
        } else if (error instanceof Error && error.message === WORKTREE_UNAVAILABLE_NOTICE) {
            reason = "no_worktree";
        }

        throw new LunoraError("BAD_REQUEST", `${HOST_ROLLBACK}${reason}`);
    });

    if (!started.started || started.threadId === undefined) {
        throw new LunoraError("INTERNAL", "The agent's session did not start");
    }

    // The prompt carries third-party text from the host, so the turn is signed as tainted. The app built it, so it is saved as no
    // typing of the person's.
    const sent = await sendToHostFor(ctx, {
        appWritten: true,
        hostContext: target.impersonated !== true,
        impersonated: target.impersonated,
        organizationId: target.organizationId,
        plan: turn.plan,
        requestId: ctx.newId(),
        taintedBy: HOST_TEXT_TAINT,
        text: turn.text,
        threadId: started.threadId,
        userId: target.userId,
    });

    if (sent.outcome !== "sent") {
        // A brand-new thread has no turn running and is its owner's: the outcomes below that are not on the user's list are a "busy" in effect.
        const reason = REPORTED_OUTCOMES.has(sent.outcome) ? (sent.outcome as Unavailable["reason"]) : "busy";

        throw new LunoraError("BAD_REQUEST", `${HOST_ROLLBACK}${reason}`);
    }

    // The public `startHostSession` logs this; a start from Develop goes through the helper, not the procedure.
    // Logged only once the prompt is sent: a refused send throws and rolls the session back.
    ctx.log.event("acp.start_host_session", { started: true });

    return started.threadId;
};

/** Why a rolled-back start did not run, or `null` for any other error. */
export const unavailableReason = (error: unknown): Unavailable["reason"] | null => {
    const message = error instanceof Error ? error.message : "";
    const reason = message.startsWith(HOST_ROLLBACK) ? message.slice(HOST_ROLLBACK.length) : null;

    switch (reason) {
        case "busy":
        case "no_worktree":
        case "offline":
        case "out_of_scope":
        case "outdated":
        case "rate_limited":
        case "session_ended":
        case "too_large": {
            return reason;
        }
        default: {
            return null;
        }
    }
};
