/**
 * Coding-agent sessions, as the web app reads them. Both are the caller's own; a host thread is never shared.
 * Starting, cancelling and answering are in `remote.ts`.
 */
import { CLOUD_INTERACTIVE_CAPABILITIES, LOCAL_BROWSER_CAPABILITIES, unknownCapabilityReport } from "@neore/ai/capabilities";
import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

import { internalMutation } from "../_generated/server";
import { resolveThreadReadAccess } from "../agent/thread-read-access";
import { isLocalBrowserModel, loadCustomProviders } from "../chat/lib/local-turn";
import { authQuery } from "../lib/crpc";
import { isThreadLocked } from "../lib/thread-lock";
import { vCapabilityReport } from "../lib/capability-report";
import { MAX_LENGTH } from "../lib/validators";
import { eraseCheckpointsOfThread } from "./lib/checkpoint-rows";
import { fileOverlapsOf } from "./lib/file-overlap";
import { newestHostStream } from "./lib/host-streams";
import { eraseHandoffsOfThread } from "./lib/handoff-work";
import { clearMovePlansOf } from "./lib/move-plan";
import { isHostRunThread } from "./lib/host-thread";
import { isGivenUpNow, retireViewOf } from "./lib/retire-marker";
import { deleteSessionRow, isLoadingSaved, reopenableSession } from "./lib/sessions";
import { currentModelOf, modelProblemOf, type StartModel } from "./lib/start-model";
import { moveViewOf } from "./move";
import { vAcpAgentState, vAcpOptionResult, vAcpSessionStatus, vFileOverlapView, vHostEndReason, vMoveReason, vRetireView, vWorktreeState } from "./validators";

const MAX_LISTED_SESSIONS = 50;

const vHostSessionView = v.object({
    _id: v.string(),
    agentKey: v.string(),
    agentLabel: v.string(),
    capabilities: v.optional(vCapabilityReport),
    createdAt: v.number(),
    deviceId: v.string(),
    // The folder's id on its computer (a hash of its path, never the path): the desktop app finds the folder by it.
    folderId: v.string(),
    folderLabel: v.string(),
    lastEventAt: v.optional(v.number()),
    // The name of the model the session is on, for a chat that was started for one: beside the agent's name wherever two chats of one agent are told apart.
    modelName: v.optional(v.string()),
    status: vAcpSessionStatus,
    threadId: v.string(),
});

/**
 * One session with how its last turn ended, so Continue is offered after a restart or a timeout
 * (acp-agent-host.md §4.5). Read off the last STREAM, not the reply row: a restart that comes after the
 * reaper moves the reason from `timeout` to `interrupted` and writes no second reply.
 */
