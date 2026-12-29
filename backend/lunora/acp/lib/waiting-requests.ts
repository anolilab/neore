/**
 * The permission requests a host turn is waiting on, shared by the web and phone answers (`remote.ts`) and by the phone alert
 * for a pause (`notifications/phone-content.ts`), so the alert offers exactly what the answer will accept.
 */
import { answerableOptions, isPlanLike } from "@neore/ai/utils/permission-options";
import { requestHidesText } from "@neore/ai/utils/unseen-text";

import type { SessionTaint } from "./session-taint";
import { taintOfSession } from "./session-taint";
import type { Infer } from "lunorash/server";

import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import type { vPendingPermission } from "../validators";
import { isQuestionPauseId, permissionPauseId } from "./question-pause";
import { sessionOfThread } from "./sessions";

type Pending = Infer<typeof vPendingPermission>;

/**
 * Why the computer lets only its own window allow a session's requests, if it does: the session was handed untrusted content
 * (`tainted`), or was restored or forked from an agent session whose context the computer cannot know (`restored`). Both are
 * marked there (`device-core` `acp_prepare`); a decline is accepted from anywhere.
 */
export const localOnlyReason = (session: (Pick<Doc<"acpSessions">, "restored"> & SessionTaint) | null): "restored" | "tainted" | undefined => {
    if (session !== null && taintOfSession(session).length > 0) {
        return "tainted";
    }

    return session?.restored === true ? "restored" : undefined;
};

export const liveHostStream = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">): Promise<Doc<"persistentStreams"> | null> =>
    await ctx.db.persistentStreams.findFirst({
        orderBy: [{ _creationTime: "desc" }],
        where: { producer: "host", status: { in: ["pending", "streaming"] }, threadId },
    });

/** Chunks looked at when finding a request the agent is waiting on: it is among the newest, since the agent is blocked. */
const REQUEST_SCAN_CHUNKS = 400;

/**
 * The permission requests a live host stream is waiting on, as the agent offered them. Only allow-once and
 * reject-once options are listed, the one that allows least first: an "always" option can neither be shown nor sent.
 * `localOnly`: the computer allows this session's requests only in its own window and refuses a remote allow itself
 * (`device-core/src/acp_permission.rs`), so none is listed; a decline stays.
 */
export const waitingRequests = async (
    ctx: Pick<QueryCtx, "db">,
    stream: Doc<"persistentStreams">,
    localOnly: "restored" | "tainted" | undefined,
): Promise<Pending[]> => {
    // A form question waits in the same list under a prefixed entry (`question-pause.ts`) and is read by `acp/questions.ts`: it is never a permission.
    const waiting = new Set((stream.hostPendingPermissions ?? []).filter((id) => !isQuestionPauseId(id)));

    if (waiting.size === 0) {
        return [];
    }

    const found = new Map<string, Pending>();

    const { page } = await ctx.db.persistentChunks.findMany({ limit: REQUEST_SCAN_CHUNKS, orderBy: [{ seq: "desc" }], where: { streamId: stream._id } });

    for (const chunk of page) {
        const { event } = chunk;

        if (event?.kind !== "permission_request" || !waiting.has(permissionPauseId(event.requestId)) || found.has(event.requestId)) {
            continue;
        }

        const incomplete = event.complete === false;
        // An older computer sends the kind alone, and an agent can ask with no plan in a place the computer reads.
        const planMissing = event.toolKind === "switch_mode" && (event.plan === undefined || event.plan.trim() === "");

        found.set(event.requestId, {
            // Judged here for the web and the phone, from every computer: none sends a verdict of its own.
            hidesText: requestHidesText(event),
            // A request that was cut, or whose plan did not come with it, is declined or answered on the computer, never allowed from here.
            // Nor one that ends the agent's permission checks: this computer's core refuses it too, an older one's may not. The one that allows least is first.
            options: answerableOptions(event.options, isPlanLike({ command: event.command, kind: event.toolKind, plan: event.plan })).filter(
                (option) => option.kind === "reject_once" || (option.kind === "allow_once" && !incomplete && !planMissing && localOnly === undefined),
            ),
            requestId: event.requestId,
            tool: event.tool,
            ...(incomplete && { incomplete: true }),
            ...(planMissing && { planMissing: true }),
            ...(localOnly === "tainted" && { tainted: true }),
            ...(localOnly === "restored" && { restored: true }),
            ...(event.command !== undefined && { command: event.command }),
            ...(event.folder !== undefined && { folder: event.folder }),
            ...(event.plan !== undefined && { plan: event.plan }),
            ...(event.target !== undefined && { target: event.target }),
            ...(event.toolKind !== undefined && { toolKind: event.toolKind }),
        });
    }

    // Oldest first, the order the agent asked in.
    return [...found.values()].toReversed();
};

/**
 * What a host thread's live turn is waiting on right now: the turn's stream, the thread's newest session and the requests the
 * computer would accept an answer to, or `null` with no live turn. The one read behind the web's list, the phone's answer and the
 * phone's alert, so they cannot differ in which stream, which session or which options they use. The caller keeps its own gates (the
 * answer refuses an ended session, the alert a stream other than the one its key names).
 */
export const hostRequestsNow = async (
    ctx: Pick<QueryCtx, "db">,
    threadId: Id<"threads">,
): Promise<{ requests: Pending[]; session: Doc<"acpSessions"> | null; stream: Doc<"persistentStreams"> } | null> => {
    const stream = await liveHostStream(ctx, threadId);

    if (!stream) {
        return null;
    }

    const session = await sessionOfThread(ctx, threadId);

    return { requests: await waitingRequests(ctx, stream, localOnlyReason(session)), session, stream };
};