const vHostSessionDetail = v.object({
    _id: v.string(),
    agentKey: v.string(),
    agentLabel: v.string(),
    agentState: v.optional(vAcpAgentState),
    // True for a chat whose newest session ended with a mark that lets it go on (`lib/sessions.ts#isReopenMarked`): a message sent now opens a fresh
    // session in the same chat, so the composer takes one although the session has ended. Absent otherwise.
    canReopen: v.optional(v.boolean()),
    // The same fact under its old name, kept so a web client from before `canReopen` still enables its composer. Always equal to `canReopen`.
    canResumeFork: v.optional(v.boolean()),
    capabilities: v.optional(vCapabilityReport),
    createdAt: v.number(),
    deviceId: v.string(),
    // Other chats of the owner's that changed the same files in the same folder lately (`lib/file-overlap.ts`). Absent when there are none.
    fileOverlaps: v.optional(v.array(vFileOverlapView)),
    // The folder's id on its computer (a hash of its path, never the path): the desktop app finds the folder by it.
    folderId: v.string(),
    folderLabel: v.string(),
    // The chat is one of several that one message was sent to (`fan-out.ts#getRun` lists them).
    isOneOfSeveral: v.optional(v.literal(true)),
    // The reason and the stream of the newest turn that ended. Unlike `lastEndReason`, these stay set while a newer turn runs,
    // so a client can still see how the turn before it ended.
    lastEndedReason: v.optional(vHostEndReason),
    lastEndReason: v.optional(vHostEndReason),
    lastEndStreamId: v.optional(v.string()),
    lastEventAt: v.optional(v.number()),
    // The host turn running now, so a client can stop that turn and no other.
    liveStreamId: v.optional(v.string()),
    // The computer said that the agent still loads its saved session (`lib/session-over.ts`): a long chat takes minutes. Absent otherwise.
    loadsHistory: v.optional(v.literal(true)),
    // The name of the model the session is on, for a chat that was started for one.
    modelName: v.optional(v.string()),
    // Set when the session never opened because the agent is not known to be on that model: it does not offer it (`gone`), did not take it, did not answer, did
    // not confirm it, or lists no models. Nothing was sent to it.
    modelNotTaken: v.optional(v.union(v.literal("gone"), v.literal("refused"), v.literal("unanswered"), v.literal("unconfirmed"), v.literal("unlisted"))),
    // A move of the chat into its own worktree: under way (`copying`, then `switching` once the computer answered), or ended without a switch with the
    // closed reason (kept until the next plan, apply or turn). Absent otherwise.
    move: v.optional(
        v.object({
            // The branch the computer made when it did, so a move that gave up after `ready` can name the worktree it left.
            branch: v.optional(v.string().max(100)),
            // The chat is going to another computer with its work instead (`acp/handoff.ts`): only ever while it is under way.
            kind: v.optional(v.literal("handoff")),
            reason: v.optional(vMoveReason),
            state: v.union(v.literal("copying"), v.literal("failed"), v.literal("switching")),
        }),
    ),
    optionResult: v.optional(vAcpOptionResult),
    // Set when the session never opened because the project's own agent settings are not trusted on the computer (`start_failed`): only somebody
    // there can trust it.
    projectUntrusted: v.optional(v.literal(true)),
    // Another chat of that message was kept (`keep-one.ts`): how giving this one up stands.
    retire: v.optional(vRetireView),
    // Set when the session never opened because the agent is signed out on the computer (`start_failed`). `locked`: the chat is locked, so the
    // web says only to open the device settings. Only the owner gets this read at all.
    signedOut: v.optional(v.union(v.literal("locked"), v.literal("sign_in"))),
    status: vAcpSessionStatus,
    threadId: v.string(),
    // The agent works without the project's own settings and skills, because something nobody typed began the chat.
    withoutProject: v.optional(v.literal(true)),
    // Present for a thread that runs in its own git worktree. `state` is unset until the computer reports; `reason` is one of the fixed phrases
    // of `lib/worktree.ts`, only while `failed`. Never a path, a commit or git's own words.
    worktree: v.optional(v.object({ branch: v.optional(v.string().max(100)), reason: v.optional(v.string().max(200)), state: v.optional(vWorktreeState) })),
});

const toView = (row: {
    _id: unknown;
    agentKey: string;
    agentLabel: string;
    agentState?: Infer<typeof vAcpAgentState>;
    capabilities?: Infer<typeof vCapabilityReport>;
    createdAt: number;
    deviceId: unknown;
    folderId: string;
    folderLabel: string;
    lastEventAt?: number;
    model?: StartModel;
    status: Infer<typeof vAcpSessionStatus>;
    threadId: unknown;
}): Infer<typeof vHostSessionView> => {
    const model = currentModelOf(row);

    return {
        _id: row._id as string,
        agentKey: row.agentKey,
        agentLabel: row.agentLabel,
        createdAt: row.createdAt,
        deviceId: row.deviceId as string,
        folderId: row.folderId,
        folderLabel: row.folderLabel,
        status: row.status,
        threadId: row.threadId as string,
        ...(row.capabilities !== undefined && { capabilities: row.capabilities }),
        ...(row.lastEventAt !== undefined && { lastEventAt: row.lastEventAt }),
        ...(model !== undefined && { modelName: model.name }),
    };
};

/** The thread is gone for good: so is the session that ran or imported into it, or its agent session could never be imported again. */
export const deleteSessionsOfThread = internalMutation
    .input({ threadId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const threadId = ctx.db.normalizeId("threads", args.threadId);
        const { page } = threadId ? await ctx.db.acpSessions.findMany({ where: { threadId } }) : { page: [] };

        // A list of paths a move's plan left unread goes with the chat.
        await clearMovePlansOf(ctx, page);

        for (const session of page) {
            await deleteSessionRow(ctx, session, Date.now());
        }

        // The thread's checkpoint rows go with it, and any list of paths a dry run left unread.
        if (threadId) {
            await eraseCheckpointsOfThread(ctx, threadId);
            await eraseHandoffsOfThread(ctx, threadId);
        }

        return null;
    });

/** The caller's coding-agent sessions, newest first: one per thread, since a switch to another agent ends a thread's session and opens the next. */
export const listHostSessions = authQuery
    .input({})
    .output(v.array(vHostSessionView))
    .query(async ({ ctx }) => {
        const { page } = await ctx.db.acpSessions.findMany({
            limit: MAX_LISTED_SESSIONS,
            orderBy: [{ createdAt: "desc" }],
            where: { userId: ctx.user.userId },
        });

        const newestOfThread = new Map<string, (typeof page)[number]>();

        for (const row of page) {
            if (!newestOfThread.has(row.threadId as string)) {
                newestOfThread.set(row.threadId as string, row);
            }
        }

        return [...newestOfThread.values()].map((row) => toView(row));
    });

/** The session a host thread runs in, or null for a thread that is not one, or is not the caller's. */
export const getHostSession = authQuery
    .input({ threadId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.null(), vHostSessionDetail))
    .query(async ({ args, ctx }) => {
        const threadId = ctx.db.normalizeId("threads", args.threadId);
        const row = threadId
            ? await ctx.db.acpSessions.findFirst({ orderBy: [{ _creationTime: "desc" }], where: { threadId, userId: ctx.user.userId } })
            : null;

        if (!row || !threadId) {
            return null;
        }

        const last = await ctx.db.persistentStreams.findFirst({ orderBy: [{ _creationTime: "desc" }], where: { producer: "host", threadId } });
        const ended = await newestHostStream(ctx, threadId, ["done", "error", "timeout"]);
        const live = await newestHostStream(ctx, threadId, ["pending", "streaming"]);
        // Read only for a session that failed this way, so no other chat pays for the thread row.
        const thread =
            row.startFailure === "agent_signed_out" && row.status === "ended"
                ? await ctx.db.threads.findFirst({ where: { _id: threadId, userId: ctx.user.userId } })
                : null;

        const fileOverlaps = await fileOverlapsOf(ctx, row, ctx.user.userId);
        const modelProblem = modelProblemOf(row);
        const moveView = moveViewOf(row, ctx.now);

        return {
            ...toView(row),
            ...moveView,
            ...(row.agentState !== undefined && { agentState: row.agentState }),
            ...(row.worktreeId !== undefined && {
                worktree: {
                    ...(row.worktreeBranch !== undefined && { branch: row.worktreeBranch }),
                    ...(row.worktreeReason !== undefined && { reason: row.worktreeReason }),
                    ...(row.worktreeState !== undefined && { state: row.worktreeState }),
                },
            }),
            ...(!isGivenUpNow(row, ctx.now) && (await reopenableSession(ctx, row)) && { canReopen: true, canResumeFork: true }),
            ...(last?.hostEndReason !== undefined && { lastEndReason: last.hostEndReason }),
            ...(ended && { lastEndStreamId: String(ended._id) }),
            ...(ended?.hostEndReason !== undefined && { lastEndedReason: ended.hostEndReason }),
            ...(row.fanOutId !== undefined && { isOneOfSeveral: true as const }),
            ...(fileOverlaps.length > 0 && { fileOverlaps }),
            ...retireViewOf(row, ctx.now),
            ...(live && { liveStreamId: String(live._id) }),
            ...(isLoadingSaved(row) && row.lastEventAt !== undefined && { loadsHistory: true as const }),
            ...(modelProblem !== undefined && row.status === "ended" && { modelNotTaken: modelProblem }),
            ...(row.optionResult !== undefined && { optionResult: row.optionResult }),
            ...(row.startFailure === "project_untrusted" && row.status === "ended" && { projectUntrusted: true as const }),
            ...(thread && { signedOut: isThreadLocked(thread) ? ("locked" as const) : ("sign_in" as const) }),
            ...(row.withoutProject === true && { withoutProject: true as const }),
        };
    });

const NATIVE_REASONING = { degradation: "none", supported: true } as const;
const NOT_OFFERED_REASONING = { reason: "not_offered", supported: false } as const;

/**
 * The report with the model choices and the reasoning option the agent offers now. The agent can change its options after it
 * opens, and the report it opened with would describe choices it no longer offers. Without options in the stored state, the report stands.
 */
const withLiveOptions = (report: Infer<typeof vCapabilityReport>, state: Infer<typeof vAcpAgentState> | undefined): Infer<typeof vCapabilityReport> => {
    const options = state?.configOptions;

    if (options === undefined) {
        return report;
    }

    // The categories are read without regard to case, as the desktop reads them: the agent's own casing is kept in the stored state.
    const model = options.find((option) => option.category?.toLowerCase() === "model");
    const hasReasoning = options.some((option) => option.category?.toLowerCase() === "thought_level");

    return {
        ...report,
        groups: {
            ...report.groups,
            identity: {
                ...report.groups.identity,
                models:
                    model?.choices.map((choice) => {
                        return { id: choice.value, name: choice.name };
                    }) ?? [],
                reasoningEffort: hasReasoning ? NATIVE_REASONING : NOT_OFFERED_REASONING,
            },
        },
    };
};

/**
 * What the runner of a thread can do (provider-capabilities.md §6): the report its host sent for a host
 * thread (all unknown while it has sent none), the local-browser declaration for a thread on one of the owner's
 * `local-browser` endpoints, the cloud declaration for any other. Null for a thread the caller cannot read, so a
 * stranger learns nothing, not even that the id exists.
 *
 * A local-browser thread is told by its model's endpoint TYPE (`custom:<endpoint>/<model>` against the owner's
 * endpoints), never by a model name. Only the owner's endpoints are readable here, so a grantee reads the cloud
 * declaration for it; the composer that runs a local model picks `LOCAL_BROWSER_CAPABILITIES` itself.
 */
export const getThreadCapabilities = authQuery
    .input({ threadId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.null(), vCapabilityReport))
    .query(async ({ args, ctx }) => {
        const threadId = ctx.db.normalizeId("threads", args.threadId);
        const access = threadId ? await resolveThreadReadAccess(ctx, threadId, ctx.user.userId) : null;

        if (access?.kind !== "full") {
            return null;
        }

        if (!isHostRunThread(access.thread)) {
            const onLocalEndpoint =
                access.thread.userId === ctx.user.userId && isLocalBrowserModel(access.thread.model, await loadCustomProviders(ctx, ctx.user.userId));

            return onLocalEndpoint ? LOCAL_BROWSER_CAPABILITIES : CLOUD_INTERACTIVE_CAPABILITIES;
        }

        // A host thread is its owner's alone: a live grant reads the thread, not the computer's report.
        if (access.thread.userId !== ctx.user.userId) {
            return null;
        }

        const session = await ctx.db.acpSessions.findFirst({
            orderBy: [{ _creationTime: "desc" }],
            where: { threadId: access.thread._id, userId: ctx.user.userId },
        });

        return withLiveOptions(session?.capabilities ?? unknownCapabilityReport(0), session?.agentState);
    });
