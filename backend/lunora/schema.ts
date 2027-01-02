/**
 * Lunora schema — hand-maintained. This file IS the source of truth.
 *
 * It began as generated output, but the generator and the schema it read from
 * are both gone; edit this file directly.
 *
 * Storage tiers (`.global()` / `.shardBy()` / root DO) are chosen per table
 * below. The headline rule: a mutation runs inside ONE Durable Object, so
 * tables written together are sharded together (the whole chat domain is keyed
 * by `userId`, not `threadId`).
 */
import { paymentExtension } from "@lunora/payment";
import { MAX_THREAD_TITLE_INSTRUCTIONS_LENGTH } from "@neore/ai/constants";
import { defineSchema, defineTable, v } from "lunorash/server";

import {
    vAcpAgentState,
    vHostSecretRequest,
    vAcpOptionResult,
    vAcpWorkCheckpoint,
    vAcpSessionStatus,
    vCheckpointStateRecord,
    vGatewayTokenState,
    vHostEndReason,
    vPromptOrigin,
    vHostEvent,
    vHostState,
    vLastRestore,
    vHandoffReason,
    vHandoffState,
    vLimitContinue,
    vMoveMarker,
    vRetireMarker,
    vPreviewShare,
    vStartFailure,
    vStartModel,
    vStoppedBy,
    vWorktreeState,
} from "./acp/validators";
import { agentsClearedUpToFields, usageRowFields } from "./agent-usage/validators";
import { vAgentRef } from "./agent/agent-switch-validators";
import { mergedArchiveTriggers } from "./agent/merged-archive-triggers";
import { othersWordsMessageTriggers, othersWordsThreadTriggers } from "./agent/others-words";
import { shareCardTriggers } from "./agent/share-card-triggers";
import { threadSearchMessageTriggers, threadSearchTriggers } from "./agent/thread-search-triggers";
import { vDeclarationKind } from "./billing/declaration-validators";
import { vGoalRunConfig, vGoalStatus as vThreadGoalStatus, vGoalStopReason, vGoalVerdict, vPinnedGoal } from "./chat/goals/validators";
import { vSnoozeWake } from "./chat/snooze-validators";
import { groupSkillIndexTriggers } from "./chat/group/skill-index";
import { vGroupChat } from "./chat/group/validators";
import { vKnowledgeIngestProgress } from "./knowledge/schema";
import { vExecutionStatus, vNodeStatus, vRunOrigin } from "./workflow/validators";
import { vSnapshotMessage } from "./chat/lib/snapshot-validators";
import { runStreamingAgentFields } from "./chat/lib/streaming-run-args";
import { vToolRunConfig } from "./chat/lib/tool-run-config";
import { vCodingAgentAssignment, vCodingAgentId, vCodingAgentRunStatus } from "./coding-agents/validators";
import { vOAuthClientRecord, vOAuthFlow, vOAuthTarget } from "./connectors/lib/validators";
import {
    vAcpOffer,
    vAgentAuth,
    vAttemptState,
    vUsageProblem,
    vDeviceCallPhase,
    vDeviceCallStatus,
    vDeviceManifestTool,
    vDevicePlatform,
    vDeviceTaintSource,
    vDeviceTransport,
    vLoadAgent,
    vUnattendedSwitch,
} from "./devices/validators";
import { embed } from "./embed";
import { vFeedbackKind } from "./feedback/validators";
import {
    vEvalCheck,
    vEvalCheckResult,
    vEvalDatasetKind,
    vEvalResultStatus,
    vEvalRunStatus,
    vEvalSummary,
    vEvalTarget,
    vJudgeVerdict,
    vRetrievalMetrics,
} from "./evals/validators";
import { AUDIT_TABLES, auditTriggersFor } from "./lib/audit-triggers";
import { vExtractionReason } from "./lib/extraction-reason-validator";
import { vDevice, vDraftEnd, vLeft } from "./drafts/validators";
import { vDraftFrom, vNotTypedMarks } from "./lib/not-typed-text-validator";
import { vMemoryEvidence } from "./memory/evidence";
import { vCapabilityReport } from "./lib/capability-report";
import { vTimeZoneMode } from "./lib/schedule-zone";
import { notificationInputFields } from "./notifications/validators";
import { vPluginInstallStatus, vPluginItemKind, vPluginItemState } from "./plugins/validators";
import {
    vCachedRequest,
    vConnectedHostKind,
    vDraftComment,
    vEarlierSent,
    vFinding,
    vGuideFailure,
    vGuideProposal,
    vGuideSource,
    vGuideStatus,
    vGuideStop,
    vPollStatus,
    vReviewVerdict,
    vReading,
    vThreadDismissal,
    vViewedMark,
} from "./source-control/validators";
import { pullRequestEventTriggers } from "./source-control/pr-event-triggers";
import { vSkillConfig } from "./skills/validators";
import {
    vDispatchSource,
    vSubAgentRoleName,
    vSubAgentRoles,
    vSubAgentRunMode,
    vSubAgentRunner,
    vSubAgentRunRole,
    vSubAgentRunStatus,
    vUserSubAgentRoles,
    vWorkerPolicy,
} from "./sub-agents/validators";
import {
    vGoalStatus,
    vTaskRunDestination,
    vTaskScope,
    vTaskRunNoticeReason,
    vTaskComputerAgent,
    vTaskComputerWait,
    vTaskLastEnd,
    vTaskRunComputer,
    vTaskBegunBy,
    vTaskRunOrigin,
    vTaskSkippedRow,
    vTaskRunStatus,
    vTaskGiven,
    vTaskLook,
    vTaskSkipReason,
    vTaskStartRefusal,
    vTaskSuggestionStatus,
    vTaskStatus,
    vUnavailableTools,
    vVerdict,
} from "./tasks/validators";
import {
    vEventSource,
    vEventState,
    vPrecheck,
    vPrecheckSeen,
    vPrecheckState,
    vPrecheckUnreadable,
    vTriggerRunComputer,
    vTriggerWorkflow,
    vWebhookSignatureScheme,
} from "./triggers/validators";

/** Hoisted so `streamDeltasFields` is readable as a value, not just a type. */
export const streamDeltasFields = {
    end: v.number(),
    parts: v.array(v.any()),
    start: v.number(),
    streamId: v.id("streamingMessages"),
};

/**
 * Hoisted so `streamingMessagesFields` is readable as a value, not just a type.
 *
 * Split at `state` because `agent/streams:create` takes everything BUT `state`
 * (it computes the initial value itself). The literal is the narrow set and the
 * doc fields spread it, rather than `.input(omit(streamingMessagesFields,
 * ["state"]))` — codegen resolves `.input()` from an object literal or a `const`
 * object literal it names, never from a call, and silently emits `{}` arguments
 * for one. See `vThreadCreateFields` in `agent/validators.ts`.
 */
export const streamingMessagesFieldsWithoutState = {
    agentName: v.optional(v.string()),
    format: v.optional(v.union(v.literal("UIMessageChunk"), v.literal("TextStreamPart"))),
    model: v.optional(v.string()),
    order: v.number(),
    provider: v.optional(v.string()),
    providerOptions: v.optional(v.record(v.string(), v.record(v.string(), v.any()))),
    // The run's stream id (`persistentStreams`), which the saved rows of the reply carry as `replyId`.
    runStreamId: v.optional(v.string()),
    stepOrder: v.number(),
    threadId: v.id("threads"),
    userId: v.optional(v.string()),
};

export const streamingMessagesFields = {
    ...streamingMessagesFieldsWithoutState,
    state: v.union(
        v.object({
            kind: v.literal("streaming"),
            lastHeartbeat: v.number(),
            timeoutFnId: v.optional(v.string()),
        }),
        v.object({
            cleanupFnId: v.optional(v.string()),
            endedAt: v.number(),
            kind: v.literal("finished"),
        }),
        v.object({
            kind: v.literal("aborted"),
            reason: v.string(),
        }),
    ),
    // Denormalised from `state.kind` — Lunora cannot index nested field paths.
    // It is NOT an input: `agent/streams:create` and every `state` patch own
    // both halves, because the two must move together or the three
    // `threadId_state_order_stepOrder` index reads find nothing.
    stateKind: v.union(v.literal("streaming"), v.literal("finished"), v.literal("aborted")),
};

export const schema = defineSchema({
    account: defineTable({
        accessToken: v.optional(v.string()),
        accessTokenExpiresAt: v.optional(v.number()),
        // better-auth's own name for the provider's id for this account
        // (`accountSchema` in `@better-auth/core/db/schema/account`). It was
        // `providerAccountId` here — NextAuth's spelling, carried over from the
        // pre-Lunora schema — which nothing in this repo ever read, so the drift
        // only surfaced at runtime as `D1_ERROR: table account has no column
        // named accountId` on the first sign-up.
        accountId: v.string(),
        createdAt: v.number(),
        idToken: v.optional(v.string()),
        // better-auth 1.7 writes this on OAuth/OIDC accounts. These auth tables
        // are hand-maintained copies of better-auth's own schema, so each of its
        // releases can add a column here that nothing in this repo notices until
        // a runtime `no column named …`.
        issuer: v.optional(v.string()),
        password: v.optional(v.string()),
        providerId: v.string(),
        refreshToken: v.optional(v.string()),
        refreshTokenExpiresAt: v.optional(v.number()),
        scope: v.optional(v.string()),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .externallyManaged()
        .global()
        .index("accountId_providerId", ["accountId", "providerId"])
        .index("providerId_userId", ["providerId", "userId"])
        .index("userId", ["userId"])
        .triggers((t) => auditTriggersFor(t, "account", AUDIT_TABLES["account"]!)),

    /**
     * An account whose pins are being moved or erased: a merge of a guest into a new account, or an account erasure. While a row exists
     * for a user, that user cannot add pins (`lib/account-moves.ts`). Global, so every shard reads it; written before the move starts.
     */
    accountMoves: defineTable({
        // When a cleanup's erasing marker was confirmed (`lib/account-moves.ts#confirmCleanupMarker`): from then on it is an erasure a merge
        // stops for. Unset while the marker is only a candidate, which a merge waits out.
        admittedAt: v.optional(v.number()),
        // Set to the account's id on the admin cleanup's erasing marker, and unique: a second cleanup's insert for the same account is
        // refused by the database, which is the one exclusive admission a global table gives (its statements share no transaction).
        cleanupKey: v.optional(v.string()),
        createdAt: v.number(),
        // When the cleanup pass that holds this erasing marker began to delete the guest (`lib/account-moves.ts#markCleanupDeletionBegun`). Set on
        // the row, so it outlasts a pass that defers, a lost reply and a takeover: a marker with it set is only ever kept or taken on by the
        // next pass, never released, so no merge copies a partly erased guest.
        deletionBegunAt: v.optional(v.number()),
        kind: v.union(v.literal("erasing"), v.literal("importing"), v.literal("merging")),
        // The run that set an erasing marker for the admin cleanup (`admin/cleanup.ts`); absent on the account deletion's marker. A run
        // releases only the marker that names it, and the orphan sweep (`lib/account-moves-sweep.ts`) touches only markers that carry it.
        leaseId: v.optional(v.string()),
        userId: v.string(),
    })
        .global()
        .index("by_user", ["userId"])
        // The orphan sweep pages the erasing markers (`lib/account-moves-sweep.ts`): a kind index reads them alone, never the other kinds.
        .index("by_kind", ["kind"])
        .index("by_cleanup_key", ["cleanupKey"], { unique: true }),

    // One turn's file checkpoint on a paired computer (`acp/lib/checkpoint-rows.ts`, `acp/checkpoints.ts`): which message's turn, which computer, folder and
    // worktree (ids, never a path), and what each state held (a status, the fixed reason it was not recorded, a file count). `checkpointId` is the random
    // handle the computer names the checkpoint by. Never a path, a tree id or file content: those stay on the computer, and the only place a list of paths
    // sits here is a dry run's call output, until it is acknowledged or ten minutes pass. Erased and exported with the session (`acp/gdpr.ts`).
    acpCheckpoints: defineTable({
        after: v.optional(vCheckpointStateRecord),
        before: vCheckpointStateRecord,
        capturedAt: v.number(),
        checkpointId: v.string(),
        deviceId: v.id("devices"),
        folderId: v.string(),
        // How the latest restore from this checkpoint ended.
        lastRestore: v.optional(vLastRestore),
        // The prompt's own message row: what the web names a checkpoint by.
        messageId: v.string(),
        // The latest dry run asked for from this checkpoint: its list is the call's output until acknowledged or cleared, so a revoke or a delete clears that call too.
        planCallId: v.optional(v.id("deviceCalls")),
        sessionId: v.id("acpSessions"),
        state: v.union(v.literal("ready"), v.literal("expired"), v.literal("restored")),
        threadId: v.id("threads"),
        turnId: v.string(),
        // The blocks of this turn's diff that are undone, by fingerprint (a hash of a path and a block: neither can be read from it).
        undoneBlocks: v.optional(v.array(v.string())),
        userId: v.string(),
        worktreeId: v.optional(v.string()),
    })
        .shardBy("userId")
        .index("by_checkpointId", ["checkpointId"])
        .index("by_threadId_messageId", ["threadId", "messageId"])
        .index("by_deviceId", ["deviceId"])
        .index("by_sessionId", ["sessionId"])
        .index("by_userId", ["userId"])
        .index("by_capturedAt", ["capturedAt"]),

    // The ledger of the gateway tokens a host session was given (`acp/lib/gateway-token.ts`): one row per token minted. A row counts against the
    // member's credits in ITS organization until `heldUntil`, by what the token can still cost (`holdOf`), so the tokens of one member together never
    // hold more than their credits there. Never the token itself: only its SHA-256, the same hash the gateway stores. On the owner's shard, so one
    // member's mints are serialised.
    acpGatewayTokens: defineTable({
        // The budget given, in microdollars (the gateway's unit).
        budget: v.number(),
        createdAt: v.number(),
        // The session's device: a computer, or the server a session runs on.
        deviceId: v.id("devices"),
        expiresAt: v.number(),
        // Until when the row can still count against the member's credits: a live token's expiry plus the settle window (a call it started
        // reports its cost after it ends); once the gateway has been told to refuse a revoked token, that moment plus the window; at once for
        // a token that was never given to anyone.
        heldUntil: v.number(),
        // The desktop's id for the session (`acpSessions.hostSessionId`).
        hostSessionId: v.string(),
        // The token's SHA-256 hex digest; the gateway revokes by it.
        keyHash: v.string(),
        organizationId: v.string(),
        // The credits the backend has deducted for this token's own calls (the gateway's usage reports carry the token's reference): what of the token's
        // settled spend is already in the member's `usedCredits`. Unset until its first report.
        reportedCredits: v.optional(v.number()),
        revokedAt: v.optional(v.number()),
        // Set while the gateway still owes a revoke: when that was queued last. The queued job clears it; the shard sweep queues the job again for a
        // row that still has it (the queue gives up after three deliveries), and the budget stays held until the gateway has been told.
        revokePendingSince: v.optional(v.number()),
        // `pending` until the gateway has stored the token.
        state: vGatewayTokenState,
        threadId: v.id("threads"),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId_heldUntil", ["userId", "heldUntil"])
        .index("by_userId_hostSessionId", ["userId", "hostSessionId"])
        .index("by_deviceId", ["deviceId"])
        .index("by_expiresAt", ["expiresAt"])
        .index("by_revokePendingSince", ["revokePendingSince"]),

    // The branch that carries a chat's uncommitted work to another computer (`acp/handoff.ts`), one row per confirmed handoff. Ids, counts, a state and a
    // fixed reason only: never a path, a file name, an address or a commit id. `repoKey` and `seal` are hashes under the account's own key
    // (`lib/encryption.ts#accountRepoKey`), which stand for the repository and for the commit that was pushed. On the owner's shard.
    acpHandoffWork: defineTable({
        branch: v.string().max(100),
        // The capture's call.
        callId: v.string().max(128),
        commitsAhead: v.optional(v.number()),
        createdAt: v.number(),
        // The latest delete's call, how it was refused, and the time past which one that never answered no longer counts as under way.
        deleteCallId: v.optional(v.string().max(128)),
        deleteReason: v.optional(vHandoffReason),
        deletingUntil: v.optional(v.number()),
        // When the other computer's agent opened in the worktree made from the work. Unset: that worktree was never made.
        fetchedAt: v.optional(v.number()),
        fileCount: v.optional(v.number()),
        handoffId: v.string().max(8),
        // Nobody heard how the push ended: the branch may be on the remote, and the computer that pushed keeps a note of its commit.
        maybeOnRemote: v.optional(v.boolean()),
        // The organization that caps the chat, as the click resolved it: the switch has no caller to ask.
        organizationId: v.optional(v.string().max(128)),
        reason: v.optional(vHandoffReason),
        repoKey: v.string().max(32),
        requestId: v.string().max(128),
        // Set once the branch is on the remote.
        seal: v.optional(v.string().max(32)),
        sessionId: v.id("acpSessions"),
        sourceDeviceId: v.id("devices"),
        sourceFolderId: v.string().max(128),
        state: vHandoffState,
        targetAgentKey: v.string().max(128),
        targetDeviceId: v.id("devices"),
        targetFolderId: v.string().max(128),
        threadId: v.id("threads"),
        updatedAt: v.number(),
        userId: v.string(),
        // The worktree the chat gets on the other computer: a new one for each handoff.
        worktreeId: v.string().max(8),
    })
        .shardBy("userId")
        .index("by_threadId", ["threadId"])
        .index("by_userId", ["userId"]),

    // One coding-agent session on a paired device (`acp/`): the thread it runs
    // in, which agent and folder (labels only; the folder's path never leaves the desktop) and
    // what it reported at the handshake. `hostSessionId` is the desktop's own id
    // for the session, which makes `session_open` idempotent on redelivery.
    acpSessions: defineTable({
        agentKey: v.string(),
        agentLabel: v.string(),
        // What the agent reported about itself outside its turns: context use and cost, and the slash commands it advertises
        // (`availableCommands`, replaced whole). Unset until it reports.
        agentState: v.optional(vAcpAgentState),
        // The `at` of the newest report applied to `agentState`; an older report is dropped.
        agentStateAt: v.optional(v.number()),
        // The desktop's sequence number of the newest report applied to `agentState`. Unset until a report carries one.
        agentStateSeq: v.optional(v.number()),
        // When the computer was told to end this session's agent because the chat was in the trash (`acp/lib/session-over.ts`): restored, it stays ended.
        agentStoppedAt: v.optional(v.number()),
        // An agent started the chat, not the person: each session of it opens in the mode in which its agent asks them, or not at all.
        asks: v.optional(v.literal(true)),
        // A session opened as a fork waits for the agent's first `session_open` (which says whether it forked): no turn is taken until it
        // arrives, so the fallback summary of a fork that did not fork lands before the first prompt. Cleared by that open.
        awaitingForkResult: v.optional(v.boolean()),
        capabilities: v.optional(vCapabilityReport),
        // The files this chat's turns changed in the folder itself, newest first, as short hashes of their paths, and when the latest did
        // (`acp/lib/file-overlap.ts`): another chat's turn is compared with them. Apart from it for the index: only a session with a change carries it.
        // Unset on a session in a worktree. `fileOverlaps` names the other chats that changed the same files, shown until `until`; a warning past that stays
        // on the row until this session next records a change. Neither is in the data export.
        changedAt: v.optional(v.number()),
        changedFiles: v.optional(v.array(v.object({ at: v.number(), hash: v.string().max(16) }))),
        // The agent's plan and last terminal commands at the end of the latest turn (`acp/lib/work-checkpoint.ts`). Dropped when a turn begins
        // and written only when that turn ends (its `turn_end`, or a Stop from here), so it is never older than the thread's last turn. Not a
        // file checkpoint (`acpCheckpoints`).
        checkpoint: v.optional(vAcpWorkCheckpoint),
        // The account guidance the agent holds (`acp/lib/host-context-send.ts`): a stamp and a digest, never text. `contextDigest` is the SHA-256 of
        // what the agent was last handed and is set only at the first agent event of a turn that carried it (`ingest.ts`), never at `turn_start`,
        // so a send that failed before the agent saw it records nothing. `contextStamp` is what the set was read under, `contextSentAt` when it
        // was handed over, `contextCheckedAt` when the stamp was last confirmed, also by a compose that found nothing new to send.
        // Unset on a new session. Left out of the export, as `availableCommands` is.
        contextCheckedAt: v.optional(v.number()),
        contextDigest: v.optional(v.string()),
        contextSentAt: v.optional(v.number()),
        contextStamp: v.optional(v.string()),
        createdAt: v.number(),
        deviceId: v.id("devices"),
        // The chats one send started together, each with an agent of its own (`acp/fan-out.ts`): the same random id on each. Every later session of such a chat
        // keeps it, and each of them runs in a worktree or not at all. Unset on every other session.
        fanOutId: v.optional(v.string()),
        fileOverlaps: v.optional(v.array(v.object({ files: v.array(v.string().max(1024)), threadId: v.id("threads"), until: v.number() }))),
        folderId: v.string(),
        folderLabel: v.string(),
        // When a failed fork's fallback (divider, summary, link taken back) was handled: a report sent again later adds nothing.
        forkFallbackAt: v.optional(v.number()),
        // The chat this session is a fork of, while its agent has yet to say whether it forked: the source's turns wait on it, and
        // `by_forkSourceThreadId` finds those forks without reading every fork the chat ever had (`acp/lib/undecided-fork.ts`).
        // Removed when the fork is decided or its session ends; unlike `awaitingForkResult`, which stays to keep a restored chat from waiting.
        // The one exception: a fork trashed after its computer claimed its `acp_start` keeps the mark until that start lapses (`endSessionRow`,
        // `forkStartStillLive`), because the computer can still fork the source session.
        forkSourceThreadId: v.optional(v.id("threads")),
        // When a prompt sent from the app carried the handoff this session was opened for (`acp/lib/send-turn.ts`). A prompt typed
        // in the computer's own window is a turn too but carries none, so a turn alone does not show the agent got it. Unset: not yet.
        handoffSentAt: v.optional(v.number()),
        hostSessionId: v.string(),
        // An imported session (S6) takes its transcript from the host a turn at a time: `importedTurns` is how many the backend
        // holds, `importState` whether the host has sent the end. Unset on a session that ran here.
        importedTurns: v.optional(v.number()),
        importState: v.optional(v.union(v.literal("importing"), v.literal("done"))),
        lastEventAt: v.optional(v.number()),
        // The owner asked for this chat to continue when its usage limit resets (`acp/usage-limit-continue.ts`). Removed by the job,
        // a cancel, the next turn and a switch.
        limitContinue: v.optional(vLimitContinue),
        // The model the person chose before the agent ran (`acp/lib/start-model.ts`): every later session of the agent in this chat is started on the one it was
        // on last. Unset: the agent's own choice.
        model: v.optional(vStartModel),
        // A move of the chat into a worktree of its own is under way, or ended without a switch (`acp/lib/move-marker.ts`). Written on the newest session in
        // the transaction that queues the `acp_move`; the switch itself ends this row, so the marker goes with it. Only the owner's chat has one.
        move: v.optional(vMoveMarker),
        // What the marker above is for, when it is not a move: the chat goes to another computer with its work (`acp/handoff.ts`). It holds the chat the same
        // way, and how it goes is told by its own row (`acpHandoffWork`). Written and cleared with the marker.
        moveKind: v.optional(v.literal("handoff")),
        // The divider a move wrote for the chat and the worktree it made, on the session the move opened: a session that never opens turns the divider
        // into the "could not move" note and the chat goes on in the project folder (`acp/lib/move-end.ts#settleFailedMove`). Unset on every other session.
        moveNoteId: v.optional(v.string()),
        // The latest dry run's call on this session: its list of paths is that call's output until acknowledged or cleared, so a new plan, a removed
        // computer and a deleted chat blank it (`acp/lib/move-plan.ts`).
        movePlanCallId: v.optional(v.id("deviceCalls")),
        nativeSessionId: v.optional(v.string()),
        // The session ended while it was still `starting`: its start was refused, failed or lapsed, or the computer closed it, before its agent ever opened
        // (`acp/lib/calls.ts#endStartingSession`). The chat can go on: the next message opens a fresh session for the same agent, computer and folder
        // (`acp/lib/session-reopen.ts`). Unset on a session that opened: `stoppedBy` alone lets one of those go on.
        openFailed: v.optional(v.boolean()),
        // How the agent answered the last change of one of its options made from the app (`acp_set_config`). Unset until one was made.
        optionResult: v.optional(vAcpOptionResult),
        // A prompt nobody typed reached this session or one it took over from (`acp/lib/origin.ts`): its agent asks about every call to
        // a server of the person's, one that only reads included. Goes with the taint: a `/clear` ends it.
        originPrompted: v.optional(v.literal(true)),
        // The dev server the computer shares with its owner's other devices (`acp/lib/preview.ts`), only while it does: its port, the computer's and the
        // relay's random names for the share, when it began and when the computer was last heard of. Never an address, a path or a title.
        preview: v.optional(vPreviewShare),
        // When the share ends at the latest. Apart from it for the index: only a session that shares carries it.
        previewUntil: v.optional(v.number()),
        // Marks a session that never opened for a reopen that runs in the folder itself, not in this row's worktree: the reopened session asks for none, and
        // every later session of the thread follows it. Written only by a later change that moves a thread; unset: the reopen goes where any later session would.
        reopenInFolder: v.optional(v.boolean()),
        // The session was opened from an agent session saved earlier or forked from one (`acp_start` with a saved or forked id): the
        // computer cannot know what that context holds, so it allows the session's requests only in its own window. Unset: a fresh one, or `resumed`.
        restored: v.optional(v.boolean()),
        // Files were put back from a checkpoint and the agent has not been told yet: the next prompt sent from the app carries the one fixed notice
        // (`acp/lib/restore-notice.ts`), and the turn's `turn_start` clears this (`carriesRestoreNotice`). Set by a restore that ended `restored` or
        // `partly_restored`; a restore cannot end while a turn is live, so no turn is in flight when it is set.
        restoreNoticePending: v.optional(v.boolean()),
        // The app stopped and the chat goes on in the agent session Neore itself had open (`acp_start` with `resumed`): its requests may be allowed from another
        // device, with a word that Neore does not know everything it read. Only for a computer whose core knows the key; never beside `restored`.
        resumed: v.optional(v.boolean()),
        // The person kept another chat of this one's run (`acp/keep-one.ts`): how giving this one up stands, on the session it ended.
        retire: v.optional(vRetireMarker),
        // What the agent asks the person for (`acp/secret-requests.ts`): labels and where each value goes, never a value. Gone once it is answered.
        secretRequest: v.optional(vHostSecretRequest),
        // Its start was made for something nobody typed (`acp/lib/origin.ts`): how that start ends says nothing of the chat to the person's own next message.
        startedForOrigin: v.optional(v.literal(true)),
        // Why the session never opened, when the computer reported a code (`start_failed`); unset otherwise. Never the agent's own words.
        startFailure: v.optional(vStartFailure),
        // A caller whose message waited for that start was told why it failed (`acp/key-chats.ts`): the next message starts the agent again.
        startFailureTold: v.optional(v.literal(true)),
        status: vAcpSessionStatus,
        // A session that had opened and ended for want of the app, not by a person's wish: the app on the computer stopped, or the agent did not answer a
        // Stop (`acp/ingest.ts#closeSession`, the reason the computer's close names). The chat goes on: the next message opens a new session for the same
        // agent, computer, folder and worktree (`acp/lib/session-resume.ts`). Unset on every other ending, which stays ended.
        stoppedBy: v.optional(vStoppedBy),
        // The untrusted content the agent was handed when it took over (`agent/thread-summary-taint.ts`), signed onto every
        // prompt it is sent. Unset: it was handed none.
        taintedBy: v.optional(v.array(vDeviceTaintSource)),
        // Which sources `taintedBy` could name when the session was opened (`TAINT_VERSION`). Absent on rows from before it was kept.
        taintVersion: v.optional(v.number()),
        threadId: v.id("threads"),
        updatedAt: v.number(),
        userId: v.string(),
        // Its agent works without the project's own settings, as its computer said when it opened: the chat says so.
        withoutProject: v.optional(v.literal(true)),
        // The thread's own git worktree on the computer, when the session was started to run in one. `worktreeId` is eight hex digits of the thread's
        // id and is carried by every session of the thread (`acp/lib/worktree.ts`); `worktreeBranch` is the branch the computer reported (at most 100
        // characters, validated); `worktreeState` and `worktreeReason` (a fixed phrase, only while `failed`) say where it stands. Never a path, a commit
        // or git's own words.
        worktreeBranch: v.optional(v.string()),
        worktreeId: v.optional(v.string()),
        worktreeReason: v.optional(v.string()),
        worktreeState: v.optional(vWorktreeState),
    })
        .shardBy("userId")
        .index("by_threadId", ["threadId"])
        // The forks of a chat that are still waiting for their agent's report: only those rows carry the field.
        .index("by_forkSourceThreadId", ["forkSourceThreadId"])
        .index("by_userId_status", ["userId", "status"])
        // The chats of one send to several agents (`acp/fan-out.ts`).
        .index("by_userId_fanOutId", ["userId", "fanOutId"])
        // The sessions of one person that share a dev server now (`acp/preview.ts`).
        .index("by_userId_previewUntil", ["userId", "previewUntil"])
        // The sessions of one person that changed a file lately (`acp/lib/file-overlap.ts`).
        .index("by_userId_changedAt", ["userId", "changedAt"])
        // Also serves "every session of a device" (a revoke reads the prefix).
        .index("by_deviceId_hostSessionId", ["deviceId", "hostSessionId"])
        // The sessions of one worktree on one computer, by the id the computer names (`acp/worktree-state.ts`): only rows that carry a worktree.
        .index("by_deviceId_worktreeId", ["deviceId", "worktreeId"])
        // One thread per agent session (S6): an import finds a session that already exists, imported or run here.
        .index("by_userId_agentKey_nativeSessionId", ["userId", "agentKey", "nativeSessionId"]),

    actionCache: defineTable({
        expiresAt: v.number(),
        key: v.string(),
        name: v.string(),
        value: v.any(),
    })
        .index("by_key", ["key"])
        .index("by_name", ["name"])
        .index("by_expiresAt", ["expiresAt"])
        .global(),

    // One sign-in of a coding agent on a paired computer, started from another device (`devices/auth.ts`). A mirror for the clients: the state,
    // the method's name and a fixed reason. The link and the agent's words beside it are in the row ONLY while it waits (`link`, `message`), cleared
    // on every end (`devices/lib/auth-end.ts`, the reaper, a revoke, an erasure) and never written to `deviceCalls`, a log or an audit row.
    // Not in `AUDIT_TABLES`. A row is deleted a week after it started.
    agentSignIns: defineTable({
        agentKey: v.string().max(128),
        // The desktop's own id for the attempt; "" until the start's answer names it.
        attemptId: v.string().max(128),
        // The start call, so its answer finds the row before the attempt has an id.
        callId: v.id("deviceCalls"),
        deadline: v.number(),
        deviceId: v.id("devices"),
        // A fixed word for why it ended, never text of the agent's.
        error: v.optional(v.string().max(40)),
        // The `https` address the person opens, and the agent's own capped words beside it. Only while `state` is `waiting`.
        link: v.optional(v.string().max(2048)),
        message: v.optional(v.string().max(400)),
        methodName: v.string().max(80),
        revision: v.number(),
        startedAt: v.number(),
        state: vAttemptState,
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_deviceId_agentKey", ["deviceId", "agentKey"])
        .index("by_state_deadline", ["state", "deadline"])
        .index("by_startedAt", ["startedAt"])
        .index("by_userId", ["userId"]),

    // What a coding agent used on one day with one model on one of the person's own computers, in Neore or outside it (`agent-usage/`). Counted
    // on the computer from the agent's own logs and posted by it, only while its owner has that on there. Numbers and names of a closed form: never
    // text, a path or an id of a log. No credit, limit or quota reads it. Kept as long as `usageDaily`.
    agentUsageDaily: defineTable({
        ...usageRowFields,
        // The person's calendar day, YYYY-MM-DD.
        date: v.string(),
        deviceId: v.id("devices"),
        // When the computer signed the post the row came in: what a switch-off deletes is told from what comes after it by this.
        issuedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        // The usage page, the export and the erasure.
        .index("by_user_date", ["userId", "date"])
        // One computer on the page, and the day a post replaces.
        .index("by_user_device_date", ["userId", "deviceId", "date"])
        // What a computer sent up to its switch-off.
        .index("by_user_device_issued", ["userId", "deviceId", "issuedAt"])
        // The same of one agent, up to when that was taken off.
        .index("by_user_device_agent_issued", ["userId", "deviceId", "agent", "issuedAt"])
        // The retention sweep (`gdpr/retention.ts`), which serves a whole shard.
        .index("by_date", ["date"]),

    aiUserPreferences: defineTable({
        // Opt-in quick check that approves low-risk `ask` tool calls (chat/lib/low-risk-approval.ts). Absent = off.
        // Server-written only (`chat_tool_permissions.setAutoApproveLowRisk`); `auth/fields.ts` deliberately omits it.
        autoApproveLowRisk: v.optional(v.boolean()),
        autoDetectComplexity: v.optional(v.boolean()),
        autoMediaEnrichment: v.optional(v.boolean()),
        // How the agent's browser clicks: "page" (absent, the default) checks and clicks in the page; "pointer" clicks for real
        // except a purchase or an approved click; "all" clicks for real after a check. Server-written (`chat_functions.setBrowserClickMode`).
        browserClickMode: v.optional(v.union(v.literal("page"), v.literal("pointer"), v.literal("all"))),
        browserSettings: v.optional(
            v.object({ domainAllowlist: v.optional(v.array(v.string())), domainBlocklist: v.optional(v.array(v.string())), enabled: v.optional(v.boolean()) }),
        ),
        // Who a coding-agent pull request's commits are made as: the agent (absent, the default) or the person who
        // started the run, with the agent as co-author. Server-written only (`coding_agents.functions.setCodingAgentCommitIdentity`).
        codingAgentCommitIdentity: v.optional(v.union(v.literal("agent"), v.literal("user"))),
        // The audit outbox of those grants and withdrawals, written in the same patch as the change itself (so a rolled-back
        // change leaves no entry) and published to `documentHistory` afterwards, once per entry (`publishSetupApprovalAudit`).
        codingAgentSetupApprovalAudit: v.optional(
            v.array(
                v.object({
                    action: v.union(v.literal("grant"), v.literal("withdraw")),
                    at: v.number(),
                    id: v.string(),
                    published: v.optional(v.boolean()),
                    repoUrl: v.string(),
                    setupSha: v.string(),
                }),
            ),
        ),
        // The `.neore/setup` runs the user approved in a coding-agent sandbox: the repository (clone form) and the checkout's
        // commit id (`git rev-parse HEAD`, named `setupSha`), oldest first, capped (`coding_agents.functions.approveRepoSetup`). Server-written only.
        codingAgentSetupApprovals: v.optional(v.array(v.object({ approvedAt: v.number(), repoUrl: v.string(), setupSha: v.string() }))),
        customAIProviders: v.optional(v.any()),
        customization: v.optional(v.any()),
        customModels: v.optional(v.any()),
        defaultModels: v.optional(v.any()),
        enableDatasource: v.optional(v.boolean()),
        enableKnowledge: v.optional(v.boolean()),
        enablePlanner: v.optional(v.boolean()),
        generalProviders: v.optional(v.any()),
        // Servers whose tools the quick check may judge (chat/lib/low-risk-trust.ts): an MCP server by name AND url, a connector by slug.
        // Absent = none, bounded by `MAX_TRUSTED_SERVERS`. Server-written only (`chat_tool_permissions.setLowRiskTrustedServer`); `auth/fields.ts` omits it.
        lowRiskTrustedServers: v.optional(v.array(v.string())),
        /**
         * Header values the agent obtained with `requestSecret` for one of `mcpServers`, encrypted
         * (`lib/encryption.ts`, `mcp-headers`) and bound to the server's name AND url. Apart from
         * `mcpServers[].headers` on purpose: that list is plaintext the Settings page shows and writes back,
         * and the audit history snapshots it; this column is server-only, left out of the client view
         * (`redactPreferences`) and read only where a run builds its servers (`getMCPServersQuery`).
         */
        mcpSecretHeaders: v.optional(v.array(v.object({ encryptedValue: v.string(), header: v.string(), server: v.string(), url: v.string() }))),
        mcpServers: v.optional(
            v.array(
                v.object({
                    enabled: v.boolean(),
                    headers: v.optional(v.array(v.object({ key: v.string(), value: v.string() }))),
                    icon: v.optional(v.string()),
                    name: v.string(),
                    protocol: v.union(v.literal("sse"), v.literal("http")),
                    url: v.string(),
                }),
            ),
        ),
        messengerKeys: v.optional(v.any()),
        modelFilterRules: v.optional(
            v.object({
                allowedModels: v.optional(v.array(v.string())),
                allowedProviders: v.optional(v.array(v.string())),
                allowedRegions: v.optional(v.array(v.string())),
                blockedCreators: v.optional(v.array(v.string())),
                blockedModels: v.optional(v.array(v.string())),
                blockedProviders: v.optional(v.array(v.string())),
                blockedRegions: v.optional(v.array(v.string())),
                denyDataCollection: v.optional(v.boolean()),
                requireZDR: v.optional(v.boolean()),
            }),
        ),
        modelOverrides: v.optional(v.any()),
        // The person paused everything of theirs (`chat/pause-scope.ts`). Server-written only: `auth/fields.ts` omits it.
        pausedAllAt: v.optional(v.number()),
        // When a pause of everything, or of a bot, last ended (`chat/pause-release.ts#notePauseEnded`).
        pauseEndedAt: v.optional(v.number()),
        providerApiKeys: v.optional(v.any()),
        // A release of paused work went on to a queued job and has not finished (`chat/pause-release.ts`).
        releasePendingAt: v.optional(v.number()),
        searchIncludeSourcesByDefault: v.optional(v.boolean()),
        searchProvider: v.optional(v.string()),
        selectedModel: v.optional(v.string()),
        /**
         * The person's sensitive terms (`chat/lib/sensitive-terms.ts`): one ciphertext (`lib/encryption.ts`, `sensitive-terms`) of a
         * JSON list. Server-only, like `mcpSecretHeaders`: `redactPreferences` removes it from every client view and the audit
         * history leaves it out. A chat run reads it where it builds the model's input (`chat/sensitive-terms-store.ts`).
         */
        sensitiveTermsEncrypted: v.optional(v.string()),
        // Mask the person's sensitive terms in image and video prompts too (`chat/sensitive-terms-store.ts`). Absent = off.
        sensitiveTermsInMedia: v.optional(v.boolean()),
        showTimestamps: v.optional(v.boolean()),
        // Per-tool permission overrides, keyed as chat/lib/tool-permissions.ts says; a tool of an added server also by its
        // address for an allow (chat/lib/mcp-tool-key.ts). Absent key = the tool's default mode.
        // Time-boxed allows: permission key -> the epoch ms it lapses (chat/lib/tool-permission-grants.ts).
        // Server-written only; `auth/fields.ts` deliberately omits it, so no client input can set one.
        toolPermissionGrants: v.optional(v.record(v.string(), v.number())),
        toolPermissions: v.optional(v.record(v.string(), v.union(v.literal("auto"), v.literal("ask"), v.literal("off")))),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId", ["userId"])
        .triggers((t) => auditTriggersFor(t, "aiUserPreferences", AUDIT_TABLES["aiUserPreferences"]!)),

    /**
     * `@better-auth/api-key`'s table. Declared here for the same reason every
     * other better-auth table is: `src/server.ts` does not run `ensureMigrated`,
     * so nothing else creates it.
     *
     * It was simply missing — the `apiKey()` plugin is enabled in `auth.ts`, but
     * no table backed it, so every API-key route would have died on
     * `no such table: apikey`. Column names, types and the three indexed fields
     * are the plugin's own (`apiKeySchema` in `@better-auth/api-key`); `date`
     * fields are numbers because the Lunora adapter sets `supportsDates: false`.
     */
    apikey: defineTable({
        configId: v.string(),
        createdAt: v.number(),
        enabled: v.optional(v.boolean()),
        expiresAt: v.optional(v.number()),
        key: v.string(),
        lastRefillAt: v.optional(v.number()),
        lastRequest: v.optional(v.number()),
        metadata: v.optional(v.string()),
        name: v.optional(v.string()),
        permissions: v.optional(v.string()),
        prefix: v.optional(v.string()),
        rateLimitEnabled: v.optional(v.boolean()),
        rateLimitMax: v.optional(v.number()),
        rateLimitTimeWindow: v.optional(v.number()),
        referenceId: v.string(),
        refillAmount: v.optional(v.number()),
        refillInterval: v.optional(v.number()),
        remaining: v.optional(v.number()),
        requestCount: v.optional(v.number()),
        start: v.optional(v.string()),
        updatedAt: v.number(),
    })
        .externallyManaged()
        .global()
        .index("configId", ["configId"])
        .index("key", ["key"])
        .index("referenceId", ["referenceId"]),

    /**
     * An archived chat on its way to deletion, or kept from it (`chat/archive-retention.ts`). At most one row a chat, on its owner's shard.
     * `announced`: the notice that says it will go was written, in the same transaction as this row; it may be deleted a week after
     * `noticeAt`, if every rule still says so. No row, no deletion. `kept`: the person said keep, and nothing deletes it until they take
     * that back. The row holds no title, and goes with the chat.
     */
    archivedChatRetention: defineTable({
        // When a sweep last handed the chat to a delete job: the ones tried longest ago go first, so one that keeps failing holds up no other.
        deleteTriedAt: v.optional(v.number()),
        noticeAt: v.optional(v.number()),
        notificationId: v.optional(v.id("notifications")),
        // Since when the chat was archived and untouched when it was announced: any other value now voids the notice.
        quietSince: v.optional(v.number()),
        state: v.union(v.literal("announced"), v.literal("kept")),
        threadId: v.id("threads"),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_threadId", ["threadId"])
        .index("by_user_state_noticeAt", ["userId", "state", "noticeAt"]),

    auditLog: defineTable({
        action: v.string(),
        adminEmail: v.string(),
        adminId: v.string(),
        details: v.optional(v.string()),
        ipAddress: v.optional(v.string()),
        targetUserEmail: v.optional(v.string()),
        targetUserId: v.optional(v.string()),
        timestamp: v.number(),
    })
        .global()
        .index("adminId", ["adminId"])
        .index("targetUserId", ["targetUserId"])
        .index("action", ["action"])
        .index("timestamp", ["timestamp"]),

    // A reference whose account was erased. A late Creem event for it must not recreate a payment row. The id is kept
    // only so that refusal can be made; it names no one once the account row is gone.
    billingErasures: defineTable({
        erasedAt: v.number(),
        referenceId: v.string(),
    })
        // Not `.global()`: the tombstone lives on the root shard with the payment rows it guards, so one mutation
        // writes both or neither.
        .index("by_referenceId", ["referenceId"]),

    /**
     * A cancellation or withdrawal sent from the public forms (`billing/declarations.ts`). It holds what the person typed and no account id:
     * the form proves no identity. Kept six calendar years, then swept.
     */
    contractDeclarations: defineTable({
        contract: v.string(),
        createdAt: v.number(),
        email: v.string(),
        endDate: v.optional(v.string()),
        kind: vDeclarationKind,
        locale: v.string(),
        name: v.string(),
        reason: v.optional(v.string()),
        reference: v.string(),
    })
        // `.global()`: written from whatever shard the sender is on, and swept as one list.
        .global()
        .index("by_email_createdAt", ["email", "createdAt"])
        .index("by_createdAt", ["createdAt"]),

    /**
     * Who created each bot, kept for as long as the bot id can appear on a memory. A global table: a memory is written on
     * the shard of the person it belongs to, and a shared chat's bot lives on its owner's shard, so the write cannot read
     * the bot row there. Written by `createBot`; a row outlives its bot (a deleted bot still names its owner) and is
     * erased with its owner (`bots/gdpr.ts`). `deletedAt` is set by `deleteBot`, so the memory list can tell a shared bot
     * that is gone from one that is still live; a deleted bot's row is removed 90 days later (`bots/owner.ts`,
     * `BOT_OWNER_TOMBSTONE_TTL_MS`), so the table holds live bots and recent deletions only. Bots created before this
     * table have no row.
     */
    botOwners: defineTable({
        botId: v.id("bots"),
        createdAt: v.number(),
        deletedAt: v.optional(v.number()),
        ownerId: v.string(),
    })
        .global()
        .index("by_botId", ["botId"])
        .index("by_ownerId", ["ownerId"]),

    /**
     * A persistent teammate: a named persona (instructions + model) the user
     * chats with and schedules routines for. Its threads, routines, memories and
     * computer carry `botId`; deleting the bot unlinks nothing, so anything still
     * pointing at it falls back to the plain assistant (`bots/functions.ts`).
     */
    bots: defineTable({
        /**
         * When a run in a chat that did not hold only its owner's words first used the bot's computer (`bots/computers.ts#noteBotComputerUse`):
         * every chat with the bot shares that computer, so whatever such a run saved there may be read back in any of them. Never cleared.
         */
        computerByOthersAt: v.optional(v.number()),
        computerEnabled: v.boolean(),
        createdAt: v.number(),
        description: v.optional(v.string()),
        // A new chat with the bot starts in this project when its owner can still read it (`chat/functions.ts#createThread`).
        homeProjectId: v.optional(v.id("projects")),
        instructions: v.string(),
        // Set when a sign-in not the owner's own (an admin acting as them, an extension's grant) wrote the name or instructions (both reach the system prompt), and kept:
        // they are not the owner's words, so a run as this bot gets no saved login (`vault/site-login-turn.ts`).
        instructionsByImpersonator: v.optional(v.literal(true)),
        model: v.string(),
        name: v.string(),
        // The person paused the bot: nothing new starts for it (`chat/lib/pause-scope.ts`).
        pausedAt: v.optional(v.number()),
        // The mode a new chat with this bot starts in (`chat/lib/thread-permission-mode.ts`); absent = the default. A run
        // nobody watches takes it only when it asks more (`unattendedMode` in `chat/lib/tool-permissions.ts`).
        permissionMode: v.optional(v.union(v.literal("supervised"), v.literal("auto"), v.literal("full"))),
        // Which skills the bot's runs list and may invoke (`bots/skill-selection.ts`); absent = the user's enabled skills.
        skillSelection: v.optional(
            v.object({
                exclude: v.array(v.id("skills")),
                include: v.array(v.id("skills")),
                mode: v.union(v.literal("shared"), v.literal("only")),
            }),
        ),
        // Which tools the bot's runs keep (`bots/tool-selection.ts`); absent = every tool. It only removes tools.
        toolSelection: v.optional(v.object({ allow: v.optional(v.array(v.string())), exclude: v.array(v.string()) })),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId", ["userId"]),

    browserActions: defineTable({
        // `login`: a saved-login fill (`chat/tools/site-login-node.ts`). Its row names the site, never the username or password.
        action: v.union(
            v.literal("navigate"),
            v.literal("screenshot"),
            v.literal("click"),
            v.literal("type"),
            v.literal("extract"),
            v.literal("scroll"),
            v.literal("login"),
        ),
        /**
         * A person in control of the browser did this: the session's `owner`, or a `collaborator` they shared the chat
         * with; absent: the agent. A kind, never a user id: a collaborator's id here would outlive their account.
         */
        actor: v.optional(v.union(v.literal("collaborator"), v.literal("owner"))),
        durationMs: v.optional(v.number()),
        errorMessage: v.optional(v.string()),
        sessionId: v.id("browserSessions"),
        success: v.number(),
        target: v.optional(v.string()),
        timestamp: v.number(),
        value: v.optional(v.string()),
    }).index("by_sessionId_timestamp", ["sessionId", "timestamp"]),

    browserExtensions: defineTable({
        browserInfo: v.optional(v.string()),
        capabilities: v.optional(v.array(v.string())),
        extensionId: v.string(),
        extensionVersion: v.optional(v.string()),
        lastSeenAt: v.optional(v.number()),
        pairedAt: v.optional(v.number()),
        pairingCode: v.optional(v.string()),
        status: v.union(v.literal("pending"), v.literal("paired"), v.literal("revoked")),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId_status", ["userId", "status"])
        .index("by_pairingCode", ["pairingCode"])
        .index("by_extensionId", ["extensionId"]),

    /**
     * A site whose check (a human verification, a sign-in the agent cannot pass) the person was asked to clear during
     * one reply (`run`: the reply key, `ToolCtx.replyKey`, the reply's first stream; the prompt, then the thread, for a
     * run that sets none): asked at most once per site per reply (`browser/human-check.ts`).
     */
    browserHumanChecks: defineTable({
        askedAt: v.number(),
        /** The check was found only in the page's text: a later read too long to read cannot show it gone. */
        inText: v.optional(v.boolean()),
        /** The agent said a person is needed (`needs_person`, e.g. a sign-in wall) rather than a check being detected. */
        reported: v.optional(v.boolean()),
        /**
         * The person's answer on the card (`browser/human-check-card.ts#resolveHumanCheck`): `done` (cleared it), `declined`
         * (will not; the agent is told so and asks nobody about the site again in that reply). Set once, never changed.
         */
        resolution: v.optional(v.union(v.literal("declined"), v.literal("done"))),
        resolvedAt: v.optional(v.number()),
        run: v.string(),
        /** The page's host, `""` when it had no readable URL. */
        site: v.string(),
        threadId: v.id("threads"),
        /** The thread's owner, whose shard holds the row, whoever's turn asked. */
        userId: v.string(),
        /** The agent waited for the answer once (`wait_for_person`): a second wait on the ask returns at once. */
        waitedAt: v.optional(v.number()),
    })
        .shardBy("userId")
        // Unique: two actions of one reply that claim the same site at once insert one row, so the person is asked once.
        .index("by_threadId_site_run", ["threadId", "site", "run"], { unique: true })
        // An earlier reply's recent ask, for the first look after a hand back (`browser/human-check.ts#afterHandBack`).
        .index("by_threadId_site_askedAt", ["threadId", "site", "askedAt"])
        // The run's latest ask on any site, which the agent's `wait_for_person` waits on.
        .index("by_threadId_run_askedAt", ["threadId", "run", "askedAt"])
        .index("by_userId", ["userId"]),

    browserSessions: defineTable({
        completedAt: v.optional(v.number()),
        connectUrl: v.optional(v.string()),
        /**
         * A person drives the browser (`browser/live-view.ts#takeControl`): the agent's actions are refused while
         * `until` is ahead. `by` is an opaque holder (`browser/live-view.ts#controlHolder`, a keyed hash of the session
         * and the person), never a user id: a collaborator's id here would outlive their account. Kept after it ends,
         * until an agent action has looked at the page the person left (told that they drove).
         * `ended`: how the person gave it back (`browser_closed`: the renderer closed or replaced the browser they drove);
         * absent once `until` passed is the idle timeout.
         */
        control: v.optional(
            v.object({
                by: v.string(),
                /** New on every claim and renewal: a failed claim drops the lease only while it is still this one. */
                claim: v.string(),
                ended: v.optional(v.union(v.literal("browser_closed"), v.literal("handed_back"), v.literal("left"))),
                /** A page the person asked for loads until then: the lease lasts at least as long. */
                navigatingUntil: v.optional(v.number()),
                /**
                 * A renewal's mint is still running: the claim it replaces, which the view holding it keeps using until the
                 * renewal settles (then it goes) or fails (then it is `claim` again).
                 */
                renewing: v.optional(v.string()),
                /** The view under `renewing` closed (handed back or left) while the renewal mints: a failed renewal ends the lease so. */
                renewingEnded: v.optional(v.union(v.literal("handed_back"), v.literal("left"))),
                since: v.number(),
                until: v.number(),
            }),
        ),
        /**
         * How many fresh control leases were taken on this row, by anyone (`browser/live-view.ts#claimControl`): a frame
         * read that sees it change knows a person took control while its shot ran, even once the lease ended and was cleared.
         */
        controlClaims: v.optional(v.number()),
        /**
         * The client's own name for the view that holds the current lease (the phone's screen), written by every claim (a
         * claim naming none clears it), so a take whose answer was lost is not refused as another view's when that view asks
         * again. Not a credential: it only lifts `exclusive` (`browser/live-view.ts#claimControl`).
         */
        controlView: v.optional(v.string()),
        currentUrl: v.optional(v.string()),
        /** When the action that wrote `currentUrl` started, so an older action finishing later does not overwrite it. */
        currentUrlStartedAt: v.optional(v.number()),
        errorMessage: v.optional(v.string()),
        extensionId: v.optional(v.string()),
        extensionVersion: v.optional(v.string()),
        /**
         * The deadlines of the browser actions in flight, one per action (its renderer deadline): each holds the browser
         * until it ends, and removes only its own hold, so overlapping actions never end each other's.
         */
        inUseHolds: v.optional(v.array(v.number())),
        lastActivityAt: v.number(),
        providerSessionId: v.optional(v.string()),
        /**
         * The target a purchase decision looked at, per tool call (`browser/functions.ts#recordPurchaseLook`): the approved
         * click is checked against it, so a page that changed in between is refused. The newest few are kept.
         */
        // `browser` is absent on a look written before it was recorded: such a look reads as another browser, so its click is refused.
        purchaseLooks: v.optional(v.array(v.object({ browser: v.optional(v.string()), target: v.string(), toolCallId: v.string() }))),
        /**
         * Tool calls whose decision target was pushed out of `purchaseLooks` before their approved click ran
         * (`browser/functions.ts#recordPurchaseLook`): such a click is refused, never run unchecked.
         */
        purchaseLostCalls: v.optional(v.array(v.string())),
        /**
         * The deadlines of the browser actions in flight that began while the row read the browser as reaped (or before it
         * named one): they keep a person from taking control until they end, but keep no browser alive, so a reaped one
         * is not offered while the renderer replaces it.
         */
        reapedHolds: v.optional(v.array(v.number())),
        source: v.optional(v.string()),
        startedAt: v.number(),
        status: v.string(),
        threadId: v.id("threads"),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId", ["userId"])
        .index("by_threadId_status", ["threadId", "status"])
        .index("by_status", ["status"]),

    changelogCache: defineTable({
        entries: v.array(
            v.object({
                categories: v.array(v.object({ name: v.string() })),
                commentCount: v.number(),
                content: v.string(),
                createdAt: v.string(),
                date: v.string(),
                featuredImage: v.union(v.string(), v.null()),
                id: v.string(),
                isPublished: v.boolean(),
                slug: v.string(),
                state: v.string(),
                title: v.string(),
                updatedAt: v.string(),
                url: v.string(),
            }),
        ),
        fetchedAt: v.number(),
        total: v.number(),
    }).global(),

    /**
     * Who may attach a `chatFiles` row. The rows are deduplicated by hash and
     * SHARED — two users uploading the same bytes get the same row — so the
     * file itself cannot carry an owner. A grant is written whenever a user
     * stores (or re-stores) the bytes; `agent_files.getFileForUser` is the
     * check every client-supplied file id goes through.
     */
    chatFileAccess: defineTable({
        createdAt: v.number(),
        fileId: v.id("chatFiles"),
        userId: v.string(),
    })
        // `.global()`, like `chatFiles`: a grant is read wherever the file is
        // attached — a collaborator's upload attaches on the thread owner's shard.
        .global()
        .index("by_fileId_userId", ["fileId", "userId"])
        .index("by_userId", ["userId"]),

    /**
     * A chat file's export view: its name, type, hash and when it was stored. The GDPR export reads this instead of the file row, which
     * holds the extracted text the export does not carry and which a read meters whole. Written with the file (`addFile`) and erased with
     * it (the unused-file reaper), in the same mutation, so the two stay in step.
     */
    chatFileMetadata: defineTable({
        createdAt: v.number(),
        fileId: v.id("chatFiles"),
        filename: v.optional(v.string()),
        hash: v.string(),
        mediaType: v.string(),
    })
        // `.global()`, like `chatFiles`: it is written and erased with the file row, so it lives where that row does.
        .global()
        .index("by_fileId", ["fileId"]),

    /**
     * A chat-file storage object no row names (any more, or yet), to be deleted: written when a delete takes a file's last row
     * (`agent/files.ts#discardFileRow`), and before a store uploads to its own new key (`useExistingFile`'s `uploadKey`), which
     * the row that store writes takes back (`addFile`). It goes once the object delete returned (`deleteStoredObjects`); the sweep
     * deletes again every record past `deleteAfter` (`retryObjectDeletes`), so a failed delete or a store that died never leaves
     * bytes behind. Any other object whose delete failed is recorded here too (`lib/storage-cleanup.ts#deleteObjects`).
     */
    chatFileObjectDeletes: defineTable({
        /** The sweep takes the record up after this; a store's claim sets it beyond any sweep. */
        deleteAfter: v.number(),
        /**
         * `store`: an upload under way, which only its own store's row may take back (`addFile`). `delete`: the object is to go; a
         * sweep's claim of a due `store` record makes it one, so a store that comes back late finds it gone.
         */
        kind: v.union(v.literal("store"), v.literal("delete")),
        storageId: v.string(),
    })
        // `.global()`, like `chatFiles`: the stores and deletes it records run on any user's shard.
        .global()
        .index("by_storageId", ["storageId"])
        .index("by_deleteAfter", ["deleteAfter"]),

    chatFiles: defineTable({
        /**
         * Set by the conditional write that decides a delete (a save rollback, the unused-file sweep), before the row's grants,
         * metadata and row go. A reuse and a new reference are conditional on it being unset, so each lands before the decision
         * (and the delete skips the row) or finds it marked and stores its own row.
         */
        discardingAt: v.optional(v.number()),
        /** UTF-16 units in the whole extracted text, set whenever text was saved; `extractedText` holds only a preview when `extractedTextKey` is set. */
        extractedChars: v.optional(v.number()),
        /** The first 256 KB of the extracted text; the whole of it unless `extractedTextKey` names an R2 object (`lib/extracted-text.ts`). */
        extractedText: v.optional(v.string()),
        extractedTextKey: v.optional(v.string()),
        /** Worded for a person (`lib/extraction-reason.ts`); never the parser's own answer. */
        extractionError: v.optional(v.string()),
        /**
         * Set while a document-jobs run (`services/document-jobs`) reads the file: the id the backend gave it (`^[\w-]{1,64}$`), written by the
         * mutation that starts the job, before the Worker is called. A queue message or a status answer for any other id is dropped, so a
         * retry, a cancel or an old job cannot touch the row. Kept after the run ends; a new run replaces it, a fall back to the Worker parser turns it into `abandoned:<id>` (`lib/document-job-id.ts`).
         */
        extractionJobId: v.optional(v.string()),
        /** Set when the row goes to `pending`; a `pending` row older than `STALE_PENDING_MS` is shown as failed (`lib/extraction-reason.ts`). */
        extractionPendingAt: v.optional(v.number()),
        /** The job's last reported progress, for the chip; `updatedAt` is also its last sign of life (`lib/extraction-reason.ts#isStalePending`). */
        extractionProgress: v.optional(v.object({ pagesDone: v.number(), pagesTotal: v.number(), updatedAt: v.number() })),
        extractionReason: v.optional(vExtractionReason),
        extractionStatus: v.optional(
            v.union(v.literal("pending"), v.literal("processing"), v.literal("completed"), v.literal("failed"), v.literal("unsupported")),
        ),
        filename: v.optional(v.string()),
        hash: v.string(),
        lastTouchedAt: v.number(),
        mediaType: v.string(),
        nsfwScores: v.optional(v.object({ drawing: v.number(), hentai: v.number(), neutral: v.number(), porn: v.number(), sexy: v.number() })),
        nsfwStatus: v.optional(v.union(v.literal("pending"), v.literal("checking"), v.literal("safe"), v.literal("blocked"), v.literal("failed"))),
        refcount: v.number(),
        /**
         * Set when a store found this row and handed it out again (`useExistingFile`, a racing `addFile`). That store's message
         * counts the row only when it saves, so until then `refcount` cannot show it: a save rollback (`discardUnsavedFiles`)
         * takes back only a row no other store reused.
         */
        reusedAt: v.optional(v.number()),
        storageId: v.string(),
        unreferencedSince: v.optional(v.number()),
    })
        // `.global()`: deduplicated by hash, so identical bytes stored by two
        // users share ONE row and its object (`agent-files/<sha256>/<uuid>`,
        // `lib/chat-file-key.ts`). Its refcount must see every user's
        // references — per-shard copies would each reap the object the other
        // still uses.
        .global()
        .index("hash_filename", ["hash", "filename"])
        // The rows naming one storage object (`lib/storage-ownership.ts`, `agent/files.ts`): a hash can have any number of rows.
        .index("by_storageId", ["storageId"])
        .index("refcount", ["refcount"]),

    /**
     * Which of an owner's chats hold which chat files. Written with every message
     * `fileIds` write (`changeMessageFiles`), read by the password-lock gate
     * (`fileGatedByLockedChat`) as one point lookup per locked chat. Keyed by the
     * thread OWNER and sharded with the owner's messages and passcodes. A link
     * stays after its message goes, which only over-gates; permanent thread
     * deletion and GDPR remove them.
     */
    chatFileThreads: defineTable({
        createdAt: v.number(),
        fileId: v.id("chatFiles"),
        threadId: v.id("threads"),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_fileId_threadId", ["fileId", "threadId"])
        .index("by_threadId", ["threadId"])
        .index("by_userId", ["userId"]),

    chatImportJobs: defineTable({
        completedAt: v.optional(v.number()),
        createdAt: v.number(),
        currentStep: v.optional(v.string()),
        errorMessage: v.optional(v.string()),
        failedConversations: v.optional(v.number()),
        importedConversations: v.number(),
        progress: v.optional(v.number()),
        provider: v.union(v.literal("chatgpt"), v.literal("gemini"), v.literal("claude"), v.literal("claude-code"), v.literal("codex"), v.literal("neore")),
        r2Key: v.optional(v.string()),
        /** The run the job is on: a start or a restart mints it, and the workflow's finalize only acts for that run. */
        runId: v.optional(v.string()),
        status: v.union(v.literal("pending"), v.literal("processing"), v.literal("completed"), v.literal("failed")),
        totalConversations: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user_and_status", ["userId", "status"])
        .index("by_user_and_createdAt", ["userId", "createdAt"]),

    /**
     * The frozen messages of one `chatSnapshots` row, read only by id once the row has passed its checks, and deleted with it. It
     * carries its own owner, maker and expiry so a body whose row was never written (the two inserts have no transaction between them,
     * and a worker can stop between them) is still reached by the expiry sweep and by erasure, which otherwise start from the row.
     */
    chatSnapshotBodies: defineTable({
        createdBy: v.string(),
        expiresAt: v.number(),
        messages: v.array(vSnapshotMessage),
        ownerId: v.string(),
    })
        .global()
        .index("by_createdBy", ["createdBy"])
        .index("by_expiresAt", ["expiresAt"])
        .index("by_ownerId", ["ownerId"]),

    /**
     * A reviewed, frozen, expiring public copy of a chat's active path (`chat/snapshots.ts`). This row is the metadata the owner's list,
     * the expiry check and the sweep read; the messages are in `chatSnapshotBodies` behind `bodyId`, so none of those reads pays for a
     * body. The link's token is never stored, only its SHA-256. `.global()`: an anonymous reader finds the row by the token's hash with
     * no shard to route to. `ownerId` is the chat's owner, `createdBy` whoever made the link (an admin grantee may); the owner and the
     * maker can both list and revoke it.
     */
    chatSnapshots: defineTable({
        audience: v.union(v.literal("anyone"), v.literal("organization")),
        bodyId: v.id("chatSnapshotBodies"),
        createdAt: v.number(),
        createdBy: v.string(),
        expiresAt: v.number(),
        includesToolDetails: v.boolean(),
        messageCount: v.number(),
        organizationId: v.optional(v.string()),
        ownerId: v.string(),
        // The maker's place this link holds (`chatSnapshotSlots`): freed with the link by every removal. Absent on a link made before the
        // slots existed, which `claimMakerSlot` (`chat/lib/snapshot-slots.ts`) counts against the cap by itself.
        slotId: v.optional(v.id("chatSnapshotSlots")),
        threadId: v.id("threads"),
        title: v.optional(v.string()),
        tokenHash: v.string(),
    })
        .global()
        .index("by_tokenHash", ["tokenHash"])
        .index("by_thread", ["threadId"])
        .index("by_owner", ["ownerId"])
        .index("by_createdBy", ["createdBy"])
        .index("by_expiresAt", ["expiresAt"])
        // The orphan sweep asks which of a page of places a link still names (`chat/snapshots.ts#sweepOrphanSnapshotSlots`), whoever made it.
        .index("by_slotId", ["slotId"]),

    /**
     * One place in a maker's cap of live snapshot links (`chat/lib/snapshot-slots.ts`): `slot` is `0 … SNAPSHOT_MAX_PER_MAKER - 1`, and the
     * unique `(createdBy, slot)` index refuses a second claim of the same place, so the cap holds however many creates run at once and from
     * whichever shard. It lapses with its link (`expiresAt` is the link's) and goes with it on a revoke, a sweep or an erasure; a place a
     * create claimed and never used lapses at the expiry it named. Holds no content: the maker's id, a number and two dates.
     */
    chatSnapshotSlots: defineTable({
        claimedAt: v.number(),
        createdBy: v.string(),
        expiresAt: v.number(),
        slot: v.number(),
    })
        .global()
        .index("by_createdBy_and_slot", ["createdBy", "slot"], { unique: true })
        .index("by_expiresAt", ["expiresAt"]),

    cleanupConfigs: defineTable({
        batchSize: v.number(),
        isEnabled: v.boolean(),
        thresholdDays: v.number(),
    }).global(),

    cleanupLogs: defineTable({
        deletedCount: v.number(),
        durationMs: v.number(),
        eligibleCount: v.number(),
        mode: v.union(v.literal("dry_run"), v.literal("execute")),
        runAt: v.number(),
        triggeredBy: v.string(),
    })
        .global()
        .index("by_runAt", ["runAt"]),

    // A catalogue entry pointing at a provider-hosted remote MCP server.
    // `mcpWorkerUrl` is that server's URL (the name predates hosted servers).
    // OAuth is discovered from the server itself (`connectors/lib/mcp-oauth.ts`);
    // `oauthClientEnvPrefix` names a pre-registered client for servers without
    // dynamic client registration, `oauthAuthorizeParams` carries provider extras
    // such as Google's `access_type=offline`.
    /**
     * One delegation to a coding agent (Claude Code / Codex) in an E2B sandbox
     * (`coding-agents/`). Started by the chat tool (`toolCallId`, `threadId`) or
     * by a task assigned to a coding agent (`taskId`). `log` is a redacted,
     * tail-capped transcript the run view subscribes to; `diff` is kept so a PR
     * can be opened later from a fresh sandbox. Secrets are never stored here.
     */
    codingAgentRuns: defineTable({
        agent: vCodingAgentId,
        baseBranch: v.optional(v.string()),
        baseSha: v.optional(v.string()),
        branch: v.optional(v.string()),
        completedAt: v.optional(v.number()),
        createdAt: v.number(),
        diff: v.optional(v.string()),
        diffStat: v.optional(v.string()),
        diffTruncated: v.optional(v.boolean()),
        error: v.optional(v.string()),
        exitCode: v.optional(v.number()),
        // Set once, by whichever step ended the run first, when the follow-ups
        // (thread message, PR, task round) were claimed — makes them run once.
        finishedAt: v.optional(v.number()),
        // A "Fix setup" run: the setup step it repairs, which it skips so its agent can run (`setup-fix.ts`).
        fixesSetupStep: v.optional(v.string()),
        // The backend's record of the key hand-over, kept outside the sandbox: "offering" while an offer is in flight or lost,
        // "sending" once the publish is about to run (it may have delivered), "delivered" once the script took the key. Neither lets a later key request in the sandbox trigger another offer.
        keyHandover: v.optional(v.union(v.literal("offering"), v.literal("sending"), v.literal("delivered"))),
        // When the open offer was made: an offer never settled lapses after `KEY_OFFER_LEASE_MS`.
        keyOfferedAt: v.optional(v.number()),
        // Counts the offers made: a poll that holds an older offer than the current one is stale and changes nothing.
        keyOfferGeneration: v.optional(v.number()),
        // Set when the run is claimed, before its script exists: this run uses the delayed key hand-over. A run without it
        // (started by the earlier script, which got the key in its environment) never takes part in a hand-over.
        keyProtocol: v.optional(v.boolean()),
        log: v.string(),
        // Byte offset into the sandbox's run log the poller has consumed.
        logOffset: v.optional(v.number()),
        openPr: v.boolean(),
        // The next poll's sequence number. Each poll (run or PR) claims its own
        // number before doing anything (`claimPoll`), so a redelivered poll from
        // the jobs queue cannot fork a second poll chain.
        pollSeq: v.optional(v.number()),
        // Posting the result waits for the PR the user asked for (`openPr`).
        prFollowUp: v.optional(v.boolean()),
        prompt: v.string(),
        // The PR sandbox (`startPullRequest`) and when it started, while one is in flight.
        prSandboxId: v.optional(v.string()),
        prStartedAt: v.optional(v.number()),
        // "pending" while a PR is being pushed — also what stops a second one starting.
        prStatus: v.optional(v.union(v.literal("pending"), v.literal("failed"))),
        prUrl: v.optional(v.string()),
        repoUrl: v.string(),
        sandboxId: v.optional(v.string()),
        // Set by the first poll that offers the provider key, and never cleared: the approval prompt is decided by then (`claimKeyHandover`).
        setupApprovalClosed: v.optional(v.boolean()),
        // The checkout commit id (`git rev-parse HEAD`) whose `.neore/setup` this run skipped for lack of approval, until it is approved (`approveRepoSetup`).
        setupApprovalSha: v.optional(v.string()),
        // The step a `setup-failed` run stopped at and the capped, redacted end of its log, kept for "Fix setup".
        setupFailure: v.optional(v.object({ logTail: v.string(), step: v.string() })),
        // On a fix run: the failed run it repairs, so its finish notification can link where that run was started.
        setupFixOf: v.optional(v.id("codingAgentRuns")),
        // The newest "Fix setup" run started from this one; every attempt is in `setupFixRunIds`, oldest first.
        setupFixRunId: v.optional(v.id("codingAgentRuns")),
        setupFixRunIds: v.optional(v.array(v.id("codingAgentRuns"))),
        startedAt: v.optional(v.number()),
        status: vCodingAgentRunStatus,
        summary: v.optional(v.string()),
        taskId: v.optional(v.id("tasks")),
        // The task round waiting on this run (`tasks/execute.ts`).
        taskRunId: v.optional(v.id("taskRuns")),
        threadId: v.optional(v.string()),
        toolCallId: v.optional(v.string()),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user_and_status", ["userId", "status"])
        .index("by_user_and_createdAt", ["userId", "createdAt"])
        .index("by_user_and_toolCallId", ["userId", "toolCallId"])
        .index("by_task_and_createdAt", ["taskId", "createdAt"])
        .index("by_threadId", ["threadId"]),

    // Text a person typed and did not send, for their other devices (`drafts/`): one row a draft, on the shard of the person who typed it. No
    // audit trigger, no search or vector index, no model, tool or log reads it. An ended row holds no text: it tells a device that was away
    // that its copy is over.
    composerDrafts: defineTable({
        // The device that wrote it last. Absent on a row a send made for a draft that had not arrived yet.
        device: v.optional(vDevice),
        // Where words in it came from that the person did not type (`lib/not-typed-text.ts`).
        draftFrom: v.optional(vDraftFrom),
        // Made up by the device that began it, one a message.
        draftId: v.string(),
        endedAs: v.optional(vDraftEnd),
        // A UTC day's start (`drafts/rules.ts#draftExpiry`).
        expiresOn: v.number(),
        // It holds a secret: the text stays on the device, and what was stored of it is gone.
        held: v.optional(v.literal(true)),
        left: v.optional(vLeft),
        // The space it was typed in, for the organization's switch (`drafts/policy.ts`).
        organizationId: v.optional(v.string()),
        revision: v.number(),
        // The save that wrote this revision: a device whose answer was lost knows its own.
        saveId: v.string(),
        // `new`, or the id of the chat whose box it is.
        slot: v.string(),
        state: v.union(v.literal("open"), v.literal("ended")),
        // Ciphertext (`lib/encryption.ts`, purpose `drafts`).
        text: v.optional(v.string()),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        // As few as can be: the row is one JSON document, so each save writes every index again, changed or not, and each is a billed row. The
        // shard holds one person's drafts, a few hundred at most, so what is asked rarely (an organization's) reads them all.
        .index("by_user_draft", ["userId", "draftId"], { unique: true })
        .index("by_slot_state", ["slot", "state"])
        .index("by_state_expires", ["state", "expiresOn"]),

    connectorDefinitions: defineTable({
        availabilityNote: v.optional(v.string()),
        capabilities: v.array(v.string()),
        category: v.string(),
        description: v.string(),
        docsUrl: v.optional(v.string()),
        icon: v.optional(v.string()),
        isBuiltIn: v.boolean(),
        isPremium: v.boolean(),
        mcpProtocol: v.union(v.literal("sse"), v.literal("http")),
        mcpWorkerUrl: v.string(),
        name: v.string(),
        oauthAuthorizeParams: v.optional(v.array(v.object({ key: v.string(), value: v.string() }))),
        oauthClientEnvPrefix: v.optional(v.string()),
        oauthProvider: v.string(),
        oauthProxyUrl: v.optional(v.string()),
        oauthScopes: v.array(v.string()),
        requiresOAuth: v.boolean(),
        slug: v.string(),
        status: v.union(v.literal("active"), v.literal("beta"), v.literal("deprecated")),
        toolCategories: v.array(v.string()),
    })
        .global()
        .index("by_slug", ["slug"])
        .index("by_category", ["category"])
        .index("by_status", ["status"])
        .searchIndex("search_connectors", { field: "name", filterFields: ["category", "status"] })
        .relations((r) => {
            return {
                userConnectors: r.many("userConnectors", { field: "connectorDefinitionId" }),
            };
        }),
    /**
     * The text of one suggestion, apart from its header so lists never read it. Written once. It names no one itself: whose it is, its
     * header says, and it is erased and moved with it.
     */
    contentProposalBodies: defineTable({
        /** JSON of the suggested change. */
        body: v.string(),
        proposalId: v.id("contentProposals"),
    })
        .global()
        .index("by_proposal", ["proposalId"], { unique: true }),
    /**
     * One suggested change to a shared skill or rule file (`content-proposals/`): the header of the queue, with no text a person wrote.
     * `.global()`: the suggester and the person who decides are on different shards.
     */
    contentProposals: defineTable({
        /** The revision the suggestion was written against: a skill's version and content hash, or a rule file's hash. */
        baseRevision: v.string(),
        bodyBytes: v.number(),
        /** When the suggested text is to be deleted; `0` once it is gone. */
        bodyDeleteAt: v.optional(v.number()),
        /**
         * When an accept claimed it, `0` while unclaimed. Set before the item is written, so a reject or withdraw meanwhile loses
         * (`content-proposals/rows.ts`); a claim an accept left behind lapses.
         */
        claimedAt: v.number(),
        /** SHA-256 of the content the suggestion would leave behind, so an accept that already happened is recognised. */
        contentHash: v.string(),
        createdAt: v.number(),
        decidedAt: v.optional(v.number()),
        /** Who decided: a user id, `system`, or `deleted-user` once the account is erased. */
        decidedBy: v.optional(v.string()),
        /** The skill's id, or the project's. */
        itemId: v.string(),
        /** The rule file within the project; absent for a skill. */
        itemRef: v.optional(v.string()),
        kind: v.union(v.literal("skill"), v.literal("ruleFile")),
        op: v.union(v.literal("replace"), v.literal("add"), v.literal("remove")),
        organizationId: v.string(),
        /** The item's owner when the suggestion was written. */
        ownerId: v.string(),
        proposerId: v.string(),
        status: v.union(
            v.literal("pending"),
            v.literal("accepted"),
            v.literal("rejected"),
            v.literal("withdrawn"),
            v.literal("stale"),
            v.literal("expired"),
            v.literal("void"),
        ),
    })
        .global()
        .index("by_item_and_status", ["kind", "itemId", "status"])
        .index("by_proposer_and_status", ["proposerId", "status"])
        .index("by_owner_and_status", ["ownerId", "status"])
        .index("by_status_and_created", ["status", "createdAt"])
        .index("by_body_delete", ["bodyDeleteAt"])
        .index("by_organization", ["organizationId"])
        .index("by_decider", ["decidedBy"]),
    /**
     * The slot each periodic cron job last ran for (`lib/cron-schedule.ts`,
     * `crons.ts:cronTick`). One row per job name; claiming a slot is what makes
     * a duplicate or late tick run a job at most once per slot. Root shard, like
     * every unsharded table — the tick's mutations run there.
     */
    cronRuns: defineTable({
        lastRunAt: v.number(),
        lastSlot: v.number(),
        name: v.string(),
    }).index("by_name", ["name"]),
    // Per-user scheduling state for the opt-in Daily Brief. See `notifications/daily-brief.ts`.
    dailyBriefState: defineTable({
        lastActiveAt: v.number(),
        lastRunAt: v.optional(v.number()),
        // Local day of the last run, so a delayed or duplicated job runs at most once a morning.
        lastRunLocalDay: v.optional(v.string()),
        scheduledFor: v.optional(v.number()),
        scheduledJobId: v.optional(v.string()),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId", ["userId"]),
    // One agent-tool call relayed to a paired device (`devices/`), and its audit
    // record. `envelope`/`signature` are what the device verifies; `input` and
    // `output` are capped copies for the activity list. Pruned after 30 days.
    deviceCalls: defineTable({
        claimedAt: v.optional(v.number()),
        // Who holds the claim: the relay window that took it names itself, so its own retry (the answer was lost)
        // is told it still holds it, and another window is not.
        claimId: v.optional(v.string()),
        completedAt: v.optional(v.number()),
        createdAt: v.number(),
        deadline: v.number(),
        // How the device decided: `once`, `always`, `rule`, `denied`, `timeout`.
        decision: v.optional(v.string()),
        deviceId: v.id("devices"),
        deviceName: v.string(),
        envelope: v.string(),
        error: v.optional(v.string()),
        exitCode: v.optional(v.number()),
        input: v.string(),
        // When a command that wakes its chat ended, set when its report had to wait for the chat to be free.
        jobEndedAt: v.optional(v.number()),
        // A background command this `shell_run` call left running (`devices/lib/jobs.ts`), and when it ends at the latest.
        // `jobExpiresAt` becomes 0 once the computer says it no longer runs.
        jobExpiresAt: v.optional(v.number()),
        jobId: v.optional(v.string()),
        // When somebody asked to stop it, whether or not the computer has heard of it.
        jobStopAskedAt: v.optional(v.number()),
        // The chat is still owed a woken turn for this command's end (`devices/lib/wake.ts`).
        jobWake: v.optional(v.boolean()),
        // A send that carries the account's guidance: the computer's `manifestIssuedAt` when it was queued. A refusal that says the computer
        // switched sharing off clears the switch only while the row still holds this value, so an opt-in renewed since is left alone.
        manifestIssuedAt: v.optional(v.number()),
        // What made the call, when it was not the person (`acp/lib/origin.ts`): judged again when the computer takes it, so an API key revoked meanwhile starts nothing.
        origin: v.optional(vPromptOrigin),
        output: v.optional(v.string()),
        // Where a `claimed` call is on the device, from its SIGNED progress
        // reports (`reportDeviceCallProgress`): the approval window shows it,
        // then it runs. Only ever moves forward; display only.
        phase: v.optional(vDeviceCallPhase),
        phaseAt: v.optional(v.number()),
        signature: v.string(),
        status: vDeviceCallStatus,
        // A call that adds words to a running turn (`acp_send` with `steer`): `sent` when it was made, then what the computer reported became of the words
        // (`steer` and `steer_outcome` events, once). Absent on any other call and on a steer made before this column. Survives the call's own cleanup.
        steerOutcome: v.optional(v.union(v.literal("applied"), v.literal("dropped"), v.literal("handed_back"), v.literal("sent"))),
        taintedBy: v.array(vDeviceTaintSource),
        // Absent for the one call no chat starts: the rule-file editor's read of global instruction files
        // (`devices/global-instructions.ts`).
        threadId: v.optional(v.id("threads")),
        // The AI SDK tool call this row answers, so the chat can show its state.
        toolCallId: v.optional(v.string()),
        toolName: v.string(),
        truncated: v.optional(v.boolean()),
        userId: v.string(),
        // How the command ended, for the woken turn while it is on its way: kept here, never in a job's arguments, which request logs keep.
        wakeEnd: v.optional(v.object({ exitCode: v.optional(v.number()), output: v.string(), reason: v.optional(v.string()), truncated: v.boolean() })),
        // Until when a woken turn holds the chat (`devices/lib/wake-lease.ts`).
        wakeLeaseUntil: v.optional(v.number()),
        // The round charged for the woken turn and not yet spent: the daily limits it came from and when their windows end.
        wakeRefund: v.optional(v.object({ keys: v.array(v.string()), windowEnds: v.array(v.number()) })),
    })
        .shardBy("userId")
        .index("by_deviceId_status", ["deviceId", "status"])
        .index("by_userId_toolCallId", ["userId", "toolCallId"])
        .index("by_userId_createdAt", ["userId", "createdAt"])
        .index("by_threadId_status", ["threadId", "status"])
        .index("by_threadId_jobExpiresAt", ["threadId", "jobExpiresAt"])
        .index("by_userId_threadId_wakeLease", ["userId", "threadId", "wakeLeaseUntil"])
        .index("by_status_deadline", ["status", "deadline"])
        .index("by_createdAt", ["createdAt"]),

    /**
     * better-auth `deviceAuthorization` plugin: one row per CLI sign-in code
     * (`auth/cli-device-auth.ts`). Short-lived (30 minutes) and deleted when the
     * code is redeemed, denied, or polled after it expired; issuing a new code
     * also clears the lapsed ones. Hand-maintained like the other auth tables,
     * so `auth.schema.test.ts` checks it. `hostname` is our own column (what the
     * requesting machine calls itself, reduced to host-name characters).
     */
    deviceCode: defineTable({
        // The web sign-in that approved the code, which the code dies with.
        approvedSessionId: v.optional(v.string()),
        clientId: v.optional(v.string()),
        deviceCode: v.string(),
        expiresAt: v.number(),
        hostname: v.optional(v.string()),
        lastPolledAt: v.optional(v.number()),
        // A host code (`neore-host`) also names the machine's platform and where it keeps the device secret.
        platform: v.optional(v.string()),
        pollingInterval: v.optional(v.number()),
        scope: v.optional(v.string()),
        status: v.string(),
        storage: v.optional(v.string()),
        userCode: v.string(),
        userId: v.optional(v.string()),
    })
        .externallyManaged()
        .global()
        .index("deviceCode", ["deviceCode"], { unique: true })
        // The cleanup at every issue deletes the lapsed codes by this column.
        .index("expiresAt", ["expiresAt"])
        .index("userCode", ["userCode"], { unique: true })
        .index("userId", ["userId"]),
    // A pairing code whose device was revoked (`revokeDevice`): `registerHeadlessDevice` refuses it, so a machine
    // still holding the code cannot pair again. On the owner's shard, written in the revoking mutation, so a
    // registration and a revocation of the same code are serialised. Swept after the code can no longer be presented.
    devicePairingRevocations: defineTable({
        codeId: v.string(),
        revokedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId_codeId", ["userId", "codeId"])
        .index("by_revokedAt", ["revokedAt"]),
    // A paired install of the desktop shell (`devices/`, `apps/desktop`). The
    // secret signs calls and verifies results; it is removed on revoke, so a
    // revoked row can sign nothing. `manifest` is the device's verified tools.
    // A server reached over SSH is a row of its own (`transport: "ssh"`) held by
    // the desktop in `viaDeviceId`; only that desktop knows its secret.
    devices: defineTable({
        // The (agent, folder) pairs the user approved for coding agents, from the signed manifest
        // (`updateDeviceManifest`); unset until a shell that knows coding agents has sent one.
        acpOffers: v.optional(v.array(vAcpOffer)),
        // The computer's own switch for sign-ins from the person's other devices, from the signed manifest (`acpSignIn`); unset until a build that
        // reports it has sent one. Read by `devices/auth.ts`, never on its own for anything else.
        acpRemoteSignIn: v.optional(v.boolean()),
        // What each coding agent last said about its account (`devices/lib/auth-end.ts`): state, methods and when, no token or link.
        agentAuth: v.optional(v.array(vAgentAuth).max(50)),
        // The computer's reports of what its coding agents used (`agent-usage/ingest.ts`): the signed time of the last accepted post, which orders
        // them; that of the last switch-off, up to which nothing it sent counts; the same for a single agent that was taken off since; and when it last
        // reported, unset while it is switched off.
        agentUsage: v.optional(
            v.object({
                agentsClearedUpTo: v.optional(v.object(agentsClearedUpToFields)),
                clearedUpTo: v.optional(v.number()),
                issuedAt: v.number(),
                reportedAt: v.optional(v.number()),
            }),
        ),
        // Set by the registration that creates the row, cleared once its owner alert is written (`devices/lib/register.ts`).
        // The housekeeping sweep announces any still set, so an alert never depends on the caller staying around to make it.
        alertPending: v.optional(v.boolean()),
        // The desktop app's version, as the page relayed it beside the last manifest. Unsigned and display-only.
        appVersion: v.optional(v.string()),
        // Set while the signed manifest says the app takes a restore of one block (`acpBlockUndo`). Read through `isBlockUndoCapable`.
        blockUndo: v.optional(v.boolean()),
        // The computer's app starts Codex for a run nobody is there for with web search off, from the signed manifest. No protocol number: one that
        // merged out of order would make an older app look capable (`acp/lib/origin.ts#isCodexHeldBack`).
        codexSearchOff: v.optional(v.boolean()),
        // The computer's own switch for sharing account guidance with its agents, from the signed manifest (`acpContext`);
        // unset until a build that reports it has sent one. Read through `isContextCapable`, never on its own.
        contextPush: v.optional(v.boolean()),
        createdAt: v.number(),
        encryptedSecret: v.optional(v.string()),
        // The approved folders whose files view the computer's own switch has on, from the signed manifest (`filesFolders`, ids only);
        // unset until a build that reports it has sent one. Read through `filesRefusalOf`, never on its own.
        filesFolders: v.optional(v.array(v.string().max(128))),
        // What stands for the repository of each approved folder's `origin`, from the signed manifest: a hash under the account's own key
        // (`lib/encryption.ts#accountRepoKey`), never an address. Unset until a build that reports it has sent one. Read through `folderFactsOf`.
        folderRepoKeys: v.optional(v.array(v.object({ folderId: v.string().max(128), key: v.string().max(32) }))),
        // The wire protocol the computer's signed manifest reported (`MIN_DEVICE_PROTOCOL`); unset until a build that reports it has sent one.
        hostProtocol: v.optional(v.number()),
        // The computer's own switch for starts from API keys, from the signed manifest (`keyStarts`): the id of this switch-on, unset while it is off. A
        // switch-off made in the web keeps the id it was made for (`keyStartsOffFor`), so only the computer's window turns it on again. Read through `keySwitchOf`.
        keyStarts: v.optional(v.string().max(64)),
        keyStartsOffFor: v.optional(v.string().max(64)),
        lastSeenAt: v.optional(v.number()),
        // The coding agent session that used the most when the latest load report raised its memory or processor warning
        // (`devices/lib/load-agents.ts`): replaced or cleared with `loadWarnings`. Display only.
        loadAgents: v.optional(v.object({ highCpu: v.optional(vLoadAgent), lowMemory: v.optional(vLoadAgent) })),
        // The start of the id of the turn each of those sessions ran when it was measured: the one a Stop may end.
        loadAgentTurns: v.optional(v.object({ highCpu: v.optional(v.string().max(8)), lowMemory: v.optional(v.string().max(8)) })),
        // Low memory, low disk, busy processor: booleans from the computer's signed load report on its latest heartbeat
        // (`devices/lib/load.ts`), cleared by a beat that raises none. Display only; no agent reads them.
        loadReportedAt: v.optional(v.number()),
        loadWarnings: v.optional(v.object({ highCpu: v.boolean(), lowDisk: v.boolean(), lowMemory: v.boolean() })),
        manifest: v.optional(v.array(vDeviceManifestTool)),
        manifestIssuedAt: v.optional(v.number()),
        name: v.string(),
        // A machine that paired itself by code: the id of the code it redeemed, so a retried registration of the same
        // code (the first reply was lost) finds this device instead of making a second one.
        pairedByCode: v.optional(v.string()),
        platform: vDevicePlatform,
        // Where the device's tools are offered (`devices/lib/scope.ts`): unset = any of the
        // owner's chats, a list = only threads of those projects (empty = nowhere).
        projectIds: v.optional(v.array(v.id("projects"))),
        // How long the desktop's latest heartbeat took to come back, in ms (`devices/lib/relay-rtt.ts`): unsigned and reported by the
        // page, replaced or cleared by every beat of the device itself. Display only; no agent or model context reads it.
        relayRttMs: v.optional(v.number()),
        revokedAt: v.optional(v.number()),
        transport: v.optional(vDeviceTransport),
        // The agents that may be started in a folder while nobody is there, from the signed manifest (`unattended`): the id of each switch-on, set in the computer's
        // own window alone. A switch-off made in the web keeps the id it was made for (`unattendedOffFor`). Read through `unattendedSwitchOf`.
        unattended: v.optional(v.array(vUnattendedSwitch)),
        unattendedOffFor: v.optional(v.array(v.string().max(64))),
        userId: v.string(),
        viaDeviceId: v.optional(v.id("devices")),
        // The approved folders whose worktrees switch the computer's own window has on, from the signed manifest (ids only). Read through `folderFactsOf`.
        worktreeFolders: v.optional(v.array(v.string().max(128))),
        // How many more worktrees each of those folders takes, from the same manifest: for a person to see before several agents start, never to decide a start.
        worktreesLeft: v.optional(v.array(v.object({ folderId: v.string().max(128), left: v.number() }))),
    })
        .shardBy("userId")
        .index("by_userId", ["userId"])
        .index("by_alertPending", ["alertPending"]),

    // What a computer answered to a Diagnostics page on another device (`devices/usage.ts`): names of programs, figures and session ids, for the one page
    // that asked. Deleted by it once read, and after a minute at the latest (`devices/lib/usage-end.ts`). Never in the export, and not in `AUDIT_TABLES`.
    deviceUsageAnswers: defineTable({
        // The document the computer signed; absent when there is none.
        answer: v.optional(v.string()),
        answeredAt: v.number(),
        // Not a reference: the row of a read is gone when its answer is there.
        callId: v.string(),
        deviceId: v.id("devices"),
        problem: v.optional(vUsageProblem),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_callId", ["callId"])
        .index("by_deviceId", ["deviceId"])
        .index("by_answeredAt", ["answeredAt"])
        .index("by_userId", ["userId"]),

    // Ported 1:1 from the audit-history component schema. Read by
    // GDPR (`listUserActivity`, `getDocumentAtTime`) and the canvas version
    // history, so it is a real table rather than a write-only log.
    //
    // `.global()`: entries are keyed by an arbitrary source table's document id,
    // and the GDPR readers scan by user across all of them. Sharding it by
    // `userId` would strand the `by_table_doc_ts` lookup on the wrong shard.
    documentHistory: defineTable({
        attribution: v.optional(v.any()),
        doc: v.any(),
        documentId: v.string(),
        isDeleted: v.boolean(),
        oldDoc: v.optional(v.any()),
        organizationId: v.optional(v.string()),
        tableName: v.string(),
        ts: v.number(),
        userId: v.optional(v.string()),
    })
        .index("by_table_ts", ["tableName", "ts"])
        .index("by_table_doc_ts", ["tableName", "documentId", "ts"])
        .index("by_user_ts", ["userId", "ts"])
        .index("by_org_ts", ["organizationId", "ts"])
        .index("by_ts", ["ts"])
        .global(),

    documents: defineTable({
        content: v.optional(v.string()),
        contentJson: v.optional(v.any()),
        kind: v.union(v.literal("text"), v.literal("code"), v.literal("sheet"), v.literal("image"), v.literal("design")),
        language: v.optional(v.string()),
        messageId: v.optional(v.string()),
        status: v.optional(v.union(v.literal("idle"), v.literal("streaming"))),
        threadId: v.id("threads"),
        title: v.string(),
        userId: v.string(),
        version: v.number(),
    })
        .shardBy("userId")
        .index("by_messageId", ["messageId"])
        .index("by_userId", ["userId"])
        .index("by_threadId_and_kind", ["threadId", "kind"])
        // The image library across all of one user's threads (`media/functions.ts`).
        .index("by_userId_and_kind", ["userId", "kind"])
        .relations((r) => {
            return {
                thread: r.one("threads", { field: "threadId" }),
                versions: r.many("documentVersions", { field: "documentId" }),
            };
        }),

    documentVersions: defineTable({
        commit: v.optional(v.any()),
        content: v.optional(v.string()),
        contentJson: v.optional(v.any()),
        createdAt: v.number(),
        documentId: v.id("documents"),
        userId: v.string(),
        version: v.number(),
    })
        .shardBy("userId")
        .index("by_documentId_version", ["documentId", "version"])
        // The versions a person wrote in somebody else's chat (`agent/deleted-authors.ts`).
        .index("by_userId", ["userId"])
        .relations((r) => {
            return {
                document: r.one("documents", { field: "documentId" }),
            };
        }),

    embeddings_128: defineTable({
        archived: v.optional(v.boolean()),
        memory_bucket: v.optional(v.string()),
        memory_scope: v.optional(v.string()),
        model: v.string(),
        model_table_threadId: v.optional(v.string()),
        model_table_userId: v.optional(v.string()),
        table: v.string(),
        threadId: v.optional(v.string()),
        userId: v.optional(v.string()),
        vector: v.array(v.number()),
        // The vector as text: the source `.vectorize()` syncs from (`embed.ts`). Set on every write from `vector`.
        vectorText: v.optional(v.string()),
    })
        .shardBy("userId")
        .index("by_userId", ["userId"])
        .index("model_table_threadId", ["model", "table", "threadId"])
        .vectorize("vectorText", {
            dimensions: 128,
            embed,
            index: "embeddings-128",
            metadata: ["model_table_userId", "model_table_threadId"],
            metric: "cosine",
        }),

    embeddings_256: defineTable({
        archived: v.optional(v.boolean()),
        memory_bucket: v.optional(v.string()),
        memory_scope: v.optional(v.string()),
        model: v.string(),
        model_table_threadId: v.optional(v.string()),
        model_table_userId: v.optional(v.string()),
        table: v.string(),
        threadId: v.optional(v.string()),
        userId: v.optional(v.string()),
        vector: v.array(v.number()),
        // The vector as text: the source `.vectorize()` syncs from (`embed.ts`). Set on every write from `vector`.
        vectorText: v.optional(v.string()),
    })
        .shardBy("userId")
        .index("by_userId", ["userId"])
        .index("model_table_threadId", ["model", "table", "threadId"])
        .vectorize("vectorText", {
            dimensions: 256,
            embed,
            index: "embeddings-256",
            metadata: ["model_table_userId", "model_table_threadId"],
            metric: "cosine",
        }),

    embeddings_512: defineTable({
        archived: v.optional(v.boolean()),
        memory_bucket: v.optional(v.string()),
        memory_scope: v.optional(v.string()),
        model: v.string(),
        model_table_threadId: v.optional(v.string()),
        model_table_userId: v.optional(v.string()),
        table: v.string(),
        threadId: v.optional(v.string()),
        userId: v.optional(v.string()),
        vector: v.array(v.number()),
        // The vector as text: the source `.vectorize()` syncs from (`embed.ts`). Set on every write from `vector`.
        vectorText: v.optional(v.string()),
    })
        .shardBy("userId")
        .index("by_userId", ["userId"])
        .index("model_table_threadId", ["model", "table", "threadId"])
        .vectorize("vectorText", {
            dimensions: 512,
            embed,
            index: "embeddings-512",
            metadata: ["model_table_userId", "model_table_threadId"],
            metric: "cosine",
        }),

    embeddings_768: defineTable({
        archived: v.optional(v.boolean()),
        memory_bucket: v.optional(v.string()),
        memory_scope: v.optional(v.string()),
        model: v.string(),
        model_table_threadId: v.optional(v.string()),
        model_table_userId: v.optional(v.string()),
        table: v.string(),
        threadId: v.optional(v.string()),
        userId: v.optional(v.string()),
        vector: v.array(v.number()),
        // The vector as text: the source `.vectorize()` syncs from (`embed.ts`). Set on every write from `vector`.
        vectorText: v.optional(v.string()),
    })
        .shardBy("userId")
        .index("by_userId", ["userId"])
        .index("model_table_threadId", ["model", "table", "threadId"])
        .vectorize("vectorText", {
            dimensions: 768,
            embed,
            index: "embeddings-768",
            metadata: ["model_table_userId", "model_table_threadId"],
            metric: "cosine",
        }),

    embeddings_1024: defineTable({
        // Thread title/summary vectors only (`agent/thread-search.ts`): whether the thread is archived, for a filter on it.
        archived: v.optional(v.boolean()),
        memory_bucket: v.optional(v.string()),
        memory_scope: v.optional(v.string()),
        model: v.string(),
        model_table_threadId: v.optional(v.string()),
        model_table_userId: v.optional(v.string()),
        table: v.string(),
        threadId: v.optional(v.string()),
        userId: v.optional(v.string()),
        vector: v.array(v.number()),
        // The vector as text: the source `.vectorize()` syncs from (`embed.ts`). Set on every write from `vector`.
        vectorText: v.optional(v.string()),
    })
        .shardBy("userId")
        .index("by_userId", ["userId"])
        .index("model_table_threadId", ["model", "table", "threadId"])
        .vectorize("vectorText", {
            dimensions: 1024,
            embed,
            index: "embeddings-1024",
            // `archived` only here: thread vectors live in this table alone (bge-m3, `agent/thread-search-plan.ts`).
            // `memory_scope` only here too: memory vectors are bge-m3 (`memory/dedup.ts`), so they live in this table alone.
            metadata: ["model_table_userId", "model_table_threadId", "archived", "memory_scope", "memory_bucket"],
            metric: "cosine",
        }),

    embeddings_1408: defineTable({
        archived: v.optional(v.boolean()),
        memory_bucket: v.optional(v.string()),
        memory_scope: v.optional(v.string()),
        model: v.string(),
        model_table_threadId: v.optional(v.string()),
        model_table_userId: v.optional(v.string()),
        table: v.string(),
        threadId: v.optional(v.string()),
        userId: v.optional(v.string()),
        vector: v.array(v.number()),
        // The vector as text: the source `.vectorize()` syncs from (`embed.ts`). Set on every write from `vector`.
        vectorText: v.optional(v.string()),
    })
        .shardBy("userId")
        .index("by_userId", ["userId"])
        .index("model_table_threadId", ["model", "table", "threadId"])
        .vectorize("vectorText", {
            dimensions: 1408,
            embed,
            index: "embeddings-1408",
            metadata: ["model_table_userId", "model_table_threadId"],
            metric: "cosine",
        }),

    embeddings_1536: defineTable({
        archived: v.optional(v.boolean()),
        memory_bucket: v.optional(v.string()),
        memory_scope: v.optional(v.string()),
        model: v.string(),
        model_table_threadId: v.optional(v.string()),
        model_table_userId: v.optional(v.string()),
        table: v.string(),
        threadId: v.optional(v.string()),
        userId: v.optional(v.string()),
        vector: v.array(v.number()),
        // The vector as text: the source `.vectorize()` syncs from (`embed.ts`). Set on every write from `vector`.
        vectorText: v.optional(v.string()),
    })
        .shardBy("userId")
        .index("by_userId", ["userId"])
        .index("model_table_threadId", ["model", "table", "threadId"])
        .vectorize("vectorText", {
            dimensions: 1536,
            embed,
            index: "embeddings-1536",
            metadata: ["model_table_userId", "model_table_threadId"],
            metric: "cosine",
        }),

    // Evals (`evals/`): datasets of cases, runs of a dataset against a target,
    // and one result per case per run. Sharded together — the runner's
    // claim/complete mutations write a run and its results in one transaction.
    evalCases: defineTable({
        checks: v.array(vEvalCheck),
        createdAt: v.number(),
        datasetId: v.id("evalDatasets"),
        expectedAnswer: v.optional(v.string()),
        // Knowledge file NAMES the answer should be retrieved from (RAG datasets).
        expectedSources: v.array(v.string()),
        // A frozen case is a known-bad one kept as a regression check; `deleteCase` refuses it.
        frozen: v.optional(v.boolean()),
        input: v.string(),
        rubric: v.optional(v.string()),
        source: v.union(v.literal("manual"), v.literal("import"), v.literal("chat")),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_dataset_and_createdAt", ["datasetId", "createdAt"])
        .index("by_user", ["userId"]),

    evalDatasets: defineTable({
        caseCount: v.number(),
        createdAt: v.number(),
        description: v.optional(v.string()),
        judgeEnabled: v.boolean(),
        kind: vEvalDatasetKind,
        name: v.string(),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user_and_updatedAt", ["userId", "updatedAt"]),

    /**
     * One row per case per run (`evals/internal.ts`). `index` is the case's
     * position in the run's snapshot; the claim refuses a second row for the
     * same `(runId, index)`, which is what makes a retried action a no-op.
     */
    evalResults: defineTable({
        answer: v.optional(v.string()),
        caseId: v.id("evalCases"),
        checks: v.array(vEvalCheckResult),
        completedAt: v.optional(v.number()),
        costMicrodollars: v.optional(v.number()),
        error: v.optional(v.string()),
        faithfulness: v.optional(vJudgeVerdict),
        index: v.number(),
        input: v.string(),
        judge: v.optional(vJudgeVerdict),
        latencyMs: v.optional(v.number()),
        passed: v.optional(v.boolean()),
        retrieval: v.optional(vRetrievalMetrics),
        runId: v.id("evalRuns"),
        score: v.optional(v.number()),
        startedAt: v.number(),
        status: vEvalResultStatus,
        threadId: v.optional(v.string()),
        tokens: v.optional(v.number()),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_run_and_index", ["runId", "index"])
        .index("by_user", ["userId"]),

    evalRuns: defineTable({
        // The dataset's cases when the run started, in order. Bounded by MAX_CASES_PER_DATASET.
        caseIds: v.array(v.id("evalCases")),
        completedAt: v.optional(v.number()),
        costCapMicrodollars: v.number(),
        costMicrodollars: v.number(),
        createdAt: v.number(),
        datasetId: v.id("evalDatasets"),
        datasetKind: vEvalDatasetKind,
        error: v.optional(v.string()),
        judgeEnabled: v.boolean(),
        label: v.optional(v.string()),
        // The next case index to claim; the run is finished once it reaches `caseIds.length`.
        nextIndex: v.number(),
        // The creator's active organization — server-side, never from args — so a
        // skill shared with it resolves, after re-checking membership.
        organizationId: v.optional(v.string()),
        status: vEvalRunStatus,
        summary: v.optional(vEvalSummary),
        target: vEvalTarget,
        // Budget for the tokens of cases no cost was reported for (`evals/metrics.ts:nextCaseBudget`).
        tokenBudget: v.optional(v.number()),
        unpricedTokens: v.optional(v.number()),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user_and_status", ["userId", "status"])
        .index("by_dataset_and_createdAt", ["datasetId", "createdAt"]),

    // One queued Events webhook delivery (`public-api/event-webhook-deliveries.ts`): a matched log position (`kind` "event") or a
    // gap ("gap"). `status` is "pending", "delivered" or "abandoned"; `webhookId` is stable across its attempts.
    eventWebhookDeliveries: defineTable({
        attempts: v.number(),
        createdAt: v.number(),
        eventId: v.string(),
        firstAttemptAt: v.number(),
        // The attempt in flight: a claim is refused until it lapses. Optional, so rows written before it read as none in flight.
        inFlightUntil: v.optional(v.number()),
        keyHash: v.string(),
        kind: v.string(),
        lastError: v.string(),
        leaseUntil: v.number(),
        name: v.string(),
        nextAttemptAt: v.number(),
        seq: v.number(),
        status: v.string(),
        // The lifetime of the subscription that queued the row (`subscriptionLifetime` there). A row whose lifetime no live
        // subscription holds is an orphan: it is never claimed and is drained (`dispatchOn`).
        subscriptionLifetime: v.string(),
        timestamp: v.number(),
        updatedAt: v.number(),
        userId: v.string(),
        webhookId: v.string(),
    })
        .shardBy("userId")
        .index("by_status_nextAttemptAt", ["status", "nextAttemptAt"])
        // Settled rows by when they settled, for the retention purge.
        .index("by_status_updatedAt", ["status", "updatedAt"])
        .index("by_userId_keyHash", ["userId", "keyHash"])
        .index("by_userId_keyHash_lifetime_status_seq", ["userId", "keyHash", "subscriptionLifetime", "status", "seq"]),

    // The owner's approved callback hosts for Events webhooks (`auth/event-webhook-hosts.ts`). Written only from the owner's session.
    eventWebhookHosts: defineTable({
        createdAt: v.number(),
        host: v.string(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId_createdAt", ["userId", "createdAt"])
        .index("by_userId_host", ["userId", "host"])
        // The removal of a host reads its rows newest first (`auth/event-webhook-hosts.ts`).
        .index("by_userId_host_createdAt", ["userId", "host", "createdAt"]),

    // A host the owner removed: a merge that resumes after the removal skips it rather than copy the approval back. Cleared when the owner
    // approves the host again (`auth/event-webhook-hosts.ts`).
    eventWebhookRevocations: defineTable({
        createdAt: v.number(),
        host: v.string(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId_host", ["userId", "host"]),

    // An Events webhook subscription (`public-api/event-webhooks.ts`): one row per subscription key. The secret is encrypted
    // ("tool-keys") and never read back. `scanSeq` is the log position the subscription has been scanned to.
    eventWebhookSubscriptions: defineTable({
        argumentsKey: v.string(),
        createdAt: v.number(),
        expiresAt: v.number(),
        id: v.string(),
        keyHash: v.string(),
        minTimestamp: v.number(),
        name: v.string(),
        principal: v.string(),
        scanSeq: v.number(),
        secretCiphertext: v.string(),
        // A fresh random id for each lifetime of the subscription: set when a subscribe creates the row or renews an expired one, and
        // kept by a refresh of a live one. Its queued deliveries carry it, so a re-subscribe under the same key never claims the old ones.
        // Optional for the same reason: every subscribe that writes the row sets it, and the sweep neither scans nor sends a row that has none.
        subscriptionLifetime: v.optional(v.string()),
        updatedAt: v.number(),
        url: v.string(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId_keyHash", ["userId", "keyHash"])
        .index("by_expiresAt", ["expiresAt"]),

    // The verification handshake's cache (SEP-3415): one row per (principal, callback URL), valid until `verifiedUntil`.
    eventWebhookVerifications: defineTable({
        createdAt: v.number(),
        principal: v.string(),
        url: v.string(),
        userId: v.string(),
        verifiedUntil: v.number(),
    })
        .shardBy("userId")
        .index("by_userId_principal_url", ["userId", "principal", "url"]),

    /**
     * What a user sent through "Send feedback": a kind, their text, up to
     * `MAX_FEEDBACK_IMAGES` images (R2 keys under `feedback/<userId>/`) and,
     * when they agreed, the path of the page it was sent from.
     */
    feedback: defineTable({
        createdAt: v.number(),
        images: v.array(v.object({ contentType: v.string(), key: v.string(), size: v.number() })),
        kind: vFeedbackKind,
        message: v.string(),
        pagePath: v.optional(v.string()),
        userId: v.string(),
    })
        // `.global()`, not `.shardBy("userId")`: read across users by the admins.
        .global()
        .index("by_userId", ["userId"])
        // One user's rows oldest first, for the export; the admins read across users by time.
        .index("by_userId_createdAt", ["userId", "createdAt"])
        .index("by_createdAt", ["createdAt"])
        // The admins' list filtered to one kind, so a rare kind does not walk every newer row.
        .index("by_kind_createdAt", ["kind", "createdAt"]),

    files: defineTable({
        chatId: v.optional(v.string()),
        createdAt: v.optional(v.number()),
        folderId: v.optional(v.id("folders")),
        isGenerated: v.optional(v.boolean()),
        key: v.optional(v.string()),
        name: v.string(),
        nsfwScores: v.optional(v.object({ drawing: v.number(), hentai: v.number(), neutral: v.number(), porn: v.number(), sexy: v.number() })),
        nsfwStatus: v.optional(v.union(v.literal("pending"), v.literal("checking"), v.literal("safe"), v.literal("blocked"), v.literal("failed"))),
        organizationId: v.optional(v.string()),
        projectId: v.optional(v.string()),
        size: v.number(),
        tags: v.optional(v.array(v.string())),
        thumbnailStorageId: v.optional(v.string()),
        totalChunks: v.optional(v.number()),
        type: v.string(),
        updatedAt: v.optional(v.number()),
        url: v.optional(v.string()),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user_and_folder", ["userId", "folderId"])
        .index("by_key", ["key"])
        .index("by_chatId", ["chatId"])
        .index("by_user_and_chatId", ["userId", "chatId"])
        .index("by_organization_and_chatId", ["organizationId", "chatId"])
        .index("by_projectId", ["projectId"])
        .index("by_folderId", ["folderId"])
        .relations((r) => {
            return {
                folder: r.one("folders", { field: "folderId" }),
            };
        })
        .triggers((t) => auditTriggersFor(t, "files", AUDIT_TABLES["files"]!)),

    folders: defineTable({
        createdAt: v.number(),
        fileCount: v.optional(v.number()),
        lastSizeUpdate: v.optional(v.number()),
        name: v.string(),
        parentId: v.optional(v.id("folders")),
        totalSize: v.optional(v.number()),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_parent", ["parentId"])
        .index("by_user_and_parent", ["userId", "parentId"])
        .relations((r) => {
            return {
                children: r.many("folders", { field: "parentId" }),
                files: r.many("files", { field: "folderId" }),
                parent: r.one("folders", { field: "parentId" }),
            };
        })
        .triggers((t) => auditTriggersFor(t, "folders", AUDIT_TABLES["folders"]!)),

    followupSuggestions: defineTable({
        // False from the write until the reply's Text unit is taken: an uncharged row is never shown or read as cached. Unset on rows
        // from before this column, which were charged before they were written.
        charged: v.optional(v.boolean()),
        createdAt: v.number(),
        lastMessageId: v.string(),
        // The turn's `order` the suggestions were made for. A write for an older turn is refused, so a slow run cannot replace a newer cache. Unset on rows from before this column.
        order: v.optional(v.number()),
        // When the reply was created: between siblings of one turn, the newer reply's suggestions win. Unset on older rows.
        replyAt: v.optional(v.number()),
        suggestions: v.array(v.string()),
        threadId: v.string(),
        updatedAt: v.number(),
    })
        // One row per reply: a switched branch keeps its own suggestions, so the composer reads the reply on screen by id.
        .index("by_thread", ["threadId"])
        .index("by_thread_and_message", ["threadId", "lastMessageId"]),

    gatewayNotifications: defineTable({
        action: v.string(),
        currentValue: v.number(),
        isRead: v.boolean(),
        metric: v.string(),
        ruleId: v.string(),
        ruleName: v.string(),
        threshold: v.number(),
        triggeredAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId_isRead", ["userId", "isRead"]),

    gatewayUsageDeductions: defineTable({
        /**
         * `BillingMode` from `@neore/ai/gateway`; absent on rows from before BYOK
         * billing. Inline because codegen reads columns only as written here;
         * `auth/lib/gateway-credits.ts` pins it to the contract.
         */
        billingMode: v.optional(v.union(v.literal("platform"), v.literal("byok"), v.literal("custom"))),
        /** The call's FULL model cost — for BYOK, `creditsDeducted` is only the fee on it. */
        costMicrodollars: v.number(),
        createdAt: v.number(),
        creditsDeducted: v.number(),
        modelId: v.string(),
        orgId: v.optional(v.string()),
        requestId: v.string(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_requestId", ["requestId"])
        .index("by_userId", ["userId"]),

    gdprAuditLog: defineTable({
        action: v.string(),
        details: v.string(),
        performedBy: v.string(),
        timestamp: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user", ["userId"])
        .index("by_action", ["action"])
        .index("by_timestamp", ["timestamp"]),

    gdprConsent: defineTable({
        granted: v.boolean(),
        grantedAt: v.number(),
        purpose: v.string(),
        revokedAt: v.optional(v.number()),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user_and_purpose", ["userId", "purpose"])
        .triggers((t) => auditTriggersFor(t, "gdprConsent", AUDIT_TABLES["gdprConsent"]!)),

    gdprRequests: defineTable({
        completedAt: v.optional(v.number()),
        currentStep: v.optional(v.string()),
        downloadUrl: v.optional(v.string()),
        errorMessage: v.optional(v.string()),
        expiresAt: v.optional(v.number()),
        progress: v.optional(v.number()),
        requestedAt: v.number(),
        requestType: v.union(v.literal("export"), v.literal("deletion"), v.literal("access")),
        // An export's second file, the removed callback hosts (`public-api/gdpr.ts`); expires and is erased with `storageId`.
        revocationsStorageId: v.optional(v.string()),
        status: v.union(v.literal("pending"), v.literal("processing"), v.literal("completed"), v.literal("failed"), v.literal("cancelled")),
        storageId: v.optional(v.string()),
        userEmail: v.string(),
        userId: v.string(),
        // A deletion's confirmation mail is written in this language (`appLanguage` as it was when the request was made, since the settings
        // are gone by the time it is sent). Cleared wherever `userEmail` is.
        userLanguage: v.optional(v.string()),
        workflowId: v.optional(v.string()),
    })
        .shardBy("userId")
        .index("by_user_and_type", ["userId", "requestType"])
        // The deletion check (`usage/gdpr.ts` `deletionUnderwayOnPrimary`) reads one user's requests by type and status, so it finds
        // the blocking ones without reading the rest of the user's request history.
        .index("by_user_type_and_status", ["userId", "requestType", "status"])
        .index("by_expires", ["expiresAt"])
        .index("by_status_and_requestedAt", ["status", "requestedAt"])
        .index("by_status_and_expires", ["status", "expiresAt"]),

    // `tasks/` — a goal is a container with success criteria; its progress is
    // derived from its tasks, never stored.
    goals: defineTable({
        createdAt: v.number(),
        description: v.optional(v.string()),
        status: vGoalStatus,
        successCriteria: v.optional(v.string()),
        title: v.string(),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user_and_status", ["userId", "status"]),

    // One per user: the backfill's position over the owner's threads, and `completedAt` once every thread is indexed
    // (`chat/group/skill-index-backfill.ts`). Unset, readers scan as before.
    groupChatSkillIndex: defineTable({
        completedAt: v.optional(v.number()),
        cursor: v.optional(v.string()),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId", ["userId"]),

    // One row per (group chat, skill it names), kept by the `threads` triggers (`chat/group/skill-index.ts`): which of an owner's
    // group chats use a skill, without scanning their chats. Read only when the owner's `groupChatSkillIndex` row is complete.
    groupChatSkills: defineTable({
        skillId: v.string(),
        threadId: v.string(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user_and_skill", ["userId", "skillId"])
        .index("by_thread", ["threadId"]),

    // A routine run that waits for a pause of its bot or of everything to end (`triggers/held-runs.ts`).
    heldTriggerRuns: defineTable({
        // `executeTrigger`'s own arguments, replayed once on release.
        args: v.any(),
        createdAt: v.number(),
        // Hash of the delivery: a repeat is kept once.
        key: v.string(),
        triggerId: v.id("triggers"),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_createdAt", ["createdAt"])
        .index("by_triggerId_key", ["triggerId", "key"])
        .index("by_userId", ["userId"]),

    /**
     * Claim-once rows (`lib/claim-once.ts`): one per messenger event, trigger
     * webhook delivery or queue job that must happen at most once. `scope` names
     * the kind, `key` the instance. `leaseExpiresAt` is a deadline for the work;
     * past it and uncompleted, `onLapse` runs once. Purged past `expiresAt` by the cron tick;
     * `userId`-tagged rows are erased with the account.
     */
    idempotencyClaims: defineTable({
        claimedAt: v.number(),
        expiresAt: v.number(),
        key: v.string(),
        leaseExpiresAt: v.optional(v.number()),
        // Compensation for a lease that lapses uncompleted (`reapLapsedClaims`).
        onLapse: v.optional(v.object({ args: v.optional(v.string()), target: v.string() })),
        // What the guarded work produced, for a retry to pick up instead of doing it again (a title run's model answer).
        result: v.optional(v.string()),
        scope: v.string(),
        // The chat a saved `chat-start` claim holds the ids of: erased with it (`purgeClaimsOfThread`), so the ids never outlive it.
        threadId: v.optional(v.string()),
        userId: v.optional(v.string()),
    })
        .index("by_scope_key", ["scope", "key"])
        .index("by_scope_threadId", ["scope", "threadId"])
        .index("by_expiresAt", ["expiresAt"])
        .index("by_leaseExpiresAt", ["leaseExpiresAt"])
        .index("by_userId", ["userId"]),

    invitation: defineTable({
        // better-auth 1.7.3 writes `createdAt` on every invitation and `teamId`
        // when the invite targets a team (organization `teams.enabled`).
        // Optional only so the schema-drift gate reads it as additive; every
        // row better-auth inserts carries one.
        createdAt: v.optional(v.number()),
        email: v.string(),
        expiresAt: v.number(),
        inviterId: v.string(),
        organizationId: v.string(),
        role: v.optional(v.string()),
        status: v.string(),
        teamId: v.optional(v.string()),
    })
        .externallyManaged()
        .global()
        .index("email_organizationId_status", ["email", "organizationId", "status"])
        .index("organizationId_status", ["organizationId", "status"])
        .index("status", ["status"])
        .triggers((t) => auditTriggersFor(t, "invitation", AUDIT_TABLES["invitation"]!)),

    jwks: defineTable({
        // better-auth 1.7's jwt plugin records the signing algorithm alongside the
        // key pair. Same drift as `account.issuer` — added in a release after this
        // table was written by hand.
        alg: v.optional(v.string()),
        createdAt: v.number(),
        // Key rotation: `getJwks` filters on this plus a grace period.
        crv: v.optional(v.string()),
        expiresAt: v.optional(v.number()),
        privateKey: v.string(),
        publicKey: v.string(),
    })
        .externallyManaged()
        .global(),

    knowledgeChunks: defineTable({
        chunkIndex: v.number(),
        content: v.string(),
        embeddingId: v.optional(v.string()),
        fileId: v.id("knowledgeFiles"),
        metadata: v.optional(v.object({ pageNumber: v.optional(v.number()), sectionHeading: v.optional(v.string()), tableData: v.optional(v.boolean()) })),
        // Last page of the chunk, beside `metadata.pageNumber` (the first): kept out of `metadata`, whose shape is a stored-row contract.
        pageTo: v.optional(v.number()),
        tokenCount: v.optional(v.number()),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_fileId_chunkIndex", ["fileId", "chunkIndex"])
        .index("by_embeddingId", ["embeddingId"])
        .index("by_userId", ["userId"])
        // Keyword leg of hybrid retrieval (knowledge/hybrid.ts). FTS5 in the user's shard.
        .searchIndex("search_content", { field: "content", filterFields: ["userId"] }),

    // A thread or project → knowledge collection link (knowledge/collections.ts).
    // Written by the thread's or project's owner, on their shard; the collection
    // itself may be someone else's, shared with their organization.
    knowledgeCollectionLinks: defineTable({
        addedAt: v.number(),
        collectionId: v.id("knowledgeCollections"),
        projectId: v.optional(v.id("projects")),
        threadId: v.optional(v.id("threads")),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_threadId", ["threadId"])
        .index("by_projectId", ["projectId"])
        .index("by_collectionId", ["collectionId"])
        .index("by_userId", ["userId"]),

    // A named library of knowledge files. Global so organization members can list
    // and attach a shared one; its files stay on the owner's shard.
    // `organizationId` is set only while shared.
    knowledgeCollections: defineTable({
        createdAt: v.number(),
        description: v.optional(v.string()),
        name: v.string(),
        organizationId: v.optional(v.string()),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .global()
        .index("by_userId", ["userId"])
        .index("by_organizationId", ["organizationId"]),

    knowledgeFiles: defineTable({
        // Added from a sign-in not the owner's own (`callerSessionNotOwn`, `signInMarks`): not their words, so a run that reads a hit
        // from it marks its chat (`knowledge/retrieve.ts`). Set by the insert only, never cleared.
        addedByOthersAt: v.optional(v.number()),
        chunkCount: v.optional(v.number()),
        // Unset = uncategorised. Always one of the owner's own collections.
        collectionId: v.optional(v.id("knowledgeCollections")),
        createdAt: v.number(),
        error: v.optional(v.string()),
        // Where a document job is in its batches: the next passage to index, and what the passages before it leave for the ones after.
        ingestCursor: v.optional(
            v.object({
                chunkCount: v.number(),
                chunkInSlice: v.number(),
                headingAtSliceStart: v.optional(v.string()),
                slice: v.number(),
                sliceCount: v.number(),
                // Tables of the slices before this one, so an appended table keeps the number it has in the document.
                tablesBefore: v.number(),
            }),
        ),
        // Digest of what the last ingest read (bytes, parser version, settings): the same digest with chunks in place skips the ingest.
        ingestDigest: v.optional(v.string()),
        // The file id the document-jobs Worker writes under (`knowledge:<userId>:<rowId>`), stored once: a move can change the row's owner.
        ingestFileRef: v.optional(v.string()),
        // Set on a file a document job reads (`knowledge/job-state.ts`); such a row is never written by the parser. Never cleared.
        ingestJobId: v.optional(v.string()),
        // What the job's pages and index batches are read and cut with, fixed when it starts.
        ingestPinned: v.optional(v.object({ headings: v.boolean(), pages: v.boolean(), parserVersion: v.number() })),
        ingestProgress: v.optional(vKnowledgeIngestProgress),
        mimeType: v.string(),
        name: v.string(),
        organizationId: v.optional(v.string()),
        // Path inside an uploaded folder or a Notion export.
        relativePath: v.optional(v.string()),
        size: v.number(),
        // A web page added by URL; fetched by ingestion.
        sourceUrl: v.optional(v.string()),
        status: v.string(),
        // Object stored for a document added without the vault (knowledge/documents.ts).
        storageKey: v.optional(v.string()),
        summary: v.optional(v.string()),
        updatedAt: v.optional(v.number()),
        userId: v.string(),
        vaultFileId: v.optional(v.id("files")),
    })
        .shardBy("userId")
        .index("by_userId_status", ["userId", "status"])
        .index("by_userId_collectionId", ["userId", "collectionId"])
        .index("by_userId_storageKey", ["userId", "storageKey"])
        .index("by_vaultFileId", ["vaultFileId"]),

    knowledgeUploadReservations: defineTable({
        // The size the TUS create declared: counted against the quota until a finalize or the reap removes the row.
        bytes: v.number(),
        createdAt: v.number(),
        // The create found the document-jobs path open (`KNOWLEDGE_JOBS_FLAG`, binding, secret). The finalize reads it here, never the flag again.
        jobs: v.optional(v.boolean()),
        uploadId: v.string(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId_uploadId", ["userId", "uploadId"])
        .index("by_createdAt", ["createdAt"]),

    // Procedures the assistant saved after a multi-step or corrected run (`skills/learned.ts`): the user's own, never shared.
    // They are notes, not instructions: scrubbed when written, framed as data when shown to a model.
    learnedSkills: defineTable({
        // Why the row stopped being active: pushed out by the cap (`evicted`) or archived by the owner.
        archivedReason: v.optional(v.union(v.literal("evicted"), v.literal("owner"))),
        // One scope: a bot's, a project's, or neither (the user's own). Never both (`saveLearnedSkill`).
        botId: v.optional(v.id("bots")),
        createdAt: v.number(),
        // A sign-in not the owner's own (an admin acting as them, an extension's grant) changed it: not the owner's edit, so it does not lock the procedure.
        editedByImpersonator: v.optional(v.literal(true)),
        // When the run that made it, or the last one that read it, used it: the cap evicts the least recently used.
        lastUsedAt: v.number(),
        // Set by the owner's edit: capture never rewrites a locked procedure, and the cap never evicts one.
        lockedAt: v.optional(v.number()),
        projectId: v.optional(v.id("projects")),
        // The run it was drafted from.
        source: v.object({ at: v.number(), messageId: v.optional(v.id("messages")), threadId: v.id("threads") }),
        status: v.union(v.literal("active"), v.literal("archived")),
        steps: v.string(),
        title: v.string(),
        updatedAt: v.number(),
        useCount: v.number(),
        userId: v.string(),
        version: v.number(),
        whenToUse: v.string(),
    })
        .shardBy("userId")
        .index("by_userId_scope_lastUsed", ["userId", "botId", "projectId", "status", "lastUsedAt"])
        .index("by_userId_status", ["userId", "status", "lastUsedAt"]),

    /**
     * The Events log (`public-api/events-log.ts`): one row per run end and approval request, read by `events/poll`. `seq` is
     * one past the user's highest (`mcpEventWatermarks`); `eventId` is stable per upstream event; `data` is the payload as
     * JSON text. Kept seven days (`RETENTION_MS`); every expired row goes, the highest included.
     */
    mcpEvents: defineTable({
        createdAt: v.number(),
        data: v.string(),
        eventId: v.string(),
        name: v.string(),
        seq: v.number(),
        /** The thread the event concerns, as its payload names it: a thread's events are removed with the thread. */
        threadId: v.optional(v.string()),
        timestamp: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId_seq", ["userId", "seq"])
        .index("by_userId_eventId", ["userId", "eventId"])
        .index("by_userId_threadId", ["userId", "threadId"])
        .index("by_createdAt", ["createdAt"]),

    /**
     * The highest `seq` a user's Events log has issued. Kept apart from the rows, so retention can delete every event and the
     * sequence still never restarts. One row per user; removed with the user (`public-api/gdpr.ts`).
     */
    mcpEventWatermarks: defineTable({
        /** The highest seq the retention sweep has expired for this user. A poll reports a gap only behind it: a chat's removal leaves none. */
        prunedThrough: v.optional(v.number()),
        seq: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId", ["userId"]),

    // An OAuth client the person registered themselves at the authorization server of one of their own MCP servers: the client id
    // and an optional client secret (ciphertext, `connectors/lib/token-crypto.ts`; never returned, exported or logged). Keyed by
    // server name AND url, like a grant. No audit triggers: a history snapshot would outlive the row with the ciphertext in it.
    mcpOAuthClients: defineTable({
        clientId: v.string(),
        createdAt: v.number(),
        encryptedClientSecret: v.optional(v.string()),
        serverName: v.string(),
        serverUrl: v.string(),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user_and_server", ["userId", "serverName"]),

    // An OAuth grant for one of the user's own MCP servers
    // (`aiUserPreferences.mcpServers`), keyed by server name AND url: a grant
    // for a server whose URL was since edited is never sent to the new URL.
    // Same token shape as `userConnectors` (`connectors/lib/token-crypto.ts`).
    mcpServerGrants: defineTable({
        accountLabel: v.optional(v.string()),
        connectedAt: v.number(),
        encryptedTokens: v.string(),
        hasRefreshToken: v.boolean(),
        lastError: v.optional(v.string()),
        // Last time a run took a token from this grant, stamped at most once an hour (`connectors/lib/grant-runtime.ts`); the background refresh skips a grant nobody has used lately.
        lastUsedAt: v.optional(v.number()),
        oauthClient: vOAuthClientRecord,
        // When the background refresh last picked this grant up, so a failed attempt waits (`connectors/refresh-sweep.ts`).
        refreshAttemptedAt: v.optional(v.number()),
        // Until when one caller holds the right to exchange this grant's refresh token, so a run and the background refresh never both spend it (`connectors/store.ts#claimRefreshLease`).
        refreshLeaseUntil: v.optional(v.number()),
        // The refreshes in a row the provider refused, and when the first was: after a day of them the grant is over (`connectors/lib/refresh-timing.ts#isRefusedForGood`).
        refreshRefusals: v.optional(v.object({ count: v.number(), since: v.number() })),
        scopes: v.array(v.string()),
        serverName: v.string(),
        serverUrl: v.string(),
        status: v.union(v.literal("connected"), v.literal("disconnected"), v.literal("expired"), v.literal("error")),
        tokenExpiresAt: v.optional(v.number()),
        // Authorization-server hosts on ANOTHER site than `serverUrl` that the
        // user explicitly trusted when signing in (`connectors/lib/authorization-server-site.ts`).
        trustedAuthorizationServerHosts: v.optional(v.array(v.string())),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user_and_server", ["userId", "serverName"]),

    member: defineTable({
        createdAt: v.number(),
        organizationId: v.string(),
        role: v.string(),
        userId: v.string(),
    })
        .externallyManaged()
        .global()
        .index("organizationId_userId", ["organizationId", "userId"])
        .index("organizationId_role", ["organizationId", "role"])
        .index("userId", ["userId"])
        .triggers((t) => auditTriggersFor(t, "member", AUDIT_TABLES["member"]!)),

    memberCredits: defineTable({
        creditOverride: v.optional(v.number()),
        memberId: v.string(),
        organizationId: v.string(),
        resetAt: v.optional(v.number()),
        usedCredits: v.optional(v.number()),
        userId: v.string(),
    })
        .global()
        .index("organizationId_userId", ["organizationId", "userId"])
        .index("memberId", ["memberId"])
        .triggers((t) => auditTriggersFor(t, "memberCredits", AUDIT_TABLES["memberCredits"]!)),

    memories: defineTable({
        // Unset = the user's own memory, visible to every chat. Set = the memory of one bot:
        // only that bot reads it, and its extraction never merges into the user's memories.
        botId: v.optional(v.id("bots")),
        confidence: v.optional(v.number()),
        embeddingId: v.optional(v.string()),
        // The day or days the event happens, local `YYYY-MM-DD` (`memory/dates.ts`).
        eventEnd: v.optional(v.string()),
        eventStart: v.optional(v.string()),
        // Where the memory was learned: a short verbatim quote of the user's own words and the message they were in.
        // Replaced whole when newer evidence revises the memory. See `memory/evidence.ts`.
        evidence: v.optional(vMemoryEvidence),
        importance: v.optional(v.number()),
        // The assistant an `imported` memory was brought in from (`memory/import.ts`).
        importedFrom: v.optional(v.union(v.literal("chatgpt"), v.literal("claude"), v.literal("gemini"), v.literal("other"))),
        // Last time evidence confirmed the memory (a restatement, a reflection
        // merge, a user edit). Unset reads as `updatedAt` — see `memory/taxonomy.ts`.
        lastConfirmedAt: v.optional(v.number()),
        memory: v.string(),
        // The organization the memory was learned in (the space of the chat that taught it, `memory/organization-scope.ts`).
        // Unset = the person's own memory, usable in every chat. Set = used only in a run in that organization, by a current
        // member: it is never injected, searched, merged, revised or compressed outside it.
        organizationId: v.optional(v.string()),
        // When a sign-in not the owner's own (an admin acting as them, a browser extension's grant) first wrote its text, or that of a row
        // compressed, promoted or merged into it. A run that reads it marks its chat (`agent/others-words-mark.ts`). Never cleared.
        othersWroteAt: v.optional(v.number()),
        // Pinned by the user: nightly reflection never decays, retires or merges it away.
        pinned: v.optional(v.boolean()),
        // Set = the memory of one project, read only in chats that run in it. Never set beside `botId`
        // (`insertMemory`). Nothing writes or reads it yet: its indexes build first.
        projectId: v.optional(v.id("projects")),
        // When and why the row stopped being a current memory (`memory/retired.ts`); set beside `supersededBy` by
        // `supersedeMemory`, cleared by a bring-back. A row retired before these columns has `retiredAt` from the
        // `backfill-memory-retired-at` migration and no reason.
        // When the person last brought the row back from retirement: reflection and compression leave it alone for a while
        // (`RESTORED_PROTECTION_MS`).
        restoredAt: v.optional(v.number()),
        retiredAt: v.optional(v.number()),
        retiredReason: v.optional(
            v.union(
                v.literal("revised"),
                v.literal("merged"),
                v.literal("compressed"),
                v.literal("expired"),
                v.literal("decayed"),
                v.literal("contradicted"),
                // Reflection found it only restated an older row, which stands (a belief revision's IGNORE).
                v.literal("duplicate"),
                // Mentioned once and never confirmed for 60 days (`memory/reflection-logic.ts#retiresUnconfirmed`).
                v.literal("unconfirmed"),
            ),
        ),
        source: v.optional(
            v.union(v.literal("auto"), v.literal("manual"), v.literal("compressed"), v.literal("reflection"), v.literal("imported"), v.literal("requested")),
        ),
        // The distinct sources that stated or confirmed the memory (a message, an import's app), capped: the evidence
        // status reads its count (`memory/evidence-status.ts`). Unset on a row saved before it was kept.
        sourceKeys: v.optional(v.array(v.string())),
        supersededBy: v.optional(v.id("memories")),
        supersedes: v.optional(v.id("memories")),
        threadId: v.optional(v.id("threads")),
        // The taxonomy — see `memory/taxonomy.ts`.
        type: v.union(v.literal("identity"), v.literal("preference"), v.literal("context"), v.literal("activity"), v.literal("experience")),
        updatedAt: v.optional(v.number()),
        userId: v.optional(v.string()),
        // Last local day the fact holds; after it the memory is not injected and reflection retires it.
        validUntil: v.optional(v.string()),
        version: v.optional(v.number()),
    })
        .shardBy("userId")
        .index("threadId", ["threadId"])
        .index("embeddingId", ["embeddingId"])
        .index("by_userId_type", ["userId", "type"])
        .index("by_userId_supersededBy", ["userId", "supersededBy"])
        // Retired rows, newest retirement first (Memory settings, "Retired"); an active row has no `retiredAt`.
        .index("by_userId_retiredAt", ["userId", "retiredAt"])
        // A scope's rows read directly: the user's own (`botId` null) or one bot's. `type` keeps
        // the type-first order the old by_userId_type read had, so a window still keeps preferences.
        .index("by_userId_botId", ["userId", "botId", "type"])
        // The same scope, active rows only: superseded history never enters a read. `supersededBy` is null for an active row.
        .index("by_userId_botId_active", ["userId", "botId", "supersededBy", "type"])
        // The whole scope pair (`botId`, `projectId`), in the same orders as the two above, which they replace.
        .index("by_userId_scope", ["userId", "botId", "projectId", "type"])
        .index("by_userId_scope_active", ["userId", "botId", "projectId", "supersededBy", "type"])
        // Keyword leg of memory retrieval (memory/retrieve.ts), one lookup per salient term. FTS5 in the user's shard;
        // its shadow tables are `memories__fts_search_memory_text_*`, which no other index of this table owns.
        .searchIndex("search_memory_text", { field: "memory", filterFields: ["userId"] }),

    // Cleanup a memory write could not finish, written in the same commit as the work that left it so the reference
    // survives a retry that cannot be scheduled or runs out (`memory/functions.ts`, `runMemoryCleanup`).
    // `vector`: the embedding of a retired or deleted memory whose delete failed. `chain`: the ids still to walk of a
    // delete's older versions, after the first write used its budget. `digests`: the deleted ids still to take out of the
    // rest of the user's reflection digests (`ids`, from `cursor` on). A scheduler job on the owner's shard works each
    // record at its `dueAt`; the housekeeping sweep arms any record that is due and has no live job.
    memoryCleanups: defineTable({
        // Steps that failed. At the cap the record keeps its row and its `dueAt` moves out of reach.
        attempts: v.optional(v.number()),
        // `digests`: where the walk over the user's digests goes on, the pagination cursor of the last page read. It names
        // positions by value (`createdAt`, then the row's own id), so rows that share a `createdAt` are not read twice or skipped.
        cursor: v.optional(v.string()),
        // When the record is next worked: after a grace period at first, after a backoff once a step failed.
        dueAt: v.number(),
        embeddingId: v.optional(v.string()),
        frontier: v.optional(v.array(v.id("memories"))),
        // `digests`: the deleted memories' ids. `chain`, from a guest merge: the rows it did not copy, taken out of the digests too.
        ids: v.optional(v.array(v.string())),
        kind: v.union(v.literal("vector"), v.literal("chain"), v.literal("digests")),
        // @deprecated, unused: nothing writes or reads it (every walk prunes digests by one rule). It stays because stored cleanup
        // records may still hold it, and `prepare:deploy` blocks dropping the column as a breaking change; it can go once no
        // record holds it (a record is deleted when its walk ends).
        listedOnly: v.optional(v.boolean()),
        memoryId: v.optional(v.string()),
        // `chain` and `digests`: when the delete began, kept through every continuation. The walks over the user's digests read
        // only digests written by then; a later one went through `saveMemoryDigest`'s own checks.
        startedAt: v.optional(v.number()),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_dueAt", ["dueAt"])
        .index("by_embeddingId", ["embeddingId"])
        .index("by_userId", ["userId"]),

    // One nightly-reflection digest ("what I learned today") per run. See `memory/reflection.ts`.
    memoryDigests: defineTable({
        createdAt: v.number(),
        dismissedAt: v.optional(v.number()),
        // Memories learned or changed that day, as they read at digest time.
        learned: v.array(v.object({ memory: v.string(), memoryId: v.string(), type: v.string() })),
        // Local calendar day (`YYYY-MM-DD`, the user's timezone) the digest covers.
        localDay: v.string(),
        // The memories the summary was written from (the prompt's share of the day's, merge members, promotion sources). A delete
        // of one drops the summary. Absent on a digest saved before it was stored, or with more than a save checks: such a
        // summary goes on any delete of the user's memories.
        sourceIds: v.optional(v.array(v.string())),
        stats: v.object({
            contradictionsResolved: v.number(),
            decayed: v.number(),
            merged: v.number(),
            newMemories: v.number(),
            promoted: v.number(),
            retired: v.number(),
        }),
        summary: v.string(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId_createdAt", ["userId", "createdAt"]),

    // The parsed, redacted entries of one job's batch. Never the raw file; deleted when the job ends.
    memoryImportBatches: defineTable({
        entries: v.array(
            v.object({
                memory: v.string(),
                type: v.union(v.literal("identity"), v.literal("preference"), v.literal("context"), v.literal("activity"), v.literal("experience")),
            }),
        ),
        index: v.number(),
        jobId: v.id("memoryImportJobs"),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_jobId_index", ["jobId", "index"])
        .index("by_userId", ["userId"]),

    // One background import of a large memory file. The job reads its parsed entries from `memoryImportBatches`, one
    // batch per queue message, and drops them when it ends. See `memory/import-job.ts`.
    memoryImportJobs: defineTable({
        batchCount: v.number(),
        // The batch a delivery claimed, so a redelivery of the same batch finds the claim taken.
        claimedBatch: v.optional(v.number()),
        createdAt: v.number(),
        done: v.number(),
        duplicates: v.number(),
        error: v.optional(v.string()),
        imported: v.number(),
        invalid: v.number(),
        // The batch that runs next; only that batch may be claimed.
        nextBatch: v.number(),
        // The file came from a sign-in not the owner's own (an admin acting as them, a browser extension's grant): every batch's rows are
        // marked (`memories.othersWroteAt`).
        othersWrote: v.optional(v.literal(true)),
        status: v.union(v.literal("preparing"), v.literal("queued"), v.literal("running"), v.literal("done"), v.literal("failed")),
        tooLong: v.number(),
        // Entries read from the file: kept, duplicate, too long and invalid.
        total: v.number(),
        updated: v.number(),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId_createdAt", ["userId", "createdAt"]),

    // Per-user scheduling state for nightly reflection. See `memory/reflection.ts`.
    memoryReflectionState: defineTable({
        lastActiveAt: v.number(),
        lastRunAt: v.optional(v.number()),
        // Local day of the last run, so a delayed or duplicated job runs at most once a night.
        lastRunLocalDay: v.optional(v.string()),
        scheduledFor: v.optional(v.number()),
        scheduledJobId: v.optional(v.string()),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId", ["userId"]),
    messages: defineTable({
        agentName: v.optional(v.string()),
        // On a row made by a fork (`agent/messages.ts#cloneMessageBatch`): the id of the source row it copies. A batch skips a source row
        // whose id is already here, so a copy resumed or split across mutations never doubles or drops a row, even when imported replies
        // share one (order, stepOrder). Server-only; unset on every other row.
        copiedFromMessageId: v.optional(v.string()),
        // Display time in ms (an imported message keeps its source time). Never an ordering
        // key: rows are ordered by (order, stepOrder). Unset on rows from before this column.
        createdAt: v.optional(v.number()),
        embeddingId: v.optional(v.string()),
        error: v.optional(v.string()),
        fileIds: v.optional(v.array(v.id("chatFiles"))),
        finishReason: v.optional(v.string()),
        // Whether the run that wrote this row ran on the device, stamped when the run finishes (`agent/followup-suggestions.ts`).
        // Unset on rows from before the stamp, which fall back to the endpoint's current type.
        localRun: v.optional(v.boolean()),
        // In a shared thread, the person whose sensitive terms the row's text was masked with (`chat/lib/sensitive-terms.ts`): the row
        // holds placeholders, and only that person's own reads restore them. Server-only (`SERVER_ONLY_MESSAGE_COLUMNS`); unset on a private
        // thread's rows and on every row written before the field.
        maskOwner: v.optional(v.string()),
        message: v.optional(v.any()),
        model: v.optional(v.string()),
        order: v.number(),
        // As `typedHere`, of a prompt that holds a command its owner picked from the agent's list besides: the agent names those, so it is not typed text, but sending it
        // is the owner's own word all the same (`acp/lib/send-turn.ts`).
        ownHere: v.optional(v.boolean()),
        // In-thread branching (regenerate / edit alternatives). Set only on a row
        // whose parent is NOT the row just before it in (order, stepOrder) —
        // `"root"` for a top-level sibling. Unset means "the previous row", which
        // is how every row written before branching existed reads as one line.
        // See `agent/branch-tree.ts`.
        parentMessageId: v.optional(v.string()),
        provider: v.optional(v.string()),
        providerMetadata: v.optional(v.any()),
        providerOptions: v.optional(v.any()),
        reasoning: v.optional(v.string()),
        reasoningDetails: v.optional(v.any()),
        // The run that wrote the row (its stream id). Every row of one reply shares it, so a call keeps its identity
        // when the reply's rows are merged, and a regenerated or group reply, which has its own run, is told apart.
        replyId: v.optional(v.string()),
        // Memories injected into the system prompt for this reply — the "why was
        // this used" view (`memory/functions.ts#getMessageMemoryUsage`).
        retrievedMemories: v.optional(v.array(v.object({ memoryId: v.string(), score: v.number() }))),
        sources: v.optional(v.any()),
        // Group chat: the participant (skill id) that wrote this row. `agentName`
        // holds its display name. See `chat/group/`.
        speakerSkillId: v.optional(v.string()),
        status: v.string(),
        stepOrder: v.number(),
        text: v.optional(v.string()),
        threadId: v.id("threads"),
        tool: v.boolean(),
        // A prompt of a chat on a computer its owner provably typed: in the agent's window on that computer, or in the web app's or the phone's
        // composer in their own sign-in. Unset means not typed (a hook's prompt, an imported turn, an older app, a row from before the column).
        // Server-only; a copy of the row does not carry it.
        typedHere: v.optional(v.boolean()),
        // What the person typed into a user message (`agent/shared.ts#typedTextColumn`: no attachment, quote or placeholder),
        // written beside `text` on insert, edit and rewrite. Only the composer's prompt search reads it, through
        // `typed_text_search`; `text` stays the message as it was sent. Unset on every other row.
        typedText: v.optional(v.string()),
        usage: v.optional(
            v.object({
                cachedInputTokens: v.optional(v.number()),
                cacheReadTokens: v.optional(v.number()),
                cacheWriteTokens: v.optional(v.number()),
                completionTokens: v.optional(v.number()),
                durationMs: v.optional(v.number()),
                promptTokens: v.optional(v.number()),
                reasoningTokens: v.optional(v.number()),
                totalTokens: v.optional(v.number()),
                ttftMs: v.optional(v.number()),
            }),
        ),
        userId: v.optional(v.string()),
        warnings: v.optional(v.any()),
    })
        .shardBy("userId")
        .index("threadId_status_tool_order_stepOrder", ["threadId", "status", "tool", "order", "stepOrder"])
        .index("by_threadId_order_stepOrder", ["threadId", "order", "stepOrder"])
        // Explicit branch children (`agent/branch-rows.ts`), so a branched
        // thread's path and siblings resolve without loading the whole thread.
        .index("by_threadId_parentMessageId", ["threadId", "parentMessageId"])
        .index("embeddingId_threadId", ["embeddingId", "threadId"])
        // Every author on this shard, and all that one of them wrote, in the chats and in the copies made of them (`agent/deleted-authors.ts`).
        .index("by_userId", ["userId"])
        // Whose sensitive terms masked which rows: an edit by somebody else keeps the mask (`branches.ts#saveEditedSibling`).
        .index("by_maskOwner", ["maskOwner"])
        .searchIndex("text_search", { field: "text", filterFields: ["userId", "threadId"] })
        .searchIndex("typed_text_search", { field: "typedText", filterFields: ["userId"] })
        // A deleted user turn can drop its thread below the palette search's turn gate (`agent/thread-search-triggers.ts`).
        .triggers((t) => {
            return { ...threadSearchMessageTriggers(t), ...othersWordsMessageTriggers(t) };
        })
        .relations((r) => {
            return {
                thread: r.one("threads", { field: "threadId" }),
            };
        }),
    // A deleted connection whose settings are not all cleared yet (`messenger/delivery-clearing.ts`): the row is gone, so this is
    // what the housekeeping sweep finds to finish the job. Removed with the last setting; erased with the account.
    messengerClearings: defineTable({
        // When the sweep last looked at this record (0 before it did, which every insert sets): it reads the least recently looked at
        // first, so a record that keeps being skipped or failing cannot starve the ones behind it.
        attemptedAt: v.optional(v.number()),
        connectionId: v.id("messengerConnections"),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_attemptedAt", ["attemptedAt"])
        .index("by_connectionId", ["connectionId"])
        .index("by_userId", ["userId"]),
    messengerConnections: defineTable({
        connectedAt: v.number(),
        // Set while the routines and tasks that named this connection are still being cleared after it was unpaired: it is not
        // deliverable and cannot be paired again until the last batch is done (`messenger/delivery-clearing.ts`).
        deliveryClearing: v.optional(v.boolean()),
        // With `deliveryClearing`: when that unpairing began. It names the clearing episode: a queued job clears only the episode it
        // was queued for.
        deliveryClearingEpisode: v.optional(v.number()),
        /**
         * The paired chat is one-to-one: set when the pairing message (or a later one from the paired chat) said so.
         * Only a one-to-one chat is ever sent an owner-initiated message (`messenger/outbound.ts`); absent = not known, refused.
         */
        direct: v.optional(v.boolean()),
        displayName: v.optional(v.string()),
        lastMessageAt: v.optional(v.number()),
        metadata: v.optional(v.any()),
        pairingCodeExpiresAt: v.optional(v.number()),
        /** SHA-256 of the one-time `/pair` code (`messenger/lib/pairing.ts`); never the code itself. */
        pairingCodeHash: v.optional(v.string()),
        platform: v.union(
            v.literal("telegram"),
            v.literal("slack"),
            v.literal("discord"),
            v.literal("whatsapp"),
            v.literal("line"),
            v.literal("feishu"),
            v.literal("teams"),
            v.literal("wechat"),
        ),
        platformChatId: v.optional(v.string()),
        platformUserId: v.optional(v.string()),
        platformUsername: v.optional(v.string()),
        /**
         * Tools for this connection's replies (`messenger/lib/reply-tools.ts`).
         * Absent = off. `groups` absent = every group; unknown names are ignored.
         */
        replyTools: v.optional(v.object({ enabled: v.boolean(), groups: v.optional(v.array(v.string())) })),
        status: v.union(v.literal("active"), v.literal("paused"), v.literal("disconnected")),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user_and_platform", ["userId", "platform"])
        .index("by_platform_and_chatId", ["platform", "platformChatId"])
        .index("by_platform_and_userId", ["platform", "platformUserId"])
        .index("by_status", ["status"]),

    // One step of a workflow run (`workflow/engine.ts`). `claimId` names the one delivery that may finish a running step;
    // `dueAt` is when the sweep looks at an open step again: a queued one to send once more, a running one as lost, a waiting
    // one to go on.
    nodeExecutions: defineTable({
        // The branch a branch step chose.
        branchId: v.optional(v.string()),
        // The daily limits an agent step's unit was taken from, and when each window ends: what a refund gives back.
        charge: v.optional(v.object({ keys: v.array(v.string()), windowEnds: v.array(v.number()) })),
        claimId: v.optional(v.string()),
        completedAt: v.optional(v.number()),
        dueAt: v.optional(v.number()),
        error: v.optional(v.string()),
        executionId: v.id("workflowExecutions"),
        // The step is `ready` but a limit is full; the next step that ends sends its job (`workflow/engine.ts`).
        held: v.optional(v.boolean()),
        input: v.optional(v.any()),
        nodeId: v.string(),
        nodeType: v.string(),
        output: v.optional(v.any()),
        // The person's shared limit this step counts against (`workflowPools`).
        pool: v.optional(v.string()),
        // An agent step's instructions as they were sent, with secrets redacted, and the chat it ran in.
        prompt: v.optional(v.string()),
        // What an ask step put to its owner, with its placeholders filled.
        question: v.optional(v.object({ allowText: v.boolean(), choices: v.array(v.string()), text: v.string() })),
        startedAt: v.optional(v.number()),
        status: vNodeStatus,
        threadId: v.optional(v.string()),
        usage: v.optional(v.object({ completionTokens: v.number(), promptTokens: v.number(), totalTokens: v.number() })),
        userId: v.optional(v.string()),
        // What the step sets for the ones after it besides its output (an advanced-controls step's parameters).
        variables: v.optional(v.record(v.string(), v.string())),
    })
        .index("by_execution_and_node", ["executionId", "nodeId"])
        .index("by_status_and_dueAt", ["status", "dueAt"]),

    // The notification inbox (`notifications/`): one row per event for its
    // user, written only through `notify()`. `title` is the SUBJECT (a task's
    // title); the UI words what happened from `type` + `outcome`. Pruned after
    // 30 days by the housekeeping sweep.
    notifications: defineTable({
        ...notificationInputFields,
        createdAt: v.number(),
        readAt: v.optional(v.number()),
    })
        .shardBy("userId")
        .index("by_userId_createdAt", ["userId", "createdAt"])
        .index("by_userId_readAt_createdAt", ["userId", "readAt", "createdAt"])
        .index("by_userId_dedupeKey", ["userId", "dedupeKey"])
        .index("by_createdAt", ["createdAt"]),

    // One open connector OAuth flow. `state` is the SHA-256 of the value sent to
    // the provider; `flow` carries what completion needs (PKCE verifier and any
    // DCR client secret encrypted). Single-use: completion deletes the row.
    oauthStates: defineTable({
        // RFC 9207: the server advertised `iss` on its responses, so the callback refuses one without it.
        authorizationResponseIssParameterSupported: v.optional(v.boolean()),
        // Legacy target encoding (a slug, or `mcp:<name>` plus `mcpServer`), read
        // only for rows written before `target`; new rows carry `target` alone.
        connectorSlug: v.optional(v.string()),
        expiresAt: v.number(),
        flow: v.optional(vOAuthFlow),
        mcpServer: v.optional(v.object({ name: v.string(), url: v.string() })),
        // Where the callback page sends the browser after sign-in: a chat path judged when the flow began (`connectors/lib/return-to.ts`), never read from the callback request.
        returnTo: v.optional(v.string()),
        state: v.string(),
        target: v.optional(vOAuthTarget),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_state", ["state"])
        .index("by_expiresAt", ["expiresAt"])
        .index("by_userId", ["userId"]),

    organization: defineTable({
        allowedModels: v.optional(v.array(v.string())),
        baseTier: v.optional(v.union(v.literal("free"), v.literal("pro"), v.literal("enterprise"))),
        billingEmail: v.optional(v.string()),
        createdAt: v.number(),
        creditsPerUser: v.optional(v.number()),
        /** Set by the Creem webhook for the organization's Team subscription; the portal opens on it. */
        creemCustomerId: v.optional(v.string()),
        /**
         * The owner who PAID for Team, written by the webhook with `creemCustomerId`
         * (from the checkout's metadata). Creem keys a customer by email, so
         * `creemCustomerId` is that person's own Creem customer (their personal Pro,
         * invoices, payment method); only they may open the portal on it.
         */
        creemPurchaserId: v.optional(v.string()),
        /** The Creem subscription that set `baseTier`; a cancel of any other one leaves the tier alone. */
        creemSubscriptionId: v.optional(v.string()),
        logo: v.optional(v.string()),
        metadata: v.optional(v.string()),
        monthlyCredits: v.optional(v.number()),
        name: v.string(),
        ownerId: v.optional(v.string()),
        slug: v.optional(v.string()),
        /** When Team last ended (`billing/team-ended.ts`), whoever ended it; `null` once the organization has Team again. */
        teamEndedAt: v.optional(v.union(v.number(), v.null())),
    })
        .externallyManaged()
        .global()
        // The Team plans a user pays for (account deletion cancels them; the
        // delete-account dialog warns about them), found even after the payer
        // left the organization.
        .index("creemPurchaserId", ["creemPurchaserId"])
        .index("name", ["name"])
        .index("slug", ["slug"])
        .triggers((t) => auditTriggersFor(t, "organization", AUDIT_TABLES["organization"]!)),

    /**
     * An organization's audit log (`organization-security/audit-record.ts`), written only while its owner keeps one. Ids and fixed
     * words: no name, address, title, key or text a person typed; names are looked up when an owner reads it. Kept 12 months.
     */
    organizationAuditEvents: defineTable({
        /** A user id, `system`, `support` (never which administrator) or `deleted-user`. */
        actorId: v.string(),
        at: v.number(),
        /** One row per event and organization, however often the job that writes it runs. */
        eventKey: v.string(),
        from: v.optional(v.string()),
        itemId: v.optional(v.string()),
        kind: v.string(),
        organizationId: v.string(),
        subjectId: v.optional(v.string()),
        to: v.optional(v.string()),
        viaSupport: v.optional(v.boolean()),
    })
        .global()
        .index("actorId_and_at", ["actorId", "at"])
        .index("at", ["at"])
        .index("eventKey", ["eventKey"], { unique: true })
        .index("organizationId_and_at", ["organizationId", "at"])
        .index("subjectId_and_at", ["subjectId", "at"]),

    /**
     * The domains an organization says are its own (`organization-security/domains.ts`), proved by a DNS record. Also read through
     * better-auth's adapter (`auth/organization-sso.ts`), so its columns are part of that plugin's schema.
     */
    organizationDomains: defineTable({
        createdAt: v.number(),
        domain: v.string(),
        organizationId: v.string(),
        /** When the daily check first found a proved domain's record gone; unset again once it is back (`organization-security/domain-recheck.ts`). */
        proofMissingSince: v.optional(v.number()),
        /** The random part of the DNS record that proves it. */
        token: v.string(),
        verifiedAt: v.optional(v.number()),
        /** `domain` again once it is proved. Unique, so a domain is one organization's at a time, while anybody may list it. */
        verifiedDomain: v.optional(v.string()),
    })
        .externallyManaged()
        .global()
        .index("organizationId", ["organizationId"])
        .index("verifiedDomain", ["verifiedDomain"], { unique: true }),

    /**
     * People an owner removed from an organization: their address is still of its domain, so without this row they could join again by
     * themselves (`auth/domain-join.ts`). An invitation they accept takes it away.
     */
    organizationExclusions: defineTable({
        /** Who, by a keyed digest of their address (`auth/lib/excluded-address.ts`): it also finds them with a new account. */
        addressDigest: v.string(),
        createdAt: v.number(),
        organizationId: v.string(),
        /** Their account, until it is erased. The row then lapses 12 months after the removal (`organization-security/erase.ts`). */
        userId: v.optional(v.string()),
    })
        .externallyManaged()
        .global()
        .index("organizationId_addressDigest", ["organizationId", "addressDigest"], { unique: true })
        .index("userId", ["userId"]),

    organizationPolicies: defineTable({
        // The policy as canonical JSON text, written only after `auth/lib/organization-policy.ts`
        // accepted it. Text, not a typed object, so the parser stays the one place that knows its shape.
        document: v.string(),
        organizationId: v.string(),
        // When the document's `retention` last changed: a notice a member got before it was about another window (`chat/archive-retention.ts`).
        retentionChangedAt: v.optional(v.number()),
        // Moves on every write, so a reader can tell a newer policy from the one it holds.
        revision: v.number(),
        schemaVersion: v.number(),
        updatedAt: v.number(),
    })
        .global()
        .index("organizationId", ["organizationId"])
        .triggers((t) => auditTriggersFor(t, "organizationPolicies", AUDIT_TABLES["organizationPolicies"]!)),

    // The exclusive admission for an organization's FIRST policy row (`auth/organization-policy.ts#setOrganizationPolicy`). The policy
    // index is not unique, and the create claim lives on the writer's own shard, so two owners on different shards could both read no
    // row and both insert. A global table gives one exclusive admission: this unique key, whose second insert the database refuses. A
    // new table, so it adds no constraint to rows already at rest.
    organizationPolicyCreations: defineTable({
        createdAt: v.number(),
        organizationId: v.string(),
    })
        .global()
        .index("organizationId", ["organizationId"], { unique: true }),

    /**
     * What an organization asks of its members' sign-ins (`organization-security/`). One row per organization that set any
     * rule: the unique key is what refuses a second owner's first save. Read raw from D1 by the Worker on every request of a
     * member, so a column's name is part of `access-reader.ts` too.
     */
    organizationSecurity: defineTable({
        /** When the owner turned the audit log on; unset keeps none (`organizationAuditEvents`). */
        auditLogSince: v.optional(v.number()),
        /** People with an address of a proved domain may join by themselves (`auth/domain-join.ts`). */
        domainJoin: v.optional(v.boolean()),
        /** The address ranges members may work from, as `organization-security/ip-ranges.ts#canonicalRange` writes them. */
        ipRanges: v.optional(v.array(v.string())),
        organizationId: v.string(),
        // Moves on every write, so a screen never overwrites a change it did not see.
        revision: v.number(),
        /** How many hours a sign-in is good for. */
        sessionMaxHours: v.optional(v.number()),
        /** `strong`: a second factor or single sign-on. `sso`: the organization's own identity provider. */
        signInRule: v.optional(v.union(v.literal("strong"), v.literal("sso"))),
        updatedAt: v.number(),
    })
        .global()
        .index("organizationId", ["organizationId"], { unique: true }),

    // The outbox for opt-in task-outcome mail (`notifications/task-email.ts`): written
    // in `notify()`'s own transaction, one row per inbox row, sent by the housekeeping
    // sweep. Sent rows are pruned after 7 days; failed ones (attempt cap) likewise.
    outcomeEmails: defineTable({
        attempts: v.number(),
        /** When a send run took the row. A claim older than the recovery window is abandoned. */
        claimedAt: v.optional(v.number()),
        createdAt: v.number(),
        link: v.string(),
        notificationId: v.id("notifications"),
        sentAt: v.optional(v.number()),
        status: v.union(v.literal("pending"), v.literal("sending"), v.literal("sent"), v.literal("failed")),
        title: v.string(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_status_createdAt", ["status", "createdAt"])
        .index("by_notificationId", ["notificationId"])
        .index("by_userId", ["userId"]),

    // Pages workspace (`pages/`). A grant: `userId` is the GRANTEE, `ownerId`
    // the page owner — so a grantee's "shared with me" list is one index read.
    pageAccess: defineTable({
        /** Set while the GRANTEE has starred the page — a shared page's star lives on the grant, which their sidebar reads from their own shard. */
        favoritedAt: v.optional(v.number()),
        grantedAt: v.number(),
        grantedBy: v.string(),
        /** The page's icon and title, copied here so the grantee's sidebar can list a shared page without reading the owner's shard. */
        icon: v.optional(v.string()),
        ownerId: v.string(),
        pageId: v.id("pages"),
        permission: v.union(v.literal("read"), v.literal("comment"), v.literal("write"), v.literal("admin")),
        title: v.optional(v.string()),
        userId: v.string(),
    })
        // `.global()`, not `.shardBy("userId")`: read across users.
        .global()
        .index("by_page_and_user", ["pageId", "userId"])
        .index("by_user_and_owner", ["userId", "ownerId"])
        // Everyone a person's pages are shared with (`shared-items/sources.ts`).
        .index("by_owner", ["ownerId"]),

    // A root comment carries `commentId` (the anchor mark's id) and `anchorText`;
    // a reply carries `parentId` and neither. `userId` is the AUTHOR.
    pageComments: defineTable({
        anchorText: v.optional(v.string()),
        authorName: v.string(),
        body: v.string(),
        commentId: v.string(),
        createdAt: v.number(),
        editedAt: v.optional(v.number()),
        orphaned: v.optional(v.boolean()),
        pageId: v.id("pages"),
        parentId: v.optional(v.id("pageComments")),
        resolvedAt: v.optional(v.number()),
        resolvedBy: v.optional(v.string()),
        status: v.union(v.literal("open"), v.literal("resolved")),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_page_and_created", ["pageId", "createdAt"])
        .index("by_user", ["userId"]),

    // Link invites: the plaintext token is never stored, only its SHA-256.
    // Per-user favorites, so a collaborator can star a page shared with them.
    pageFavorites: defineTable({
        createdAt: v.number(),
        pageId: v.id("pages"),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user_and_page", ["userId", "pageId"])
        .index("by_page", ["pageId"]),

    pageInvites: defineTable({
        /**
         * The id the person accepted under, which what they write on the page carries: a guest's merge re-points `acceptedBy` and not those
         * rows. A spent invite is the lasting record of who may have written on whose shard, also once the grant is gone: the account
         * erasure finds those shards by it (`pages/gdpr.ts`).
         */
        acceptedAs: v.optional(v.string()),
        acceptedAt: v.optional(v.number()),
        acceptedBy: v.optional(v.string()),
        createdAt: v.number(),
        expiresAt: v.number(),
        /** The page's owner, so a token redeemed from the invitee's shard leads to the page's. */
        ownerId: v.optional(v.string()),
        pageId: v.id("pages"),
        permission: v.union(v.literal("read"), v.literal("comment"), v.literal("write"), v.literal("admin")),
        status: v.union(v.literal("pending"), v.literal("accepted"), v.literal("revoked")),
        tokenHash: v.string(),
        userId: v.string(),
    })
        // `.global()`, not `.shardBy("userId")`: read across users.
        .global()
        .index("by_tokenHash", ["tokenHash"])
        .index("by_page", ["pageId"])
        // The open invites to a person's pages (`shared-items/sources.ts`).
        .index("by_owner", ["ownerId"])
        // The pages of others a person joined (`pages/gdpr.ts`).
        .index("by_accepted_by", ["acceptedBy"]),

    pagePresence: defineTable({
        isEditing: v.boolean(),
        lastHeartbeat: v.number(),
        pageId: v.id("pages"),
        sessionId: v.string(),
        userColor: v.string(),
        userId: v.string(),
        userName: v.string(),
    })
        .shardBy("userId")
        .index("by_page", ["pageId"])
        .index("by_session", ["sessionId"])
        .index("by_user", ["userId"]),

    pages: defineTable({
        content: v.optional(v.string()),
        contentJson: v.optional(v.any()),
        // The revision of the last write that changed more than comment marks.
        // A save based on an older revision is a conflict only if this moved
        // past it (`logic.ts#isRevisionConflict`).
        contentRevision: v.number(),
        createdAt: v.number(),
        icon: v.optional(v.string()),
        isPublic: v.optional(v.boolean()),
        lastEditedBy: v.optional(v.string()),
        order: v.number(),
        parentPageId: v.optional(v.id("pages")),
        publicAccessToken: v.optional(v.string()),
        // Bumped by EVERY content write, comment marks included — the optimistic-concurrency token.
        revision: v.number(),
        searchText: v.optional(v.string()),
        sourceDocumentId: v.optional(v.string()),
        title: v.string(),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user", ["userId"])
        // The person's own public pages (`shared-items/sources.ts`).
        .index("by_user_and_isPublic", ["userId", "isPublic"])
        .index("by_parent", ["parentPageId"])
        .index("by_publicAccessToken", ["publicAccessToken"]),

    pageVersions: defineTable({
        content: v.optional(v.string()),
        contentJson: v.optional(v.any()),
        createdAt: v.number(),
        pageId: v.id("pages"),
        reason: v.union(v.literal("edit"), v.literal("agent"), v.literal("restore")),
        title: v.string(),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_page_and_created", ["pageId", "createdAt"])
        .index("by_user", ["userId"]),

    /**
     * better-auth `passkey` plugin (WebAuthn credentials). Hand-maintained like
     * the other auth tables — `auth.schema.test.ts` checks it against the
     * plugin. `name`, `transports`, `createdAt` and `aaguid` are optional
     * because the plugin does not always write them.
     */
    passkey: defineTable({
        aaguid: v.optional(v.string()),
        backedUp: v.boolean(),
        counter: v.number(),
        createdAt: v.optional(v.number()),
        credentialID: v.string(),
        deviceType: v.string(),
        name: v.optional(v.string()),
        publicKey: v.string(),
        transports: v.optional(v.string()),
        userId: v.string(),
    })
        .externallyManaged()
        .global()
        .index("userId", ["userId"])
        .index("credentialID", ["credentialID"])
        .triggers((t) => auditTriggersFor(t, "passkey", AUDIT_TABLES["passkey"]!)),

    /**
     * A route restore a refused pin write still owes (`chat/pins/functions.ts#restoreRoutes`). It is written before the write's route cleanup
     * returns. A refused write's rollback does not undo a global row, so the row survives the refusal. The restore settles it at its terminal
     * outcome. The cron (`restorePendingPinRoutes`) dispatches it when the queue send does not run the restore, and the erasure turns it into
     * a route before its second sweep (`chat/gdpr.ts#materializePendingPinRoutesBatch`). `ownerId` names the owner when it was written, and a
     * guest merge re-points it like `sharedPinRoutes`.
     *
     * Not in the account export, by decision: a transient recovery record, settled within minutes, that holds route ids and timestamps and
     * no content. The pin it protects is exported through its route (`gdpr/steps.ts#collectSharedPins`).
     */
    pendingPinRestores: defineTable({
        // When the cron pass last dispatched this row (its write time until then). The pass takes the least recently dispatched rows, so a
        // row that cannot settle yet does not hold back the others.
        dispatchedAt: v.number(),
        ownerId: v.string(),
        routeCreatedAt: v.number(),
        threadId: v.id("threads"),
        until: v.number(),
        userId: v.string(),
    })
        .global()
        .index("by_owner", ["ownerId"])
        .index("by_thread", ["threadId"])
        .index("by_user", ["userId"])
        .index("by_user_and_thread", ["userId", "threadId"])
        .index("by_dispatched", ["dispatchedAt"]),

    persistentChunks: defineTable({
        // A host stream's event that carries no text (a tool call, a permission request, the end of the
        // turn). It still takes its `seq`, so the host's `(turnId, seq)` claim covers every event.
        event: v.optional(vHostEvent),
        reasoning: v.optional(v.string()),
        // Steering (`chat/steering.ts`): the reply continues below a message the
        // user sent into it. The text before this chunk is a saved message by
        // now, so readers show only what follows, as for a `speaker` marker.
        restart: v.optional(v.boolean()),
        // The chunk's position in its stream, 0-based, stamped by `addChunk`
        // as one past the stream's last chunk. Lets a poll read only the chunks
        // past its cursor (`by_streamId_seq`). Kept off `persistentStreams` so a
        // chunk write never touches the row a live query reads.
        seq: v.number(),
        // Group chat: marks where the next participant starts speaking. Every
        // chunk after it, up to the next marker, is that participant's.
        speaker: v.optional(v.object({ name: v.string(), skillId: v.string() })),
        streamId: v.id("persistentStreams"),
        text: v.string(),
        // `toolProgress.phase` of the report below, kept beside it: a new key inside a stored object reads as a breaking change.
        toolPhase: v.optional(v.union(v.literal("running"), v.literal("writing"))),
        // A tool call's latest progress report (`chat/lib/mcp-progress.ts`), or `ended` once the
        // call is over. The chunk carries no text: the placeholder keeps the newest per `toolCallId`.
        toolProgress: v.optional(
            v.object({
                ended: v.optional(v.boolean()),
                message: v.optional(v.string().max(500)),
                progress: v.optional(v.number()),
                serverName: v.string().max(500),
                toolCallId: v.string().max(128),
                toolName: v.string().max(500),
                total: v.optional(v.number()),
            }),
        ),
    })
        .index("by_streamId_seq", ["streamId", "seq"])
        .relations((r) => {
            return {
                stream: r.one("persistentStreams", { field: "streamId" }),
            };
        }),

    persistentStreams: defineTable({
        // Liveness of the run writing this stream: set when it registers (`registerResumableRun`), then every ~minute
        // while it lives and by each resume's claim. A stale beat on a claimed, unpaused stream is a dead worker.
        beatAt: v.optional(v.number()),
        // The turn's prompt carried a handoff; `turn_start` is the proof the agent received it (`acpSessions.handoffSentAt`).
        carriesHandoff: v.optional(v.boolean()),
        // The turn's prompt carried the notice that files were restored; `turn_start` clears `acpSessions.restoreNoticePending`.
        carriesRestoreNotice: v.optional(v.boolean()),
        // The turn's prompt carried account guidance for the agent: its digest and the stamp it was read under. The session records both at the
        // turn's first agent event (`ingest.ts`), the proof the agent received it; a turn that ends before that records nothing.
        contextDigest: v.optional(v.string()),
        contextStamp: v.optional(v.string()),
        // The steps whose pause "Retry now" cut short (`retryPausedRunsNow`): the provider's limit may not have lifted, so
        // such a step may pause once more. It still counts toward the cap on pauses.
        earlySteps: v.optional(v.array(v.string())),
        expiresAt: v.number(),
        // Host-run turns (`acp/`; unset = a cloud turn). `hostTurnId` is the UUID the starter minted;
        // `hostState` drives "Sending" versus "Working"; the permission ids are the requests the agent is
        // waiting on the person for, which keep the reaper off the stream: a permission request's id as posted (escaped where it reads like a question's), and a form question's
        // as `question:<seq>:<id>` (`acp/lib/question-pause.ts`), since the two have separate id spaces on the computer.
        hostEndReason: v.optional(vHostEndReason),
        // A worker's result waits for the turn to end (`sub-agents/functions.ts#postRunResult`), which has it looked at then.
        hostHoldsResults: v.optional(v.literal(true)),
        // An admin acting as the person began this host turn: it calls nothing with the person's accounts (`acp/connected-servers.ts`).
        hostImpersonated: v.optional(v.boolean()),
        // Why the turn left the caller behind that origin no whole answer (`acp/lib/finish.ts`), as a code and, for `agent_mode`, the name of the mode to choose; unset
        // when it did, or was stopped. No text of the computer's: that is the chat's alone.
        hostKeyFailure: v.optional(v.object({ code: v.string(), mode: v.optional(v.string()) })),
        // What sent this turn's prompt, when nobody typed it (`acp/lib/origin.ts`).
        hostOrigin: v.optional(vPromptOrigin),
        // This prompt is what marked its session (`acpSessions.originPrompted`), so the mark goes again when the agent never got it.
        hostOriginMarked: v.optional(v.literal(true)),
        // The prompt is the person's own words as far as the backend can tell: their client vouched for it, and nothing of anybody else went with it. The computer
        // says the rest (`acp/connected-servers.ts#admitHostMcpRequest`): only with both does their Auto count for a tool that changes something.
        hostOwnWords: v.optional(v.literal(true)),
        hostPendingPermissions: v.optional(v.array(v.string())),
        // The `seq` of the newest plan chunk, so the turn's end reads it however long ago it was posted (`acp/lib/work-checkpoint.ts`).
        hostPlanSeq: v.optional(v.number()),
        // The `seq` of the chunk that asked each form question of the turn, and of the one that ended it, so the turn's end reads exactly those however
        // long the turn was (`acp/lib/question-record.ts`). At most as many as a reply keeps.
        hostQuestionSlots: v.optional(v.array(v.object({ asked: v.number(), ended: v.optional(v.number()) }))),
        // A regenerate: the reply is saved beside the earlier one, as a sibling (`acp/lib/finish.ts`). Nothing sets it
        // yet: only the tests do, until S4's remote send starts a regenerate.
        hostRegenerate: v.optional(v.boolean()),
        // The reply the reaper saved for a turn it timed out, so a turn its computer picks up again after a sleep (`acp/lib/revive.ts`) takes it back before its own end writes the real one.
        hostReplyId: v.optional(v.string()),
        // When a timed-out turn was taken up again: its end is a new entry in the Events log, since the first one said it failed.
        hostRevivedAt: v.optional(v.number()),
        hostState: v.optional(vHostState),
        hostTurnId: v.optional(v.string()),
        // Until when the turn of a run nobody is there for waits for the person, from the first of the requests that are open: the computer stops it then.
        hostWaitsUntil: v.optional(v.number()),
        // How many times the run was resumed after its worker died (`interrupted.ts`); capped, the next one fails the run.
        interruptions: v.optional(v.number()),
        messageId: v.string(),
        // The steers above holding text the run's user did not type (`lib/not-typed-text.ts`), by id: the row they are
        // delivered as, and the run's message, carry the mark. At most one per steer (`MAX_STEERS_PER_RUN`).
        notTypedSteers: v.optional(v.array(v.object({ id: v.string(), notTyped: vNotTypedMarks }))),
        // Set by a run a teammate may propose a message into (`chat/teammate-steering.ts`): the owner's own run that can hold
        // itself to the owner's approval once it takes one (`lib/run-latch.ts`).
        openToTeammates: v.optional(v.literal(true)),
        // The run is waiting out a provider rate limit (`chat/lib/rate-limit-pause.ts`). The stream stays live
        // (pending/streaming) so a stop, the live query and the expiry sweep treat it as the run it is; `id`
        // names this pause, and exactly one resume claims it (`claimRunResume`). `run` is the job's own
        // input, kept so "Retry now" can enqueue the resume from a mutation.
        pause: v.optional(
            v.object({
                // The row the rejected step continues from: the last row this run saved, else the prompt.
                // The resume streams from it as its prompt, so it lands under it and not beside it.
                from: v.string(),
                id: v.string(),
                provider: v.optional(v.string()),
                reason: v.literal("rate_limit"),
                retryAt: v.number(),
                run: v.object({ ...runStreamingAgentFields }),
                status: v.number(),
            }),
        ),
        // The person resumes the paused run (`resumeAfterUsageLimit` is off): no resume is queued, and "Retry now" resumes it once the reset has
        // passed. Set and cleared with `pause`; a top-level field, not a change to the `pause` object, so stored pauses keep their shape.
        pauseAwaitsPerson: v.optional(v.literal(true)),
        // What the run has done before its pauses, cumulative across them: the reply rows it saved, how many steps
        // it ran (the resume gets only the rest of the step cap), and what its usage record needs (`skill`,
        // `timeZone`). The run records ONE reply when it ends, covering these rows; a pause that never resumes
        // (a stop, a superseded run) records them itself (`pause-usage.ts`), once, and clears this.
        // Set with `pause` when the pause is the resume of a run whose worker died, not a rate-limit wait
        // (`streaming/persistent/interrupted.ts`); `pause.reason` keeps its one stored value, since widening it
        // reads as a breaking schema change.
        pauseCause: v.optional(v.literal("interrupted")),
        pausedRun: v.optional(
            v.object({
                replyRowIds: v.array(v.string()),
                skill: v.optional(v.object({ id: v.optional(v.string()), name: v.string() })),
                stepsUsed: v.number(),
                timeZone: v.optional(v.string()),
            }),
        ),
        // The rows a run paused on, one per pause (`rate-limit-pause.ts#planPause`): a step is paused on once, a run three times.
        pausedSteps: v.optional(v.array(v.string())),
        // The person paused the run (`chat/run-pause.ts`): set and cleared with `pause`, beside `pauseAwaitsPerson`, so no resume is queued.
        // Sub-agent runs of the chat that have not started, and their results, wait while it stands (`chat/lib/held-run.ts`).
        pauseHeld: v.optional(v.literal(true)),
        // The person asked the running reply to pause: the run stops at its next step boundary (`holdRunForPerson`).
        pauseRequestedAt: v.optional(v.number()),
        // The provider gave no reset time, so the pause's `retryAt` is the default wait, not a reset (`pauseRunForRateLimit`).
        pauseResetUnreported: v.optional(v.literal(true)),
        // The pause was made by pausing a bot or everything (`chat/pause-scope.ts`), so resuming that releases it.
        pauseScoped: v.optional(v.literal(true)),
        // The snooze a rate-limit pause put on its chat (`pauseRunForRateLimit`): the reset time it set, and the value it replaced
        // (absent if none), so lifting it restores the owner's own snooze.
        pauseSnooze: v.optional(v.object({ previousUntil: v.optional(v.number()), until: v.number() })),
        producer: v.optional(v.literal("host")),
        // What the reply's usage record needs, kept from the run's start (`registerResumableRun`) for a run that dies before
        // any pause stored it in `pausedRun`.
        replyContext: v.optional(v.object({ skill: v.optional(v.object({ id: v.optional(v.string()), name: v.string() })), timeZone: v.optional(v.string()) })),
        // Whether the person lets a dead run resume (`userSettings.resumeInterruptedRuns`), decided by the run's own action
        // (the setting lives on the person's shard, the stream may sit on a thread owner's). Absent = on.
        resumable: v.optional(v.boolean()),
        // The job's own arguments, stored by a run that may be resumed when its worker dies (`registerResumableRun`).
        // Absent: tool-approval continuations, group turns and stateless runs, which are never resumed that way.
        runArgs: v.optional(v.object({ ...runStreamingAgentFields })),
        // Set once, by the ONE run that may write this stream (`claimStreamRun`).
        // The run arrives on the jobs queue, which delivers at least once; a
        // redelivery finds this set and does nothing.
        runClaimedAt: v.optional(v.number()),
        // Which run holds this stream: absent for the first claim, one more for each resume claim (`claimRunResume`). A run
        // carries its number on every write that matters and is refused once a newer run holds the stream (`run-epoch.ts`).
        runEpoch: v.optional(v.number()),
        // Set when the run ended as a failure, though its last chunk closed the stream as `done` (`addChunk`): a stop by id reads it.
        runFailed: v.optional(v.literal(true)),
        // The thread's `runSeq` this run took when it started (`agent/table-writes.ts#takeThreadRunSeq`): a higher one on the thread
        // means a newer run or edit replaced it, which a stop by id reads.
        runSeq: v.optional(v.number()),
        status: v.string(),
        // Messages the run's user sent into it while it streams (`chat/steering.ts`).
        // `queued` until the run takes them at a step boundary; a delivered entry
        // keeps only its id, so the client can tell delivery from withdrawal. `withdrawn`
        // marks an id closed before the run held it, so a late `steerRun` queues nothing.
        // An entry with `authorId` is a teammate's (`chat/lib/held-steer.ts`): `held` until the owner accepts or vetoes it,
        // never `queued`, with its own closed states `vetoed` and `lapsed`.
        steers: v.optional(
            v.array(
                v.object({
                    acceptedAt: v.optional(v.number()),
                    ackedAt: v.optional(v.number()),
                    authorId: v.optional(v.string()),
                    id: v.string(),
                    /** Set on delivery: the steered message's row, which a stopped run's owed text follows. */
                    messageId: v.optional(v.string()),
                    /** Set on delivery: the run's pending row, moved under that message, so a stop finds it even when that message is gone. */
                    pendingMessageId: v.optional(v.string()),
                    /** A teammate's held message: since when the owner has been seeing it without a break. */
                    seenAt: v.optional(v.number()),
                    /**
                     * When the user sent it: memory reads "tomorrow" in it against that day, not the delivery's, and a memory
                     * quoting it is dated by it. Kept on delivery, so a recovered reply dates its steers.
                     */
                    sentAt: v.optional(v.number()),
                    status: v.union(
                        v.literal("queued"),
                        v.literal("delivered"),
                        v.literal("withdrawn"),
                        v.literal("held"),
                        v.literal("vetoed"),
                        v.literal("lapsed"),
                    ),
                    text: v.optional(v.string()),
                    /** Set on delivery: the length of the text, so a recovered reply can split the combined row into its steers. */
                    textLength: v.optional(v.number()),
                    windowMs: v.optional(v.number()),
                }),
            ),
        ),
        // Set by the sidebar's stop, cleared once the run has saved the text it still owed (`finishStoppedReply`).
        // While set the stream is `done` but its reply is not in the thread yet, so an agent switch waits (`hasUnsettledStop`).
        stoppedAt: v.optional(v.number()),
        streamingConfig: v.object({
            contentType: v.string(),
            customSystemPrompt: v.optional(v.string()),
            enabledFeatures: v.optional(v.array(v.string())),
            imageSize: v.optional(v.string()),
            model: v.string(),
            reasoningEffort: v.optional(v.number()),
            researchDepth: v.optional(v.union(v.literal("speed"), v.literal("balanced"), v.literal("thorough"))),
            searchMode: v.optional(v.string()),
            statelessMode: v.optional(v.boolean()),
        }),
        // The reply holds a teammate's message, or answers a prompt that does: nothing in it acts without the owner
        // (`chat/lib/run-latch.ts`). Never cleared.
        teammateLatched: v.optional(v.literal(true)),
        threadId: v.string(),
        // The real server and tool names of the run's MCP tools (`McpToolLabels`), kept so a reply recovered after its
        // worker died is stamped like one that finished (`registerResumableRun`, `recoverFinishedReply`).
        toolLabels: v.optional(v.record(v.string(), v.object({ serverName: v.string(), toolName: v.string() }))),
        // Tool calls started and not yet finished (`markToolRun`). A worker that dies with one open may have paid for or
        // changed something, so such a run is never resumed.
        toolsInFlight: v.optional(v.number()),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_status", ["status"])
        .index("by_expiresAt", ["expiresAt"])
        .index("by_userId_status", ["userId", "status"])
        .index("by_threadId", ["threadId"])
        .index("by_threadId_messageId", ["threadId", "messageId"])
        .index("by_threadId_status", ["threadId", "status"])
        .index("by_hostTurnId", ["hostTurnId"])
        .relations((r) => {
            return {
                chunks: r.many("persistentChunks", { field: "streamId" }),
            };
        }),

    // One row per admitted pin write: the time that write may still be in flight. A move waits for the latest of them to pass before it
    // sweeps the account's pins, and a refused write's route cleanup waits for the others (`lib/account-moves.ts`).
    // Upgrade: none by hand. The global-table provisioner adds `writerId` to a store's existing table
    // (`auth/lib/ensure-global-tables.ts`), so a store from an earlier build needs nothing and is never reset for it.
    pinWriteLeases: defineTable({
        expiresAt: v.number(),
        userId: v.string(),
        // Absent on rows an earlier build wrote; such a row counts as another writer's.
        writerId: v.optional(v.string()),
    })
        .global()
        .index("by_user", ["userId"]),

    playgroundApiKeys: defineTable({
        name: v.optional(v.string()),
    }).index("name", ["name"]),

    // A plugin install and the children it created. Global: install state must be readable without a user's shard.
    pluginInstalls: defineTable({
        contentHash: v.string(),
        generation: v.number(),
        installedAt: v.number(),
        leaseUntil: v.optional(v.number()),
        // Set while some child holds content that is not the installed version's (an update skipped or kept a child, or stopped after
        // rewriting some). Export refuses such an install as a plugin file; a later complete update clears it.
        partial: v.optional(v.boolean()),
        pluginSlug: v.string(),
        status: vPluginInstallStatus,
        targetVersion: v.optional(v.string()),
        updatedAt: v.number(),
        userId: v.string(),
        version: v.string(),
    })
        .global()
        .index("by_user_and_slug", ["userId", "pluginSlug"]),

    // One row per person and plugin, held for as long as the install row exists: its unique index is what refuses a second install of
    // a plugin. A table of its own because a unique index cannot be added to the existing `pluginInstalls` table (`lunora prepare`
    // blocks it, and a migration never reaches a `.global()` table).
    pluginInstallSlots: defineTable({
        createdAt: v.number(),
        // Set once the install row exists; a slot without one is a create that stopped between its two inserts.
        installId: v.optional(v.string()),
        pluginSlug: v.string(),
        userId: v.string(),
    })
        .global()
        .index("by_install", ["installId"])
        .index("by_user_and_plugin_slug", ["userId", "pluginSlug"], { unique: true }),

    pluginItems: defineTable({
        contentHash: v.string(),
        createdAt: v.number(),
        entryKey: v.string(),
        installId: v.string(),
        itemId: v.optional(v.string()),
        kind: vPluginItemKind,
        pendingHash: v.optional(v.string()),
        /** The id a skill link held before repair found its skill gone: a group naming it is pointed at the new `itemId`. "" once done. */
        replacedItemId: v.optional(v.string()),
        state: vPluginItemState,
        userId: v.string(),
    })
        .global()
        .index("by_install", ["installId"])
        .index("by_user", ["userId"]),

    presentations: defineTable({
        createdAt: v.number(),
        description: v.optional(v.string()),
        lastCompletedSlide: v.optional(v.number()),
        name: v.string(),
        status: v.optional(v.string()),
        styleName: v.optional(v.string()),
        threadId: v.id("threads"),
        title: v.string(),
        totalSlides: v.optional(v.number()),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user_and_thread", ["userId", "threadId"])
        .index("by_thread_and_status", ["threadId", "status"]),

    presentationSlides: defineTable({
        createdAt: v.number(),
        htmlContent: v.string(),
        presentationId: v.id("presentations"),
        slideNumber: v.number(),
        title: v.string(),
        updatedAt: v.number(),
    }).index("by_presentation_and_number", ["presentationId", "slideNumber"]),

    projectKnowledge: defineTable({
        assignedAt: v.number(),
        knowledgeFileId: v.id("knowledgeFiles"),
        projectId: v.id("projects"),
    })
        .index("by_projectId", ["projectId"])
        .index("by_knowledgeFileId", ["knowledgeFileId"]),

    // What the owner of an organization project lets one member do with its team notes (`project-notes/grants.ts`). Absent, the
    // state's `defaultLevel` applies. `memberId` is the organization `member` row's id when the level was set, so a member who left and
    // came back (a new row) does not get an old level back. `organizationId` and `ownerId` copy the project's: served only while they
    // match it, and used to erase. Access is decided by `noteAccessOf`, never by these copies.
    projectNoteGrants: defineTable({
        level: v.union(v.literal("hidden"), v.literal("read"), v.literal("suggest"), v.literal("edit")),
        memberId: v.string(),
        organizationId: v.string(),
        ownerId: v.string(),
        projectId: v.id("projects"),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .global()
        .index("by_project_user", ["projectId", "userId"], { unique: true })
        .index("by_user", ["userId"])
        .index("by_owner", ["ownerId"])
        .index("by_project", ["projectId"])
        .index("by_organization", ["organizationId"]),

    // A project's shared notes and decisions, one small capped row each (`project-notes/`). Not rows of `memories`: nothing of
    // memory's reflection, decay or retrieval sees them. `authorId` and `updatedById` are "" once their account is erased (`patch`
    // refuses `undefined`); readers treat "" as none.
    projectNotes: defineTable({
        authorGone: v.optional(v.boolean()),
        authorId: v.optional(v.string()),
        body: v.string(),
        createdAt: v.number(),
        decidedOn: v.optional(v.string()),
        kind: v.union(v.literal("decision"), v.literal("note")),
        organizationId: v.string(),
        // `false` on a row made wholly of its writer's words, `true` once it may hold anyone else's (`project-notes/notes.ts#othersWroteOf`,
        // and a change by another). Never cleared. A row without it is not sent to a paired computer.
        othersWrote: v.optional(v.boolean()),
        ownerId: v.string(),
        projectId: v.id("projects"),
        // The `updatedAt` of the replaced row (`supersedesId`) when this one was made active in its place: what the sweep may retire.
        replacedVersion: v.optional(v.number()),
        retiredAt: v.optional(v.number()),
        retiredById: v.optional(v.string()),
        retiredReason: v.optional(v.union(v.literal("author"), v.literal("owner"), v.literal("rejected"), v.literal("superseded"))),
        standing: v.optional(v.boolean()),
        status: v.union(v.literal("active"), v.literal("retired"), v.literal("suggested")),
        supersedesId: v.optional(v.id("projectNotes")),
        title: v.string(),
        updatedAt: v.number(),
        updatedById: v.optional(v.string()),
        why: v.optional(v.string()),
    })
        .global()
        .index("by_project_status", ["projectId", "status", "kind", "updatedAt"])
        .index("by_author", ["authorId"])
        .index("by_owner", ["ownerId"])
        .index("by_supersedes", ["supersedesId"])
        .index("by_organization_status", ["organizationId", "status"]),

    // The switch and defaults of a project's team notes, one row per project (`project-notes/state.ts`): absent or `enabled: false`
    // means no member gets notes. `revision` moves on every change to the project's notes, grants or switch, so a cached copy of the
    // notes can be told stale. `deletingAt` marks a project delete in progress; a sweep finishes one a failure left.
    projectNoteState: defineTable({
        defaultLevel: v.union(v.literal("hidden"), v.literal("read"), v.literal("suggest"), v.literal("edit")),
        deletingAt: v.optional(v.number()),
        enabled: v.boolean(),
        organizationId: v.string(),
        ownerId: v.string(),
        projectId: v.id("projects"),
        revision: v.number(),
    })
        .global()
        .index("by_project", ["projectId"], { unique: true })
        .index("by_deleting_at", ["deletingAt"])
        .index("by_owner", ["ownerId"]),

    // The repositories a coding-agent run in a project picks from (`projects/repositories.ts`), one row each, so a
    // change to one never rewrites another or the project. Global, like `projects`: a member reads them from
    // their own shard. `url` is in `parseRepoUrl` clone form; the default is the row with the latest `defaultAt`. A row
    // with the URL "#default" is not a repository either: it holds the project's last `defaultAt` stamp, so each pick
    // claims the next one (`stampDefault`).
    // `userId` and `organizationId` copy the project's, so account deletion and export reach a row by its owner and a
    // URL lookup stays inside the caller's own and organization's rows. A row with `deletingAt` (and the URL "") is
    // not a repository: it marks a project delete in progress (`deleteProject`).
    projectRepositories: defineTable({
        // Moves on every default-branch save; a save naming an older one is refused (`updateProjectRepo`).
        branchRevision: v.optional(v.number()),
        createdAt: v.number(),
        defaultAt: v.optional(v.number()),
        defaultBranch: v.optional(v.string()),
        deletingAt: v.optional(v.number()),
        organizationId: v.optional(v.string()),
        projectId: v.id("projects"),
        url: v.string(),
        userId: v.optional(v.string()),
    })
        .global()
        .index("by_project_and_url", ["projectId", "url"], { unique: true })
        .index("by_user_and_url", ["userId", "url"])
        .index("by_organization_and_url", ["organizationId", "url"]),

    // A project's rule files, one row per project holding the whole list in order (`projects/rule-files.ts`): kept off the
    // project row, which every project read is charged for whole. Access follows the project's; `userId` copies its owner
    // only so account deletion finds a row whose project is gone (`projects/rule-file-rows.ts`).
    projectRuleFiles: defineTable({
        // The fingerprint of the legacy `context` this list took over, "" or absent for none (`rule-files.ts#contextFingerprint`).
        carriedContext: v.optional(v.string()),
        // When a project delete started erasing it, 0 or absent when none: a sweep finishes one the delete left (`projects/gdpr.ts`).
        deletingAt: v.optional(v.number()),
        files: v.array(
            v.object({
                content: v.string(),
                // An `auto` file's one-line description (`projects/rule-files.ts`).
                description: v.optional(v.string()),
                globs: v.optional(v.array(v.string())),
                id: v.string(),
                mode: v.union(v.literal("always"), v.literal("auto"), v.literal("glob")),
                title: v.string(),
            }),
        ),
        projectId: v.id("projects"),
        updatedAt: v.number(),
        userId: v.optional(v.string()),
        // Counts the saves, absent before the first counted one, so a save writes only over the row it compared against
        // (`writeProjectRuleFiles`).
        version: v.optional(v.number()),
    })
        .global()
        .index("by_project", ["projectId"], { unique: true })
        .index("by_user", ["userId"])
        .index("by_deleting_at", ["deletingAt"]),

    projects: defineTable({
        color: v.optional(v.string()),
        context: v.optional(v.string()),
        createdAt: v.number(),
        defaultEnabledFeatures: v.optional(v.array(v.string())),
        defaultModel: v.optional(v.string()),
        defaultReasoningEffort: v.optional(v.number()),
        description: v.optional(v.string()),
        forkedFromId: v.optional(v.string()),
        galleryCategory: v.optional(v.union(v.literal("image"), v.literal("text"), v.literal("video"), v.literal("audio"), v.literal("automation"))),
        galleryFeatured: v.optional(v.boolean()),
        galleryForkCount: v.optional(v.number()),
        galleryPublishedAt: v.optional(v.number()),
        galleryTags: v.optional(v.array(v.string())),
        galleryViewCount: v.optional(v.number()),
        // A personal project's option to start each new coding-agent thread in its own git worktree (`acp/lib/worktree-option.ts`). Absent = off. An
        // organization project keeps each member's choice on `userSettings.projectWorktrees`, never here.
        hostWorktrees: v.optional(v.boolean()),
        icon: v.optional(v.string()),
        isPublic: v.optional(v.boolean()),
        // The device the project's folder lives on (this computer, or an SSH server's device) and the absolute folder path on it.
        machineId: v.optional(v.id("devices")),
        order: v.optional(v.number()),
        // When the project last changed organization: a person's runner default from a thread started before it no longer applies.
        organizationChangedAt: v.optional(v.number()),
        organizationId: v.optional(v.string()),
        path: v.optional(v.string()),
        pinnedAt: v.optional(v.number()),
        projectType: v.optional(v.union(v.literal("chat"), v.literal("workflow"))),
        publicAccessToken: v.optional(v.string()),
        /**
         * What the other members of the organization may do with the rule files, set by the owner: `suggest` lets them offer
         * changes the owner approves. Absent or `none` = no level. Cleared by writing `none`, and when the project moves.
         */
        ruleFileOrgAccess: v.optional(v.union(v.literal("none"), v.literal("view"), v.literal("suggest"))),
        // When that level last became `suggest`. A suggestion made before it belongs to an earlier period and is void.
        /**
         * When the owner first accepted a rule file another member suggested (`projects/rule-file-proposals.ts`): the project's text then holds
         * their words, so a run reads it as another's (`getProjectContextForRun`'s `byOthers`). Set before the rules are written, never cleared.
         */
        ruleFilesByOthersAt: v.optional(v.number()),
        ruleFileSuggestingSince: v.optional(v.number()),
        // The runner a new thread here starts on by default: the computer, agent and folder id of its last host thread (`acp/lib/project-runner.ts`).
        // Personal projects only; an organization project keeps each person's default on `userSettings.projectRunnerDefaults`. The folder path never leaves the desktop.
        runnerAgentKey: v.optional(v.string()),
        runnerDeviceId: v.optional(v.string()),
        runnerFolderId: v.optional(v.string()),
        runnerKind: v.optional(v.literal("host")),
        // When the thread that recorded the runner started: an older thread opening a session later leaves it.
        runnerThreadAt: v.optional(v.number()),
        // That thread's id: of two threads started in the same millisecond, the one with the greater id keeps the runner.
        runnerThreadId: v.optional(v.string()),
        // Per-project overrides of the owner's sub-agent roles (`sub-agents/roles.ts`).
        subAgentRoles: v.optional(vSubAgentRoles),
        // The roles whose instructions a sign-in not the owner's own wrote (`setProjectSubAgentRole`): a run on them marks its lead chat.
        // Kept once set, dropped with the role. Beside the roles, not in them: no `defineMigration` reaches this `.global()` table.
        subAgentRolesByOthers: v.optional(v.array(vSubAgentRoleName)),
        title: v.string(),
        updatedAt: v.optional(v.number()),
        userId: v.optional(v.string()),
        workflowContent: v.optional(
            v.object({
                edges: v.array(
                    v.object({
                        id: v.string(),
                        source: v.string(),
                        sourceHandle: v.optional(v.string()),
                        target: v.string(),
                        targetHandle: v.optional(v.string()),
                        type: v.optional(v.string()),
                    }),
                ),
                nodes: v.array(v.object({ data: v.any(), id: v.string(), position: v.object({ x: v.number(), y: v.number() }), type: v.string() })),
                viewport: v.optional(v.object({ x: v.number(), y: v.number(), zoom: v.number() })),
            }),
        ),
        // How often the graph has changed (`workflow/write-graph.ts`). Absent reads as 0. A save is written only while it still reads the one it started from.
        workflowRevision: v.optional(v.number()),
    })
        // `.global()`, not `.shardBy("userId")`: read across users.
        .global()
        .index("by_user_and_pinned", ["userId", "pinnedAt"])
        .index("by_user_and_type", ["userId", "projectType"])
        .index("by_organization", ["organizationId"])
        .index("by_public", ["isPublic", "projectType", "galleryPublishedAt"])
        .index("by_public_category", ["isPublic", "projectType", "galleryCategory", "galleryPublishedAt"])
        .index("by_public_category_created", ["isPublic", "projectType", "galleryCategory"])
        .index("by_public_category_fork_count", ["isPublic", "projectType", "galleryCategory", "galleryForkCount"])
        .index("by_public_category_view_count", ["isPublic", "projectType", "galleryCategory", "galleryViewCount"])
        .index("by_public_featured", ["isPublic", "galleryFeatured"])
        .index("by_public_access_token", ["publicAccessToken"])
        .index("by_public_fork_count", ["isPublic", "projectType", "galleryForkCount"])
        .index("by_public_view_count", ["isPublic", "projectType", "galleryViewCount"])
        .index("by_forkedFromId", ["forkedFromId"])
        .relations((r) => {
            return {
                threads: r.many("threads", { field: "projectId" }),
            };
        }),

    promptHistory: defineTable({
        changeType: v.string(),
        content: v.string(),
        // Who wrote this version's words, as on `prompts` (`prompts/content-author.ts`); a restore carries it back.
        contentBy: v.optional(v.string()),
        contentByImpersonator: v.optional(v.boolean()),
        contentByOthers: v.optional(v.boolean()),
        createdAt: v.number(),
        description: v.optional(v.string()),
        enabledFeatures: v.optional(v.array(v.string())),
        model: v.optional(v.string()),
        note: v.optional(v.string()),
        promptId: v.id("prompts"),
        reasoningEffort: v.optional(v.number()),
        tags: v.optional(v.array(v.string())),
        userId: v.string(),
        variables: v.optional(
            v.array(
                v.object({ defaultValue: v.optional(v.string()), description: v.optional(v.string()), name: v.string(), required: v.optional(v.boolean()) }),
            ),
        ),
        version: v.number(),
    })
        // `.global()`, not `.shardBy("userId")`: read across users.
        .global()
        .index("by_prompt_version", ["promptId", "version"])
        .relations((r) => {
            return {
                prompt: r.one("prompts", { field: "promptId" }),
            };
        })
        .triggers((t) => auditTriggersFor(t, "promptHistory", AUDIT_TABLES["promptHistory"]!)),

    prompts: defineTable({
        content: v.string(),
        // Who wrote the words (`content`, variable defaults), from the session, never from input
        // (`prompts/content-author.ts`): an org member can edit a teammate's prompt and an impersonating admin writes
        // under the user's id, so `userId` does not say whose words it holds. `contentBy` is the last writer;
        // `contentByOthers` and `contentByImpersonator` are set once anyone else, or any sign-in not the writer's own (an
        // impersonating admin, an extension's grant), wrote part of them, and only a restore clears them. Unset on rows from before them.
        contentBy: v.optional(v.string()),
        contentByImpersonator: v.optional(v.boolean()),
        contentByOthers: v.optional(v.boolean()),
        currentVersion: v.optional(v.number()),
        description: v.optional(v.string()),
        enabledFeatures: v.optional(v.array(v.string())),
        isFavorite: v.optional(v.boolean()),
        lastUsedAt: v.optional(v.number()),
        model: v.optional(v.string()),
        name: v.string(),
        organizationId: v.optional(v.string()),
        reasoningEffort: v.optional(v.number()),
        tags: v.optional(v.array(v.string())),
        updatedAt: v.optional(v.number()),
        usageCount: v.optional(v.number()),
        userId: v.string(),
        variables: v.optional(
            v.array(
                v.object({ defaultValue: v.optional(v.string()), description: v.optional(v.string()), name: v.string(), required: v.optional(v.boolean()) }),
            ),
        ),
    })
        // `.global()`, not `.shardBy("userId")`: read across users.
        .global()
        .index("by_user_and_favorite", ["userId", "isFavorite"])
        .index("by_organization_and_favorite", ["organizationId", "isFavorite"])
        .searchIndex("search_prompts", { field: "name", filterFields: ["userId"] })
        // NOT `search_prompts_content`: FTS5 names its shadow tables `<fts>_content`,
        // `<fts>_data`, `<fts>_idx`, … so the index above (`search_prompts`) already
        // owns `prompts__fts_search_prompts_content`. Declaring a second index whose
        // own FTS table lands on that exact name makes the shard DO's
        // `ensureMigrated` throw `object name reserved for internal use`, which took
        // every sharded table down.
        .searchIndex("search_prompt_body", { field: "content", filterFields: ["userId"] })
        .relations((r) => {
            return {
                history: r.many("promptHistory", { field: "promptId" }),
            };
        })
        .triggers((t) => auditTriggersFor(t, "prompts", AUDIT_TABLES["prompts"]!)),

    // Develop mode: the findings Neore made on one pull request for one person, and what they did about them
    // (`source-control/findings-*.ts`). One row per user and pull request, built like `viewedFileMarks`: `expiresAt` moves out with
    // every write and in once the pull request is seen merged or closed. `reading` is what the newest guide covered.
    pullRequestFindings: defineTable({
        expiresAt: v.number(),
        findings: v.array(vFinding),
        hostOrigin: v.string(),
        number: v.number(),
        reading: v.union(vReading, v.null()),
        repository: v.string(),
        threads: v.array(vThreadDismissal),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_expiresAt", ["expiresAt"])
        .index("by_user_and_pull", ["userId", "hostOrigin", "repository", "number"]),

    // Develop mode (`source-control/`): the AI guide of a pull request, one row per (user, host origin,
    // repository, number, head commit). A guide is about the head it was built for; a pull request that has
    // moved on reads it as stale. Written by the generation job and the host turn's finalizer only; the page
    // changes nothing but a proposal's status.
    pullRequestGuides: defineTable({
        createdAt: v.number(),
        // Which earlier findings were shown to the model under which short id (`findings-logic.ts`): a host guide is read long after its
        // prompt was built. Absent on a row made before findings had a store, and on one written with no earlier finding to show.
        earlierSent: v.optional(v.array(vEarlierSent)),
        // Why it did not finish, when `status` is `failed`.
        failure: v.optional(vGuideFailure),
        // 0 until the guide is ready.
        generatedAt: v.number(),
        headSha: v.string(),
        hostOrigin: v.string(),
        // The user's review instructions this guide was written under; a regenerate starts from them.
        instructions: v.string(),
        // The queue job's claim key (cloud); ties a dead delivery to this row.
        jobId: v.optional(v.string()),
        // Changed files the host would not list, so the guide cannot name them.
        leftOut: v.number(),
        number: v.number(),
        proposals: v.array(vGuideProposal),
        // The stops the person has read, by id. On the row, so it belongs to this head and goes with this guide.
        readStops: v.optional(v.array(v.string())),
        repository: v.string(),
        source: vGuideSource,
        status: vGuideStatus,
        stops: v.array(vGuideStop),
        summary: v.string(),
        // The coding-agent thread that writes a host guide.
        threadId: v.optional(v.string()),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user_and_pull", ["userId", "hostOrigin", "repository", "number"])
        .index("by_threadId", ["threadId"]),

    // Where the housekeeping sweep's state refresh (`source-control/pr-state.ts`) resumes its scan of the owner's
    // `pullRequestThreads`, one row per person. Null starts from the first link. Erased with the links.
    pullRequestStateScans: defineTable({
        cursor: v.union(v.string(), v.null()),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId", ["userId"]),

    // Develop mode: the thread a pull request is worked on in, and the pull requests a coding agent opened FROM a
    // thread. `kind` says which: `attached` when the person started work on it ("Work on this PR"), `opened` when a run
    // it belonged to opened it. One row per (user, repository, number, kind) at most; the thread id is the link both
    // ways, so the PR lists its threads and a thread names its PR.
    pullRequestThreads: defineTable({
        baseBranch: v.optional(v.string()),
        createdAt: v.number(),
        headBranch: v.optional(v.string()),
        // `attached`: a thread started on the pull request. `linked`: an existing thread linked by hand. `opened`: a run opened it.
        kind: v.union(v.literal("attached"), v.literal("linked"), v.literal("opened")),
        // The last archive attempt for this merge that found the chat busy. The next read tries the least recently attempted links first.
        mergeAttemptedAt: v.optional(v.number()),
        // Set once the pull request is seen merged (`source-control/pr-merged.ts#recordMergedPullRequest`). Written once: a merge is terminal.
        mergedAt: v.optional(v.number()),
        // The exclusive upper bound of the merge's time, as the recorder was given it. Unset: the merge is bounded by `mergedAt` plus a second.
        mergedBefore: v.optional(v.number()),
        // When this link first recorded the merge. A merge is seen only after it happened, so this bounds the merge from above even
        // without a host time; the reopen guard reads it (`agent/auto-archive.ts`).
        mergeRecordedAt: v.optional(v.number()),
        // Set once this merge's archive attempt for the link finished: archived, or declined by a guard or the setting. Until then a read retries it.
        mergeSettledAt: v.optional(v.number()),
        number: v.number(),
        repository: v.string(),
        // What the thread's snooze "until its pull request changes" has seen of this one (`source-control/pr-snooze-logic.ts`), and its reads.
        // Every link of the person that waits on the same pull request holds the same lease and next read, so one read serves them all.
        // Absent: the thread does not wait on this pull request.
        snooze: v.optional(
            v.object({
                approvals: v.optional(v.string()),
                checks: v.optional(v.union(v.literal("failed"), v.literal("failing"), v.literal("none"), v.literal("passed"), v.literal("running"))),
                conflicting: v.optional(v.boolean()),
                headSha: v.optional(v.string()),
                // The read under way; its answer lands only while it still matches. Absent: none.
                lease: v.optional(v.string()),
                nextReadAt: v.number(),
                // When the last answer landed, for the spacing of the reads a webhook brings forward.
                readAt: v.optional(v.number()),
                // The failures of the last reads in a row, and what the last one was. Absent after a read that landed.
                readFailure: v.optional(
                    v.object({
                        attempts: v.number(),
                        status: v.union(
                            v.literal("forbidden"),
                            v.literal("host_error"),
                            v.literal("needs_reconnect"),
                            v.literal("not_connected"),
                            v.literal("not_found"),
                            v.literal("rate_limited"),
                        ),
                    }),
                ),
                reviewAt: v.optional(v.number()),
                // The chat's `snoozePullRequestSince` this belongs to.
                since: v.number(),
            }),
        ),
        // True exactly while `snooze` is set, so the links a person's chats wait on are found through an index.
        snoozeActive: v.optional(v.boolean()),
        // The host's state of the pull request, as the last refresh read it (`source-control/pr-state.ts`). Absent until the
        // first read: an unknown state keeps the thread out of auto-archive, like an open one.
        state: v.optional(v.union(v.literal("open"), v.literal("closed"), v.literal("merged"))),
        stateCheckedAt: v.optional(v.number()),
        // The last time a chat's view read this pull request's state from the host. The header reads the least recently read
        // links first, so a link past the first few still gets its merge seen (`source-control/pr-status.ts`).
        statusReadAt: v.optional(v.number()),
        // Set while the thread is soft-deleted, so the sidebar count reads these rows alone. Kept in step by the thread's delete and restore.
        threadDeleted: v.optional(v.boolean()),
        threadId: v.id("threads"),
        title: v.string(),
        url: v.string(),
        userId: v.string(),
        // The person asked for this thread to be woken when the pull request fails checks, conflicts or gets a review
        // (`source-control/pr-watch-logic.ts`). Absent: no watch. Its keys are the decision's stored keys (`pr-watch-logic.ts#storedWatchOf`); the pending reasons live in `watchPending`.
        watch: v.optional(
            v.object({
                approvals: v.optional(v.string()),
                baseHeadSha: v.optional(v.string()),
                baseKey: v.optional(v.string()),
                baselined: v.optional(v.boolean()),
                checksHeadSha: v.optional(v.string()),
                checksRepeats: v.optional(v.number()),
                conflictHeadSha: v.optional(v.string()),
                extended: v.optional(v.boolean()),
                failedChecks: v.optional(v.array(v.string())),
                headSha: v.optional(v.string()),
                lastWakeAt: v.optional(v.number()),
                merged: v.optional(v.boolean()),
                noChecksSince: v.optional(v.number()),
                noteAt: v.optional(v.number()),
                passedHeadSha: v.optional(v.string()),
                rebaseHeadSha: v.optional(v.string()),
                reviewId: v.optional(v.string()),
                settledHeadSha: v.optional(v.string()),
                startedAt: v.number(),
                // Set when the person stopped the watch, or the pull request ended it. A stopped watch is kept, not removed.
                stoppedAt: v.optional(v.number()),
                uncheckedHeadSha: v.optional(v.string()),
                wakes: v.optional(v.number()),
            }),
        ),
        // True exactly while a watch runs, so a person's running watches are counted exactly through an index. Cleared by anything that ends a watch.
        watchActive: v.optional(v.boolean()),
        // The poller's lease: when it last took this watch for a host read (`source-control/pr-watch-poll.ts`). A read's answer lands only while it still matches.
        watchCheckedAt: v.optional(v.number()),
        // When the watch may next be polled: the end of the lease a read holds (`watchCheckedAt` is its id), or one interval after the last recorded read.
        watchLeaseUntil: v.optional(v.number()),
        // Occurrences seen during a cooldown, delivered once the cooldown has passed (`source-control/pr-watch-logic.ts`).
        // Cleared by a fresh start; a stopped watch keeps whatever it had.
        watchPending: v.optional(
            v.array(
                v.union(
                    v.literal("approval"),
                    v.literal("base"),
                    v.literal("checks"),
                    v.literal("conflict"),
                    v.literal("merged"),
                    v.literal("note"),
                    v.literal("passed"),
                    v.literal("rebase"),
                    v.literal("review"),
                    v.literal("settled"),
                    v.literal("unchecked"),
                ),
            ),
        ),
        // How the poller's host reads are failing, so a watch that cannot be read is not invisible (`source-control/pr-watch-poll.ts`): the last failure's
        // status and time, and how many reads in a row failed. Reset to zero attempts by the next read that lands. Never changes the watch's decision state.
        watchReadFailure: v.optional(
            v.object({
                at: v.number(),
                attempts: v.number(),
                status: v.union(
                    v.literal("forbidden"),
                    v.literal("host_error"),
                    v.literal("needs_reconnect"),
                    v.literal("not_connected"),
                    v.literal("not_found"),
                    v.literal("rate_limited"),
                ),
            }),
        ),
        // Names one start of the watch: fresh at every start and never the clock, so a poll leased before a stop and restart cannot match the restarted watch (`source-control/pr-watch-poll.ts`).
        watchRun: v.optional(v.string()),
        // The record of one wake turn's occurrence (`source-control/pr-watch-wake.ts`), written before the model is asked: the claim, the run and
        // start it belongs to, the reasons with the occurrence markers they came from, and where it stands. `running`: the turn was started and
        // its end is not recorded; `completed`: it ran to its end. `done` is set once it is settled. A claim that finds one that is not done never
        // generates again for it: a completed one is settled (counted, cleared), a running one is settled as a failed attempt, so one occurrence
        // costs at most one model call. A record of another run is discarded, and starting a watch discards any.
        watchWakeCompleted: v.optional(
            v.object({
                claim: v.number(),
                done: v.boolean(),
                markers: v.object({
                    approval: v.optional(v.string()),
                    base: v.optional(v.string()),
                    checks: v.optional(v.string()),
                    conflict: v.optional(v.string()),
                    merged: v.optional(v.string()),
                    note: v.optional(v.string()),
                    passed: v.optional(v.string()),
                    rebase: v.optional(v.string()),
                    review: v.optional(v.string()),
                    settled: v.optional(v.string()),
                    unchecked: v.optional(v.string()),
                }),
                // The order of the chat's newest message when the turn started: a turn that fails or is fenced is rolled back to it, so its prompt
                // and any partial reply leave no trace and a retry does not repeat them in the chat.
                markOrder: v.optional(v.number()),
                // Set when the charge is kept, right before the model is asked, and kept through any settlement: the model may have generated
                // for this occurrence, so no new paid turn is admitted for the same markers.
                modelReached: v.optional(v.boolean()),
                reasons: v.array(
                    v.union(
                        v.literal("approval"),
                        v.literal("base"),
                        v.literal("checks"),
                        v.literal("conflict"),
                        v.literal("merged"),
                        v.literal("note"),
                        v.literal("passed"),
                        v.literal("rebase"),
                        v.literal("review"),
                        v.literal("settled"),
                        v.literal("unchecked"),
                    ),
                ),
                run: v.optional(v.string()),
                startedAt: v.number(),
                state: v.union(v.literal("completed"), v.literal("running")),
            }),
        ),
        // How the wake turns of this watch are failing (`source-control/pr-watch-wake.ts`): when the last one failed, how many failed in a row
        // (0 after a delivery), when the next try may start, and what kind of failure it was: "retryable", "terminal" (cannot be cured by trying
        // again), "shared" (the chat is no longer the owner's alone) or "unavailable" (the chat's model is no longer available): the watch waits and no failure is counted. The watch is stopped at the
        // third failure in a row or at a terminal one; the last failure stays as history.
        watchWakeFailure: v.optional(
            v.object({
                at: v.number(),
                attempts: v.number(),
                kind: v.union(v.literal("retryable"), v.literal("shared"), v.literal("terminal"), v.literal("unavailable")),
                retryAt: v.number(),
            }),
        ),
        // The lease a wake turn holds while it is delivered (`source-control/pr-watch-wake.ts`): until when no second delivery may start.
        // Released when the delivery ends; a delivery that never ends frees itself when it lapses.
        watchWakeLeaseUntil: v.optional(v.number()),
        // The limits a wake turn's round was charged to, written in the same transaction as the charge: it is owed back until the model is
        // reached (`applied` is then set without a refund) or the refund is paid. `windowEnds` is when each limit's window ends: a refund after
        // that is not paid, since the window the charge came from is gone. A job that dies before the model leaves it unpaid, and the claim's
        // lapse handler or the next charge pays it once.
        watchWakeRefund: v.optional(
            v.object({ applied: v.boolean(), claim: v.number(), keys: v.array(v.string()), windowEnds: v.optional(v.array(v.number())) }),
        ),
    })
        .shardBy("userId")
        .index("by_user_and_repository_number", ["userId", "repository", "number"])
        .index("by_user_and_repository_number_threadId", ["userId", "repository", "number", "threadId"])
        // Search by a bare pull request number (`pr-threads.ts#threadsLinkedToReference`), whatever the repository.
        .index("by_user_and_number", ["userId", "number"])
        .index("by_user_and_threadId", ["userId", "threadId"])
        // The links of a thread that hold a wake lease (`source-control/pr-watch-wake-lease.ts`): read by lease time, so the check is bounded by
        // the live leases and not by how many links the thread has.
        .index("by_user_thread_and_wakeLease", ["userId", "threadId", "watchWakeLeaseUntil"])
        .index("by_user_and_watchActive", ["userId", "watchActive"])
        .index("by_user_and_snoozeActive", ["userId", "snoozeActive"])
        .triggers((t) => pullRequestEventTriggers(t)),
    // A phone's Expo push token (`notifications/native-push.ts`): one row per token, owned by the account signed in on
    // that phone. Global (D1) and keyed by `token`, so a second account signing in on the same phone moves the row in
    // one write instead of reaching into the first account's shard. Web Push subscriptions live in `@lunora/notify`'s
    // store.
    pushDevices: defineTable({
        // Android only: the app's background task builds the alert, so the push carries no alert of its own. Set by the
        // build that runs the task; a build without it (or an older one) gets the notification-style push.
        buildsAlert: v.optional(v.boolean()),
        createdAt: v.number(),
        // The phone's language (a BCP 47 tag the app reports), for the placeholder alert's wording.
        language: v.optional(v.string()),
        lastSeenAt: v.number(),
        platform: v.union(v.literal("android"), v.literal("ios")),
        // The sign-in that registered the phone: once it ends or expires, the phone gets nothing more.
        sessionId: v.string(),
        token: v.string(),
        userId: v.string(),
    })
        .global()
        // Unique: two registrations of one phone racing each other must not leave a row for each account.
        .index("by_token", ["token"], { unique: true })
        .index("by_userId", ["userId"]),

    /**
     * better-auth's own rate-limit store.
     *
     * `src/server.ts` deliberately does not run `ensureMigrated` (it drives
     * better-auth's migrator, which the Lunora D1 adapter does not support and
     * which `process.exit`s the isolate). Every other better-auth table is
     * declared here for that reason — this one was missed, so `/api/auth/*`
     * answered 500 with `D1_ERROR: no such table: rateLimit` on the first
     * request that tripped the limiter.
     *
     * Column names are better-auth's, not ours: it queries this table directly.
     */
    rateLimit: defineTable({
        count: v.number(),
        key: v.string(),
        lastRequest: v.number(),
    })
        .externallyManaged()
        .global()
        .index("key", ["key"])
        // `auth/rate-limit-sweep.ts` deletes rows past every limiter window.
        .index("by_lastRequest", ["lastRequest"]),

    /**
     * Backing table for `@lunora/ratelimit`'s `createDbStore`.
     *
     * Root shard, deliberately NOT `.global()`, for two reasons:
     *
     *  1. The store reads through `query()/withIndex()`, which the D1 backend
     *     does not implement — on a `.global()` table every rate-limited
     *     mutation dies with "the legacy query()/withIndex() reader is not
     *     available on the D1 (global) backend".
     *  2. Each operation is a read-then-write with no enclosing transaction.
     *     In a DO the input gate serialises that pair; on D1 nothing does, so
     *     concurrent callers would both read the same count and both be let
     *     through.
     */
    rateLimits: defineTable({
        key: v.string(),
        prev: v.optional(v.number()),
        ts: v.number(),
        value: v.number(),
    })
        .externallyManaged()
        .index("by_key", ["key"])
        // `lib/rate-limit-sweep.ts` deletes rows past every limit's retention.
        .index("by_ts", ["ts"]),

    /**
     * A value the agent asked the user for with `requestSecret` (an API key, a token),
     * kept behind the opaque `ref` the agent sees. `encryptedValue` is BYOK-style
     * ciphertext (`lib/encryption.ts`, `provider-keys`); it exists only while the
     * row is `saved` and is removed in the same write that marks it `used`
     * (`chat/lib/secret-requests.ts`). `use` is the destination the user approved
     * on the card, so a consumer cannot send the value anywhere else. The
     * housekeeping sweep deletes a row once `expiresAt` has passed.
     */
    requestedSecrets: defineTable({
        approvalId: v.string(),
        createdAt: v.number(),
        encryptedValue: v.optional(v.string()),
        expiresAt: v.number(),
        label: v.string(),
        ref: v.string(),
        // The reply that asked (`toolApprovalRuns.config.replyKey`): ending it drops this row's ciphertext, another reply's end does not.
        replyKey: v.optional(v.string()),
        status: v.union(v.literal("saved"), v.literal("used"), v.literal("abandoned")),
        threadId: v.string(),
        use: v.union(
            v.object({ header: v.string(), kind: v.literal("mcp_header"), server: v.string(), url: v.optional(v.string()) }),
            v.object({ kind: v.literal("provider_key"), provider: v.string() }),
        ),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_ref", ["ref"])
        .index("by_expiresAt", ["expiresAt"])
        .index("by_threadId", ["threadId"])
        .index("by_userId", ["userId"]),

    // Develop mode (`source-control/`): the review a user is writing on a pull request, kept on the
    // server so it follows them across devices. One row per (user, host origin, repository, number);
    // `commitId` is the head the comment lines refer to. A submit claims the row (`submittingAt` > 0,
    // a lease) and the row goes only once the host has confirmed the review.
    reviewDrafts: defineTable({
        body: v.string(),
        comments: v.array(vDraftComment),
        commitId: v.string(),
        createdAt: v.number(),
        hostOrigin: v.string(),
        number: v.number(),
        repository: v.string(),
        // Moves on every edit: a finished submit tells an edited draft from the one it sent.
        revision: v.number(),
        // When a submit claimed the draft; 0 when none is running.
        submittingAt: v.number(),
        updatedAt: v.number(),
        userId: v.string(),
        verdict: v.union(vReviewVerdict, v.null()),
    })
        .shardBy("userId")
        .index("by_user_and_pull", ["userId", "hostOrigin", "repository", "number"]),

    // Develop mode: a pull request a person put back in the review queue for a while (`source-control/queue-functions.ts`). At most
    // 200 a person; a row is swept once `until` has passed.
    reviewQueueSkips: defineTable({
        hostOrigin: v.string(),
        number: v.number(),
        repository: v.string(),
        until: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_until", ["until"])
        .index("by_user_and_pull", ["userId", "hostOrigin", "repository", "number"]),

    // The user's outbound run webhook (`run-webhooks/`): one row per user. The secret is encrypted ("tool-keys") and is never
    // read back; a rotation replaces it.
    runWebhooks: defineTable({
        createdAt: v.number(),
        enabled: v.boolean(),
        secretCiphertext: v.string(),
        updatedAt: v.number(),
        url: v.string(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId", ["userId"]),

    sandboxActions: defineTable({
        action: v.string(),
        command: v.optional(v.string()),
        durationMs: v.optional(v.number()),
        exitCode: v.optional(v.number()),
        sessionId: v.id("sandboxSessions"),
        stderr: v.optional(v.string()),
        stdout: v.optional(v.string()),
        success: v.number(),
        timestamp: v.number(),
    }).index("by_sessionId_timestamp", ["sessionId", "timestamp"]),

    sandboxSessions: defineTable({
        // Set for a bot's computer: one long-lived sandbox per bot, paused when idle
        // and resumed on the next call (`chat/tools/sandbox-node.ts`). No threadId.
        botId: v.optional(v.id("bots")),
        cleanupFnId: v.optional(v.string()),
        completedAt: v.optional(v.number()),
        errorMessage: v.optional(v.string()),
        lastActivityAt: v.number(),
        sandboxId: v.optional(v.string()),
        startedAt: v.number(),
        status: v.string(),
        templateId: v.optional(v.string()),
        threadId: v.optional(v.id("threads")),
        timeoutMs: v.optional(v.number()),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_threadId_status", ["threadId", "status"])
        .index("by_botId_status", ["botId", "status"])
        .index("by_userId", ["userId"])
        .index("by_status", ["status"]),

    /**
     * A site login the user saved for the agent's browser (`vault/site-logins.ts`). The password is encrypted
     * (`site-logins` key purpose) and leaves the server only as the keystrokes the browser types. No audit triggers:
     * a history snapshot would keep the ciphertext after the row is gone.
     */
    savedSiteLogins: defineTable({
        createdAt: v.number(),
        encryptedPassword: v.string(),
        label: v.optional(v.string().max(80)),
        // The exact origin (`https://example.com`); a fill types only into a page of this origin.
        origin: v.string().max(255),
        // The page with the login form, an https:// URL on `origin` without its fragment (`vault/lib/site-origin.ts#normalizeSignInUrl`).
        // The fill opens only this page, or the site's front page when unset, never one the model picks.
        signInUrl: v.optional(v.string().max(2048)),
        // Teammates whose threads may use the login. None: only the user's own chats (threads without a teammate).
        teammateIds: v.optional(v.array(v.id("bots"))),
        updatedAt: v.number(),
        userId: v.string(),
        username: v.string().max(320),
    })
        .shardBy("userId")
        .index("by_userId_origin", ["userId", "origin"]),

    /** The token an organization's directory calls `/scim/v2` with (`scim/`), one each, by its hash alone. */
    scimTokens: defineTable({
        /** When the directory was connected. A renewed token keeps it: it tells the users of this connection from those of one before. */
        connectedAt: v.number(),
        createdAt: v.number(),
        lastUsedAt: v.optional(v.number()),
        organizationId: v.string(),
        tokenHash: v.string(),
    })
        .global()
        .index("organizationId", ["organizationId"], { unique: true })
        .index("tokenHash", ["tokenHash"], { unique: true }),

    /**
     * The people an organization's directory sent (`scim/store.ts`). An active one may join; one that is not active keeps the account in
     * `userId` closed (`organization-security/access-reader.ts`), so a deleted one stays, with `deletedAt`.
     */
    scimUsers: defineTable({
        active: v.boolean(),
        /** Their address, in the form accounts are compared in. */
        address: v.string(),
        createdAt: v.number(),
        deletedAt: v.optional(v.number()),
        displayName: v.optional(v.string()),
        /** The domain of `address`: a closed account is closed only while the organization still proves it. */
        domain: v.string(),
        externalId: v.optional(v.string()),
        organizationId: v.string(),
        updatedAt: v.number(),
        /** The account whose access was closed: a member's, bound when it was. */
        userId: v.optional(v.string()),
        userName: v.string(),
        /** `userName` in lower case: a directory's names differ in more than case. */
        userNameKey: v.string(),
    })
        .global()
        .index("organizationId_address", ["organizationId", "address"], { unique: true })
        .index("organizationId_userNameKey", ["organizationId", "userNameKey"])
        .index("organizationId_externalId", ["organizationId", "externalId"])
        .index("address", ["address"])
        .index("userId", ["userId"]),

    /**
     * A secret the agent handed to the person with `sendSecret`, read out of a sandbox file. `encryptedValue` is ciphertext
     * (`lib/encryption.ts`, `sent-secrets`) and leaves the row when the person deletes it; the housekeeping sweep deletes the row
     * once `expiresAt` has passed. The chat holds the row's id and the label only (`chat/sent-secrets.ts`).
     */
    sentSecrets: defineTable({
        createdAt: v.number(),
        encryptedValue: v.optional(v.string()),
        expiresAt: v.number(),
        label: v.string(),
        note: v.optional(v.string()),
        /** When the person first read it. */
        revealedAt: v.optional(v.number()),
        threadId: v.string(),
        toolCallId: v.string(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_expiresAt", ["expiresAt"])
        .index("by_threadId", ["threadId"])
        .index("by_userId_threadId_toolCallId", ["userId", "threadId", "toolCallId"]),

    session: defineTable({
        activeOrganizationId: v.optional(v.string()),
        activeTeamId: v.optional(v.string()),
        // How the sign-in was made (`auth/organization-access-guard.ts`): when it was proved, by which method, and whether a second
        // factor was shown in it. An app's grant inherits them from the web sign-in that approved it. Unset on older rows.
        authenticatedAt: v.optional(v.number()),
        // Which app a grant's session was made for (`auth/lib/sign-in-standing.ts#ClientGrantKind`), set only by the code
        // exchange from the code's redirect URI; unset on a web session. A browser extension's text is not the owner's typing.
        clientGrant: v.optional(v.string()),
        createdAt: v.number(),
        expiresAt: v.number(),
        impersonatedBy: v.optional(v.string()),
        ipAddress: v.optional(v.string()),
        secondFactorAt: v.optional(v.number()),
        /** `totp` or `passkey`. */
        secondFactorKind: v.optional(v.string()),
        signInMethod: v.optional(v.string()),
        /** The organization whose own identity provider made this sign-in. */
        ssoOrganizationId: v.optional(v.string()),
        token: v.string(),
        updatedAt: v.number(),
        userAgent: v.optional(v.string()),
        userId: v.string(),
    })
        .externallyManaged()
        .global()
        .index("expiresAt_userId", ["expiresAt", "userId"])
        .index("token", ["token"])
        .index("userId", ["userId"])
        .triggers((t) => auditTriggersFor(t, "session", AUDIT_TABLES["session"]!)),

    /**
     * The user shards that have been active, for the housekeeping fan-out
     * (`lib/shard-housekeeping.ts`). Per-user sweeps — expired temporary chats,
     * streams, presence, exports, lapsed claims — scan tables that now live on
     * each user's own shard, which the root cron tick cannot see. The tick reads
     * this census and runs the sweep ON each shard that is due.
     *
     * One row per shard, upserted at most once per isolate per throttle window.
     */
    shardActivity: defineTable({
        /** When the housekeeping sweep last ran on this shard. */
        housekeptAt: v.optional(v.number()),
        lastActiveAt: v.number(),
        /** The earliest time this shard has timed work due (a schedule trigger, a recurring task); cleared while a tick is in flight. */
        nextDueAt: v.optional(v.number()),
        /**
         * The shard may hold `rateLimits` rows: set by activity and by a charge that adds a row, cleared by the
         * dormant-shard sweep that leaves the table empty (`lib/shard-housekeeping.ts`).
         */
        rateLimitsPending: v.optional(v.boolean()),
        /**
         * When the shard's oldest retained rows expire (`gdpr/retention.ts`), or `NO_RETENTION_DUE` when it holds none (a number, not an absent
         * field, so clearing it is one field write). The shard tick prunes only once this has come, so a tick for other work does not read the
         * retained rows.
         */
        retentionDueAt: v.optional(v.number()),
        shardKey: v.string(),
    })
        .global()
        .index("by_shardKey", ["shardKey"])
        .index("by_lastActiveAt", ["lastActiveAt"])
        .index("by_nextDueAt", ["nextDueAt"])
        .index("by_rateLimitsPending_lastActiveAt", ["rateLimitsPending", "lastActiveAt"]),

    // An erasure's fence on one owner shard: while a row is here, pin writes of the account on this shard are refused in the same
    // transaction as their insert, so a write that commits after the shard's sweep cannot be kept (`lib/account-moves.ts`).
    shardPinFences: defineTable({
        createdAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user", ["userId"]),

    /**
     * Lookup from a key known BEFORE the owner is to the owner's shard:
     * a public share token, a messenger
     * connection id, a trigger id. The rows they name live on the owner's shard,
     * so a webhook or anonymous public view finds the shard here first.
     *
     * `key` is `<kind>:<value>`; `lib/shard-routes.ts` builds and reads it.
     */
    shardRoutes: defineTable({
        createdAt: v.number(),
        key: v.string(),
        ownerId: v.string(),
    })
        .global()
        .index("by_key", ["key"])
        .index("by_owner", ["ownerId"]),

    /**
     * Where a collaborator's pins on a thread another user owns live: the owner's shard. The pin writers record the route here
     * (`chat/pins/functions.ts`), and the collaborator's data export reads it (`gdpr/steps.ts#collectSharedPins`), so the pins
     * still export after the collaborator's grant is revoked.
     */
    sharedPinRoutes: defineTable({
        createdAt: v.number(),
        ownerId: v.string(),
        threadId: v.id("threads"),
        userId: v.string(),
    })
        .global()
        .index("by_owner", ["ownerId"])
        .index("by_thread", ["threadId"])
        .index("by_user_and_thread", ["userId", "threadId"]),

    /**
     * What was shared, unshared or changed, and by whom (`sharing-history/record.ts`): one small immutable row per effect, fixed fields
     * only. Ids, never names, titles, e-mail addresses, tokens or text. `.global()`: the readers cross users (an owner reads what a
     * member did) and a row on the actor's shard would be out of the owner's reach. Written by `recordSharingEvent` after the effect, read
     * by procedures that decide the viewer, pseudonymised by account erasure (`sharing-history/gdpr.ts`) and deleted after 12 months.
     * `kind` is spelled out here because codegen reads columns only as written; `sharing-history/events.ts` pins it to its list.
     */
    sharingEvents: defineTable({
        /** Who did it: a user id, `system` for an end nobody chose, or `deleted-user` once the account is erased. */
        actorId: v.string(),
        at: v.number(),
        itemId: v.string(),
        itemKind: v.union(v.literal("thread"), v.literal("skill"), v.literal("ruleFile")),
        itemRef: v.optional(v.string()),
        kind: v.union(
            v.literal("thread.made_public"),
            v.literal("thread.made_private"),
            v.literal("thread.snapshot_created"),
            v.literal("thread.snapshot_revoked"),
            v.literal("thread.org_shared"),
            v.literal("thread.org_unshared"),
            v.literal("thread.invited"),
            v.literal("thread.invite_revoked"),
            v.literal("thread.invite_accepted"),
            v.literal("thread.access_changed"),
            v.literal("thread.access_removed"),
            v.literal("skill.shared"),
            v.literal("skill.unshared"),
            v.literal("skill.access_changed"),
            v.literal("skill.edited_by_other"),
            v.literal("ruleFile.access_changed"),
            v.literal("proposal.requested"),
            v.literal("proposal.accepted"),
            v.literal("proposal.rejected"),
            v.literal("proposal.withdrawn"),
            v.literal("proposal.stale"),
            v.literal("proposal.expired"),
        ),
        /** Access levels, or a thread permission, before and after. */
        levelFrom: v.optional(v.string()),
        levelTo: v.optional(v.string()),
        organizationId: v.optional(v.string()),
        /** The item's owner at that time. */
        ownerId: v.string(),
        projectId: v.optional(v.string()),
        proposalId: v.optional(v.string()),
        /** Who it is about (the grantee); an id only. Never set on an invite, which has an e-mail address and no account yet. */
        subjectId: v.optional(v.string()),
        /** The writer ran as an administrator acting as the user. Never the administrator's id. */
        viaAdmin: v.optional(v.boolean()),
    })
        .global()
        .index("by_organization_and_at", ["organizationId", "at"])
        .index("by_project_and_at", ["projectId", "at"])
        .index("by_actor_and_at", ["actorId", "at"])
        .index("by_subject_and_at", ["subjectId", "at"])
        .index("by_owner_and_at", ["ownerId", "at"])
        .index("by_item_and_at", ["itemId", "at"])
        .index("by_at", ["at"]),

    /**
     * The claim `@lunora/auth`'s `inviteOnly()` plugin takes while the first account signs up (`allowFirstUser`), transcribed from the
     * plugin's own `schema` block like `signUpInvitation`. This app leaves `allowFirstUser` off (`auth/invitations.ts`), so the table stays
     * empty; better-auth still checks that it exists, and `auth.schema.test.ts` fails without it. `claimKey` is unique because the plugin
     * takes the claim with an insert that a second, concurrent one must lose. Holds no account data: there is nothing to erase or export.
     */
    signUpBootstrap: defineTable({
        claimKey: v.string(),
        expiresAt: v.number(),
    })
        .externallyManaged()
        .global()
        .index("claimKey", ["claimKey"], { unique: true }),

    /**
     * Sign-up invitations for `@lunora/auth`'s `inviteOnly()` plugin.
     *
     * Hand-transcribed from the plugin's own `schema` block, like every other
     * better-auth table here — better-auth's SQL store issues raw SQL against
     * these column names, so a rename is a runtime `no column named …` inside a
     * 500 with an empty body, not a type error. Fields and nullability match the
     * plugin exactly: `acceptedAt`, `tokenHash`, `invitedBy` optional; `email`
     * unique; `createdAt` and `expiresAt` required.
     *
     * `tokenHash` is a SHA-256 — the plaintext token is returned once by
     * `createSignUpInvitation` and never stored, so a lost invitation link is
     * reissued rather than recovered.
     *
     * Dates are `v.number()` because that is how every other better-auth table
     * here stores them.
     */
    signUpInvitation: defineTable({
        acceptedAt: v.optional(v.number()),
        createdAt: v.number(),
        email: v.string(),
        expiresAt: v.number(),
        invitedBy: v.optional(v.string()),
        tokenHash: v.optional(v.string()),
    })
        .externallyManaged()
        .global()
        // `email` is the only thing an invitation is matched on, on both the
        // sign-up middleware path and the user-create gate.
        .index("email", ["email"])
        // `pruneSignUpInvitations` sweeps by expiry.
        .index("expiresAt", ["expiresAt"]),

    skillFiles: defineTable({
        hash: v.string(),
        language: v.optional(v.string()),
        name: v.string(),
        sizeBytes: v.number(),
        skillId: v.id("skills"),
        storageId: v.string(),
        type: v.string(),
    })
        .global()
        .index("by_skill_and_type", ["skillId", "type"])
        .index("by_hash", ["hash"])
        .relations((r) => {
            return {
                skill: r.one("skills", { field: "skillId" }),
            };
        }),

    skillHistory: defineTable({
        changeType: v.string(),
        config: v.optional(vSkillConfig),
        createdAt: v.number(),
        instructions: v.string(),
        note: v.optional(v.string()),
        skillId: v.id("skills"),
        userId: v.string(),
        variables: v.optional(
            v.array(
                v.object({ defaultValue: v.optional(v.string()), description: v.optional(v.string()), name: v.string(), required: v.optional(v.boolean()) }),
            ),
        ),
        version: v.number(),
    })
        .shardBy("userId")
        .index("by_skill_version", ["skillId", "version"])
        .index("by_user", ["userId"])
        .relations((r) => {
            return {
                skill: r.one("skills", { field: "skillId" }),
            };
        }),

    skillInvocations: defineTable({
        createdAt: v.number(),
        durationMs: v.optional(v.number()),
        errorMessage: v.optional(v.string()),
        parameters: v.optional(v.any()),
        skillId: v.id("skills"),
        status: v.string(),
        threadId: v.optional(v.string()),
        trigger: v.string(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user", ["userId"])
        .index("by_thread", ["threadId"])
        .index("by_skill_and_status", ["skillId", "status"])
        .relations((r) => {
            return {
                skill: r.one("skills", { field: "skillId" }),
            };
        }),

    skillRatings: defineTable({
        createdAt: v.number(),
        rating: v.number(),
        skillId: v.id("skills"),
        updatedAt: v.optional(v.number()),
        userId: v.string(),
    })
        .global()
        .index("by_user_and_skill", ["userId", "skillId"])
        .index("by_skill", ["skillId"]),

    skills: defineTable({
        category: v.optional(v.string()),
        config: v.optional(vSkillConfig),
        currentVersion: v.optional(v.number()),
        description: v.string(),
        icon: v.optional(v.string()),
        instructions: v.string(),
        name: v.string(),
        /**
         * What the other members of the organization a skill is shared with may do, set by its owner (`skills/access.ts`). Absent or
         * `none` = no level: the owner and the organization's admins edit. Cleared by writing `none`, never `null` or a removal.
         */
        orgAccess: v.optional(v.union(v.literal("none"), v.literal("view"), v.literal("suggest"), v.literal("edit"))),
        organizationId: v.optional(v.string()),
        /**
         * When someone other than the owner first wrote any of it: a write by an organization admin or a member at `edit`, an accepted
         * suggestion, or the fork of another's skill. A run then reads its text as another's (`skills/executor.ts#skillsHoldOthersText`),
         * whatever its sharing is now. Never cleared.
         */
        othersWroteAt: v.optional(v.number()),
        pluginInstallId: v.optional(v.string()),
        pluginMarker: v.optional(v.string()),
        // Set while a plugin update holds the skill aside (its slug moved, not counted toward the free limit) until its removal or restore.
        pluginSetAsideAt: v.optional(v.number()),
        // The slug the skill held before it was set aside; it goes back when that slug is still free.
        pluginSetAsideSlug: v.optional(v.string()),
        slug: v.string(),
        source: v.union(
            v.object({ type: v.literal("editor") }),
            v.object({ type: v.literal("plugin"), version: v.string() }),
            v.object({ commitSha: v.optional(v.string()), path: v.optional(v.string()), repoUrl: v.string(), type: v.literal("github") }),
            v.object({ originalSkillId: v.string(), type: v.literal("official") }),
            v.object({ filename: v.string(), type: v.literal("upload"), uploadedAt: v.number() }),
        ),
        // When the level last became `suggest`. A suggestion made before it belongs to an earlier period and is void.
        suggestingSince: v.optional(v.number()),
        tags: v.optional(v.array(v.string())),
        updatedAt: v.optional(v.number()),
        userId: v.string(),
        variables: v.optional(
            v.array(
                v.object({ defaultValue: v.optional(v.string()), description: v.optional(v.string()), name: v.string(), required: v.optional(v.boolean()) }),
            ),
        ),
        version: v.optional(v.string()),
        visibility: v.optional(v.string()),
    })
        .global()
        .index("by_user_and_slug", ["userId", "slug"])
        .index("by_organization", ["organizationId"])
        .index("by_category", ["category"])
        .index("by_visibility", ["visibility"])
        .index("by_plugin_install", ["pluginInstallId"])
        .index("by_plugin_marker", ["pluginMarker"])
        .searchIndex("search_skills_name", { field: "name", filterFields: ["userId"] })
        .searchIndex("search_skills_description", { field: "description", filterFields: ["userId"] })
        .relations((r) => {
            return {
                files: r.many("skillFiles", { field: "skillId" }),
                history: r.many("skillHistory", { field: "skillId" }),
                invocations: r.many("skillInvocations", { field: "skillId" }),
                userSkills: r.many("userSkills", { field: "skillId" }),
            };
        }),

    skillStats: defineTable({
        lastUsedAt: v.optional(v.number()),
        rating: v.optional(v.number()),
        ratingCount: v.optional(v.number()),
        skillId: v.id("skills"),
        usageCount: v.optional(v.number()),
    })
        .global()
        .index("by_skillId", ["skillId"])
        .index("by_usage", ["usageCount"])
        .relations((r) => {
            return {
                skill: r.one("skills", { field: "skillId" }),
            };
        }),

    // Develop mode: a Git server the user connected with an access token (`source-control/host-connections.ts`). The token is
    // bound to `origin` and `basePath`: it is never sent anywhere else, and no write changes the address of a stored token.
    // Encrypted (purpose `source-control-tokens`) and never returned.
    sourceControlConnections: defineTable({
        /** The folder the server is mounted under, `/gitlab`; empty at the root. */
        basePath: v.string(),
        createdAt: v.number(),
        encryptedToken: v.string(),
        /** When the host ends the token; null when it does not say. */
        expiresAt: v.union(v.number(), v.null()),
        kind: vConnectedHostKind,
        /** Whose token it is on the host. */
        login: v.string(),
        origin: v.string(),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user_and_host", ["userId", "origin", "basePath"]),

    /**
     * An organization's identity provider (`@better-auth/sso`, `auth/organization-sso.ts`), one each. better-auth's columns: the two
     * configurations are JSON text, encrypted because they hold the client secret.
     */
    ssoProvider: defineTable({
        /** The organization's proved domains, comma-separated: kept by `organization-security/domain-store.ts`. */
        domain: v.string(),
        domainVerified: v.optional(v.boolean()),
        issuer: v.string(),
        oidcConfig: v.optional(v.string()),
        organizationId: v.optional(v.string()),
        providerId: v.string(),
        samlConfig: v.optional(v.string()),
        /** The owner who connected it. */
        userId: v.string(),
    })
        .externallyManaged()
        .global()
        .index("organizationId", ["organizationId"], { unique: true })
        .index("providerId", ["providerId"], { unique: true })
        .index("userId", ["userId"]),

    /**
     * Where a collaborator's saved send claims live: the chat owner's shard. A collaborator's send is claimed on the owner's shard
     * (`chat/start-claim.ts`), out of reach of the collaborator's own account erasure, so the claim's writer records the route here
     * and the erasure sweeps each owner shard it names (`gdpr/steps.ts#eraseStartClaimsOnOwnerShards`). One row per pair.
     */
    startClaimRoutes: defineTable({
        // The account the sender is: the sender's own id at first, and the account a guest merged into after a guest merge
        // (`lib/account-merge.ts` re-points it), so the erasure of that account finds the claims the guest made.
        accountId: v.string(),
        createdAt: v.number(),
        ownerId: v.string(),
        // The id the claims on the owner's shard are tagged with: it never changes.
        userId: v.string(),
    })
        .global()
        .index("by_account", ["accountId"])
        .index("by_owner", ["ownerId"])
        .index("by_user_and_owner", ["userId", "ownerId"]),

    streamDeltas: defineTable({
        end: v.number(),
        parts: v.array(v.any()),
        start: v.number(),
        streamId: v.id("streamingMessages"),
    }).index("streamId_start_end", ["streamId", "start", "end"]),

    streamingMessages: defineTable({
        agentName: v.optional(v.string()),
        format: v.optional(v.union(v.literal("UIMessageChunk"), v.literal("TextStreamPart"))),
        model: v.optional(v.string()),
        order: v.number(),
        provider: v.optional(v.string()),
        providerOptions: v.optional(v.record(v.string(), v.record(v.string(), v.any()))),
        state: v.union(
            v.object({
                kind: v.literal("streaming"),
                lastHeartbeat: v.number(),
                timeoutFnId: v.optional(v.string()),
            }),
            v.object({
                cleanupFnId: v.optional(v.string()),
                endedAt: v.number(),
                kind: v.literal("finished"),
            }),
            v.object({
                kind: v.literal("aborted"),
                reason: v.string(),
            }),
        ),
        // Denormalised from `state.kind` — Lunora cannot index nested field paths.
        stateKind: v.union(v.literal("streaming"), v.literal("finished"), v.literal("aborted")),
        stepOrder: v.number(),
        threadId: v.id("threads"),
        userId: v.optional(v.string()),
    })
        .shardBy("userId")
        .index("threadId_state_order_stepOrder", ["threadId", "stateKind", "order", "stepOrder"])
        .index("by_userId", ["userId"]),

    // A `delegateToSubAgent` run (`sub-agents/`): a headless agent run in its
    // own child thread, whose answer is posted back to `parentThreadId`.
    // `depth` is 1 under a user's own thread, 2 under a sub-agent's.
    subAgentRuns: defineTable({
        // The last heartbeat of a cloud run's loop (`sub-agents/execute.ts`): a running run whose beat goes stale died
        // with its worker, and `watchRunBeat` ends it. Unset until the first beat; `startedAt` stands in for it.
        beatAt: v.optional(v.number()),
        // The task, trigger or eval run whose chain this run belongs to (`sub-agents/logic.ts:chainSourceKey`); unset for a
        // chain the owner's chat started. One waiting child per source (`chainWaitProblem`); an eval's chain never waits.
        chainSource: v.optional(v.string().max(200)),
        // The round of that task (`taskRuns`) this run belongs to, for its tools and the servers they call.
        chainTaskRunId: v.optional(v.string().max(200)),
        childThreadId: v.optional(v.string()),
        // Set on a run the user typed into a worker thread (`dispatchToWorker`); the dedupe key of that dispatch.
        clientId: v.optional(v.string()),
        completedAt: v.optional(v.number()),
        createdAt: v.number(),
        depth: v.number(),
        // Who sent this dispatch (`sub-agents/logic.ts:DISPATCH_SOURCES`); unset on rows from before it was recorded.
        dispatchedBy: v.optional(vDispatchSource),
        error: v.optional(v.string()),
        // How many times a host run's message met a busy computer and was put back in line to try again
        // (`sub-agents/host-runs.ts:HOST_START_MAX_ATTEMPTS`); unset until the first.
        hostStartAttempts: v.optional(v.number()),
        // A host run's turn (`persistentStreams.hostTurnId`): the host's `turn_end` finishes the run that sent it,
        // and a turn nobody dispatched (one typed in the desktop window) finishes none.
        hostTurnId: v.optional(v.string()),
        // An admin acting as the person sent the dispatch, or started the reply that did: a computer is sent no account guidance with it.
        impersonated: v.optional(v.literal(true)),
        // A coding agent on a computer started the worker (`acp/own-tools.ts`): its runs are told nothing of the person's. Every run of the worker carries it.
        leadOnComputer: v.optional(v.literal(true)),
        // Set when the loop of a run that was stopped while running is known to be gone (it reported, or the
        // reaper fired): until then it may still write into the worker's thread, so the next message waits.
        loopExitedAt: v.optional(v.number()),
        // Unset = a one-shot run. A worker's child thread is created with its first run and every later
        // dispatch is one more row on it; the worker is the thread, not a table.
        mode: v.optional(vSubAgentRunMode),
        organizationId: v.optional(v.string()),
        // Set on such a run when nothing but what the user typed, in their own sign-in, is in its message.
        ownWords: v.optional(v.boolean()),
        // The delegating run's model, inherited when still allowed.
        parentModel: v.optional(v.string()),
        parentThreadId: v.string(),
        // When the run's current post check is due: a release that would not move it forward schedules nothing.
        postCheckAt: v.optional(v.number()),
        // The token of the run's current post check (`postResult`): a check acts only while its token is current, so a
        // release supersedes the pending one instead of adding a second loop.
        postCheckId: v.optional(v.string()),
        // Why the result never reached the parent thread, once the retries ran out. Terminal: set
        // instead of `resultPostedAt`, never with it.
        postFailed: v.optional(v.string()),
        // A one-shot run's reaper deadline once it waited on an approval (`awaiting`): the approval's expiry while it
        // waits, a fresh run window once it resumes. Unset = the window from `createdAt`.
        reapAt: v.optional(v.number()),
        // When the lead's pause released this queued run (`releaseHeldRuns`): its reaper window starts again from here.
        releasedAt: v.optional(v.number()),
        result: v.optional(v.string()),
        // When the result was written to the parent thread, in the same transaction as the message.
        // The post waits while the parent is still streaming (`sub-agents/functions.ts:postRunResult`).
        resultPostedAt: v.optional(v.number()),
        // When the reply that waited for the result ended well, so it is delivered there (`sub-agents/waits.ts`): set instead
        // of `resultPostedAt`, and nothing is posted.
        resultTakenAt: v.optional(v.number()),
        // The reply (`replyKey`) whose saved wait answer holds the result; posted after all if that reply does not end well.
        resultTakenBy: v.optional(v.string()),
        // The approval id the run last resumed with (`resumeRunForAnswer`): its continuation streams under that key.
        resumedBy: v.optional(v.string()),
        // The role the run launched with, resolved at admission (`sub-agents/roles.ts`).
        role: v.optional(vSubAgentRunRole),
        runner: v.optional(vSubAgentRunner),
        skillSlug: v.optional(v.string()),
        startedAt: v.optional(v.number()),
        status: vSubAgentRunStatus,
        task: v.string(),
        // Unset = the child's normal headless tool set.
        toolAllowlist: v.optional(v.array(v.string())),
        toolCallId: v.optional(v.string()),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_parentThreadId_and_status", ["parentThreadId", "status"])
        .index("by_childThreadId", ["childThreadId"])
        .index("by_childThreadId_and_status", ["childThreadId", "status"])
        // A waiting run's deadline, for the backstop that reaps one whose own reaper was lost (`reapOverdueWaits`).
        .index("by_status_and_reapAt", ["status", "reapAt"])
        .index("by_user_and_status", ["userId", "status"])
        .index("by_user_and_toolCallId", ["userId", "toolCallId"])
        .index("by_user_and_createdAt", ["userId", "createdAt"])
        // A chain source's waiting child, which refuses that source's next delegation (`admitSubAgentRun`).
        .index("by_chainSource_and_status", ["chainSource", "status"])
        // The retention sweep (`gdpr/retention.ts`), which serves a whole shard.
        .index("by_createdAt", ["createdAt"]),

    systemPromptPresets: defineTable({
        createdAt: v.number(),
        description: v.optional(v.string()),
        modelId: v.optional(v.string()),
        name: v.string(),
        organizationId: v.optional(v.string()),
        prompt: v.string(),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId_modelId", ["userId", "modelId"]),

    /**
     * One row per agent attempt at a task (`tasks/execute.ts`): round 0 is the
     * first attempt of a cycle, rounds 1..N are verifier-driven repairs. `cycle`
     * is the task's `activeCycle` token when the round was claimed — the claim
     * and the completion both check it, which is what makes a retried or late
     * action a no-op instead of a second run.
     */
    taskRuns: defineTable({
        completedAt: v.optional(v.number()),
        // Where a run of a coding agent on the person's computer is, and what it left there in numbers (`tasks/computer.ts`).
        computer: v.optional(vTaskRunComputer),
        cycle: v.string(),
        error: v.optional(v.string()),
        finalAnswer: v.optional(v.string()),
        origin: vTaskRunOrigin,
        round: v.number(),
        // The limits the task had when this round was claimed: what the run could use, whatever the task says since.
        scope: v.optional(vTaskScope),
        // Set exactly on a `skipped` row: one for all the slots in a row that passed for one reason.
        skipped: v.optional(vTaskSkippedRow),
        startedAt: v.number(),
        status: vTaskRunStatus,
        taskId: v.id("tasks"),
        threadId: v.optional(v.string()),
        // Tools that send or pay which the run was not offered, as nobody could approve them (`tasks/AGENTS.md`).
        unavailableTools: v.optional(vUnavailableTools),
        userId: v.string(),
        verdict: v.optional(vVerdict),
    })
        .shardBy("userId")
        .index("by_task_and_startedAt", ["taskId", "startedAt"])
        .index("by_cycle_and_round", ["cycle", "round"])
        // The owner's runs that wrote into one chat, for the chat to name their task (`getThreadTasks`).
        .index("by_user_and_thread", ["userId", "threadId"])
        .index("by_user", ["userId"]),

    // Agent-run tasks with a verifier (`tasks/`). Sharded with `goals` and
    // `taskRuns`, which the same mutations write.
    tasks: defineTable({
        // The current queue cycle's token; unset when the task is at rest.
        activeCycle: v.optional(v.string()),
        attemptCount: v.number(),
        // Made with an API key (`true`) or by the person in the app (`false`): its runs' prompts say so (`chat/lib/attached-text.ts#TaskAuthor`). Unset for
        // one the agent proposed or from before this.
        byKey: v.optional(v.boolean()),
        // Set exactly while `precheck` is, so the cap on what looks at sources counts these tasks by index (`tasks/watchers.ts`).
        checksFirst: v.optional(v.boolean()),
        // Set when a coding agent, not the chat agent, works the task (`coding-agents/`).
        codingAgent: v.optional(vCodingAgentAssignment),
        // Set when a coding agent on the person's own computer works the task (`tasks/computer.ts`). Only the person's own sign-in sets, changes or starts one.
        computerAgent: v.optional(vTaskComputerAgent),
        // The queued cycle waits for that computer.
        computerWait: v.optional(vTaskComputerWait),
        createdAt: v.number(),
        // "agent" when the chat agent proposed this task and the person approved it (`chat/follow-ups.ts`); unset for one the person made.
        createdBy: v.optional(v.literal("agent")),
        // Recurrence, in the trigger schedule format (5-field cron), read in `timezone`.
        cronExpression: v.optional(v.string()),
        // Who began the chain the current cycle belongs to, or the last one, or whoever approved its result. A task on a computer that waits for this one starts by itself
        // only behind `owner`.
        cycleBegunBy: v.optional(vTaskBegunBy),
        // What asked for the current cycle, or the last one: a round that waited out a pause goes on as what it was.
        cycleOrigin: v.optional(vTaskRunOrigin),
        // One of the owner's own paired messenger connections that is told, in generic text and a link, when a run
        // finishes with a result (`notifications/messenger-delivery.ts`). Unset = off.
        deliverTo: v.optional(v.id("messengerConnections")),
        dependsOn: v.array(v.id("tasks")),
        // A coding agent on the person's computer proposed it (`chat/follow-ups.ts#createFollowUpFromComputer`): its runs are told nothing of the person's.
        fromComputer: v.optional(v.literal(true)),
        goalId: v.optional(v.id("goals")),
        instructions: v.string(),
        // How the last run ended and who worked it, until the next one is asked for. Unset too where a person decided on the result, or no run came to an end.
        lastEnd: v.optional(vTaskLastEnd),
        lastError: v.optional(v.string()),
        // Why the last run did not go where the task says, and when (`vTaskRunNoticeReason`); cleared by a run that did.
        lastRunNotice: v.optional(v.object({ at: v.number(), reason: vTaskRunNoticeReason })),
        lastRunThreadId: v.optional(v.string()),
        // The model gate's one sentence for a `nothing_to_do` skip: plain text about a page, bounded and redacted.
        lastSkipNote: v.optional(v.string()),
        // The last recurrence slot the sweep let pass without a run, and why (`tasks/AGENTS.md`).
        lastSkippedAt: v.optional(v.number()),
        lastSkipReason: v.optional(vTaskSkipReason),
        maxRepairRounds: v.number(),
        model: v.optional(v.string()),
        nextRunAt: v.optional(v.number()),
        // The creator's active organization when the task was last saved —
        // server-side, never from args. Lets a headless run resolve a skill
        // shared with that organization, after re-checking membership.
        organizationId: v.optional(v.string()),
        parentTaskId: v.optional(v.id("tasks")),
        // Recurring tasks: look at these sources at each slot and run only when something changed (`tasks/precheck.ts`). Absent = off.
        precheck: v.optional(vPrecheck),
        // The change the current work was given, until that work is done or given up. It can quote another person's chat: never sent to a
        // client or exported.
        precheckGiven: v.optional(vTaskGiven),
        // The look the last due slot waits for; one at a time.
        precheckLook: v.optional(vTaskLook),
        // When a look last finished, whatever it found.
        precheckLookedAt: v.optional(v.number()),
        // When each source was last observed, the cursors, and the sources unreadable several slots in a row, as on `triggers`. Never sent to a client.
        precheckSeen: v.optional(v.array(vPrecheckSeen)),
        precheckState: v.optional(vPrecheckState),
        // The kept chat that holds what a check brought: a run in it gets no shell, also once the task checks nothing any more (`tasks/scope.ts`).
        precheckThreadId: v.optional(v.string()),
        precheckUnreadable: v.optional(v.array(vPrecheckUnreadable)),
        // The project a run's new thread is filed in; a run continues a thread only while it is still in this project.
        projectId: v.optional(v.id("projects")),
        // 0-100, the chat's reasoning-effort scale; unset leaves it to the skill or the model.
        reasoningEffort: v.optional(v.number()),
        // Denormalised "has a `cronExpression` or a `waitAfterRunMinutes`", so the due scan has an equality prefix.
        recurring: v.boolean(),
        resultSummary: v.optional(v.string()),
        reviewNote: v.optional(v.string()),
        // Where a recurring run goes; unset is a new thread each run.
        runDestination: v.optional(vTaskRunDestination),
        // The runs in a row that only the owner can cure, until one succeeds (`count`), and since a round last started, the causes that
        // have a row in the run history (`logged`) and the one the owner was last told of (`tasks/schedule-pause.ts`).
        runStreak: v.optional(v.object({ count: v.number(), logged: v.optional(v.array(vTaskStartRefusal)), told: v.optional(vTaskStartRefusal) })),
        // Set while the schedule is off (`nextRunAt` is unset with it) until the owner turns it back on: they paused it, or its runs could not
        // start or failed (`reason` says which).
        schedulePaused: v.optional(v.object({ at: v.number(), reason: v.string() })),
        // What the task's runs may use, as limits on what they would get anyway (`tasks/scope.ts`). Unset limits nothing.
        scope: v.optional(vTaskScope),
        skillId: v.optional(v.id("skills")),
        // The chat an agent-created task was proposed in (`createdBy: "agent"`).
        sourceThreadId: v.optional(v.string()),
        // The tool call that created an agent-created task (`createdBy: "agent"`): the durable record that the call was handled,
        // which outlives the once-only claim (`chat/follow-ups.ts`).
        sourceToolCallId: v.optional(v.string()),
        // Replaced by `runStreak`: nothing reads or writes it. Rows of before still hold it, and dropping a column takes a migration.
        startRefusals: v.optional(v.object({ count: v.number(), told: vTaskStartRefusal })),
        status: vTaskStatus,
        // When the stuck sweep next looks at this task; unset once its episode has no notice left (`tasks/AGENTS.md`).
        stuckCheckAt: v.optional(v.number()),
        // The last stuck notice sent (2 or 7 idle days) and the episode it was sent in (`updatedAt` when that began).
        stuckNotice: v.optional(v.object({ days: v.number(), since: v.number() })),
        successCriteria: v.optional(v.string()),
        // The IANA zone the cron is read in; unset is UTC. In the `follow` mode it is the person's own, kept in step (`tasks/follow-zone.ts`).
        timezone: v.optional(v.string()),
        timezoneMode: v.optional(vTimeZoneMode),
        title: v.string(),
        updatedAt: v.number(),
        userId: v.string(),
        // Repeats without a clock: the next run starts this many minutes after the last one ended. Never set together with `cronExpression`.
        waitAfterRunMinutes: v.optional(v.number()),
    })
        .shardBy("userId")
        .index("by_user_and_status", ["userId", "status"])
        .index("by_user_and_goal", ["userId", "goalId"])
        // A person's recurring tasks, bounded by `MAX_RECURRING_TASKS_PER_USER` (`chat/follow-ups.ts` counts the agent's).
        .index("by_user_and_recurring", ["userId", "recurring"])
        // The tasks that count against the cap on what looks at sources (`tasks/watchers.ts`).
        .index("by_user_and_checksFirst", ["userId", "checksFirst"])
        // The automation a tool call made, found by the person, the chat and the call (`chat/follow-ups.ts#createdByCall`): two chats may share a call id.
        .index("by_user_and_source_thread_call", ["userId", "sourceThreadId", "sourceToolCallId"])
        .index("by_recurring_and_nextRunAt", ["recurring", "nextRunAt"])
        .index("by_status_and_updatedAt", ["status", "updatedAt"])
        .index("by_status_and_stuckCheckAt", ["status", "stuckCheckAt"])
        // Finds every task announcing to one connection when it is unpaired or deleted (`tasks/delivery.ts`).
        .index("by_deliverTo", ["deliverTo"]),

    /**
     * A scheduled task proposed from the user's own messages (`tasks/suggestions.ts`), waiting for an accept or a
     * dismiss. Nothing here runs: accepting creates a task through the normal path and records its id. The row keeps
     * the proposal in the task's own shape and only the ids of the chats it came from, never message text.
     */
    taskSuggestions: defineTable({
        createdAt: v.number(),
        // The proposed schedule, in the task's format (5-field cron), read in `timezone`.
        cronExpression: v.string(),
        // Set with `status` when the person accepts or dismisses.
        decidedAt: v.optional(v.number()),
        instructions: v.string(),
        // Where it came from: the chats (at most `MAX_SUGGESTION_SOURCES`) whose messages the idea was drawn from.
        sourceThreadIds: v.array(v.string()),
        status: vTaskSuggestionStatus,
        // The task an accept created.
        taskId: v.optional(v.id("tasks")),
        // The IANA zone the person had when it was proposed, which the schedule is meant in; unset is UTC.
        timezone: v.optional(v.string()),
        title: v.string(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user_and_status_and_createdAt", ["userId", "status", "createdAt"])
        // The trim of decided rows keeps the most recently decided (`trimDecidedSuggestions`).
        .index("by_user_and_status_and_decidedAt", ["userId", "status", "decidedAt"]),

    team: defineTable({
        createdAt: v.number(),
        // better-auth 1.7.3's seat counter: `addTeamMemberWithLimit` reserves a
        // seat by incrementing it before inserting the `teamMember` row. A NULL
        // here fails its `memberCount < limit` guard, so every insert must write
        // a number — better-auth writes 0, and so does our `createTeam`. Optional
        // only so the schema-drift gate reads it as additive.
        memberCount: v.optional(v.number()),
        name: v.string(),
        organizationId: v.string(),
        updatedAt: v.optional(v.number()),
    })
        .externallyManaged()
        .global()
        .index("organizationId", ["organizationId"])
        .index("name", ["name"])
        .triggers((t) => auditTriggersFor(t, "team", AUDIT_TABLES["team"]!)),

    // A teammate's access to one connection (`connectors/access.ts`). No row means the default, read and write. Owned by the
    // connectors module; erased with the user (`connectors/gdpr.ts`).
    teammateConnectorAccess: defineTable({
        botId: v.id("bots"),
        connectorSlug: v.string().max(200),
        level: v.union(v.literal("read_only"), v.literal("read_write"), v.literal("none")),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_botId_connectorSlug", ["botId", "connectorSlug"])
        // The app proxy's check for a call that names no thread: every teammate's setting for one connection (`access.ts`).
        .index("by_userId_connectorSlug", ["userId", "connectorSlug"])
        .index("by_userId", ["userId"])
        .triggers((t) => auditTriggersFor(t, "teammateConnectorAccess", AUDIT_TABLES["teammateConnectorAccess"]!)),

    teamMember: defineTable({
        createdAt: v.optional(v.number()),
        // SHA-256 of `[teamId, userId]`, written by better-auth 1.7.3 as its
        // per-team uniqueness key. Our own `addTeamMember` leaves it unset;
        // better-auth falls back to the (teamId, userId) pair lookup.
        membershipKey: v.optional(v.string()),
        // OURS, not better-auth's — it never writes this column, so it must be
        // optional or every better-auth insert into `teamMember` fails. A row
        // without one is a plain member (`team-helpers.ts`).
        role: v.optional(v.union(v.literal("admin"), v.literal("member"))),
        teamId: v.string(),
        userId: v.string(),
    })
        .global()
        .index("userId", ["userId"])
        .index("teamId_userId", ["teamId", "userId"])
        .index("teamId_role", ["teamId", "role"])
        .index("membershipKey", ["membershipKey"])
        .triggers((t) => auditTriggersFor(t, "teamMember", AUDIT_TABLES["teamMember"]!)),
    teamSettings: defineTable({
        allowedModels: v.optional(v.array(v.string())),
        organizationId: v.string(),
        teamId: v.string(),
    })
        .global()
        .index("teamId", ["teamId"])
        .index("organizationId", ["organizationId"])
        .triggers((t) => auditTriggersFor(t, "teamSettings", AUDIT_TABLES["teamSettings"]!)),

    temporaryThreads: defineTable({
        expiresAt: v.number(),
        retentionHours: v.optional(v.number()),
        /**
         * An unsaved skill draft an Agent Builder "test drive" runs against. It
         * lives on this row so it is deleted with the temporary thread, and a
         * thread converted to permanent drops it and runs as plain chat.
         */
        skillDraft: v.optional(
            v.object({
                config: v.optional(vSkillConfig),
                instructions: v.string(),
                name: v.string(),
            }),
        ),
        threadId: v.id("threads"),
        userId: v.optional(v.string()),
    })
        .shardBy("userId")
        .index("by_thread", ["threadId"])
        .index("by_expiresAt", ["expiresAt"])
        .index("by_userId_expiresAt", ["userId", "expiresAt"]),

    threadAccess: defineTable({
        expiresAt: v.optional(v.number()),
        grantedAt: v.number(),
        grantedBy: v.string(),
        /** The thread's owner — the shard the thread lives on, and the key `authorizeShard` admits the grantee to. */
        ownerId: v.optional(v.string()),
        permission: v.union(v.literal("read"), v.literal("write"), v.literal("admin")),
        /** Advanced by every write to the grant (`agent/grant-revision.ts`); absent on a grant from before revisions (0). */
        revision: v.optional(v.number()),
        threadId: v.id("threads"),
        userId: v.string(),
    })
        // `.global()`, not `.shardBy("userId")`: read across users.
        .global()
        .index("by_thread_and_user", ["threadId", "userId"])
        .index("by_user_and_owner", ["userId", "ownerId"])
        // The shared-with-me list: a user's grants newest first, paged without sorting them all.
        .index("by_user_and_granted_at", ["userId", "grantedAt"])
        // The grants on a user's chats: a guest merge's last check and the owner's erasure, without a table scan.
        .index("by_owner", ["ownerId"])
        .relations((r) => {
            return {
                thread: r.one("threads", { field: "threadId" }),
            };
        }),
    /**
     * The last revision of a thread grant (`agent/grant-revision.ts`), one row per thread and grantee. It outlives the
     * grant row, so a grant written after a removal continues past the removal's revision and a denial names it. Erased
     * when the chat is deleted for good (`revokeThreadGrantsJob` with `purge`) and with either user's account.
     */
    threadAccessRevisions: defineTable({
        /** The thread's owner, so the owner's account deletion erases the row. */
        ownerId: v.optional(v.string()),
        revision: v.number(),
        threadId: v.id("threads"),
        /** The grantee. */
        userId: v.string(),
    })
        .global()
        // Unique: two writers that both find no row cannot both make one (`advanceGrantRevision`).
        .index("by_thread_and_user", ["threadId", "userId"], { unique: true })
        .index("by_user_and_owner", ["userId", "ownerId"])
        .index("by_owner", ["ownerId"]),
    // A person's named set of their own chats, across projects (`chat/collections/`). Sharded with `threads`: a member holds its id
    // in `threads.collectionId`, and every write here runs on the owner's shard. A collection holds no archive or snooze state of its
    // own; those stay on each member.
    threadCollections: defineTable({
        // The tag palette (`THREAD_TAG_COLORS`), spelled inline because codegen reads columns only as written here;
        // `chat/collections/functions.ts` pins it to the palette.
        color: v.union(
            v.literal("gray"),
            v.literal("red"),
            v.literal("orange"),
            v.literal("amber"),
            v.literal("green"),
            v.literal("teal"),
            v.literal("blue"),
            v.literal("violet"),
            v.literal("pink"),
        ),
        createdAt: v.number(),
        // A lucide icon's name, drawn in the collection's colour in place of its dot. Unset shows the dot.
        icon: v.optional(v.string()),
        name: v.string(),
        // When the agent named it from a chat that did not hold only the person's words (`chat/sidebar-agent.ts`): the tools that list
        // names hand it on as another's. Never cleared.
        nameByOthersAt: v.optional(v.number()),
        pinnedAt: v.optional(v.number()),
        // The whole section takes a light shade of the colour, not only its mark.
        tinted: v.optional(v.boolean()),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user_and_createdAt", ["userId", "createdAt"]),
    /**
     * A rolling summary of the older rows of ONE path of a thread, made while it
     * sits idle (`agent/thread-summaries.ts`) and fed to the agent ahead of the
     * recent rows. Keyed on the thread and the last row it covers: the context
     * builder uses it only while that row is still an ancestor of the prompt, so
     * a branch the user switched away from never leaks into the other. A few rows
     * per thread (`SUMMARIES_KEPT_PER_THREAD`), erased with the thread.
     */
    threadContextSummaries: defineTable({
        /**
         * A compaction nobody asked for by itself: the idle-summary opt-in did (`tasks/warm-compaction.ts`), or it extends one made so.
         * It is read and kept only while that opt-in holds, as an idle summary is.
         */
        bySetting: v.optional(v.literal(true)),
        /** Rows of the path covered, counted from its top; orders the rows of one thread. */
        coveredCount: v.number(),
        coveredUpToMessageId: v.id("messages"),
        createdAt: v.number(),
        /**
         * `"compact"` marks a compaction (`agent/thread-compaction.ts`): the user asked for it (or the auto-compact
         * threshold did), so the context builder also drops the rows it covers from what the model is sent, and it
         * does not depend on the idle-summary opt-in. Absent = an idle summary. The stored messages are never touched.
         */
        kind: v.optional(v.literal("compact")),
        summary: v.string(),
        /**
         * The untrusted sources (`devices/lib/taint.ts`) of the rows folded into the summary and of the one it
         * extends. A device call made while the thread holds a summary carries them, so text the model read
         * once, then lost to the window, still makes the call ask. Empty = clean.
         */
        taintedBy: v.array(vDeviceTaintSource),
        /** Which sources `taintedBy` could name when it was written (`TAINT_VERSION`). Absent on rows from before it was kept. */
        taintVersion: v.optional(v.number()),
        threadId: v.id("threads"),
        /** The thread's owner, whose shard this row lives on and whose account erases it. */
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_threadId", ["threadId"])
        .index("by_userId", ["userId"]),

    // Whether a person follows a thread for new-reply notifications (`chat/follows/functions.ts`). A row exists only
    // once a state is set (by the person, or by share/accept); no row means "off".
    // Global (D1) like `threadAccess`: the follower, the thread's owner and the erasure of either read the same rows.
    threadFollows: defineTable({
        createdAt: v.number(),
        state: v.union(v.literal("on"), v.literal("off"), v.literal("muted")),
        threadId: v.id("threads"),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .global()
        .index("by_thread", ["threadId"])
        .index("by_user_and_thread", ["userId", "threadId"], { unique: true })
        .relations((r) => {
            return {
                thread: r.one("threads", { field: "threadId" }),
            };
        }),

    threadGoals: defineTable({
        // The highest round whose review has been claimed (`chat/goals/internal.ts#claimGoalRound`):
        // the review job is queued at least once, and only the delivery that claims a round reviews it.
        claimedRound: v.optional(v.number()),
        config: vGoalRunConfig,
        costMicrodollars: v.number(),
        createdAt: v.number(),
        endedAt: v.optional(v.number()),
        maxCostMicrodollars: v.number(),
        maxRounds: v.number(),
        organizationId: v.optional(v.string()),
        // The user row that opened the latest round; the review reads the rows after it.
        promptMessageId: v.string(),
        // The round whose review waits for a pause of the bot or of everything to end (`chat/pause-release.ts`).
        reviewHeld: v.optional(v.number()),
        // Reviews recorded so far.
        round: v.number(),
        // The user's own message that started the goal: where the thread shows it.
        startMessageId: v.string(),
        status: vThreadGoalStatus,
        stopReason: v.optional(vGoalStopReason),
        text: v.string(),
        threadId: v.id("threads"),
        updatedAt: v.number(),
        userId: v.string(),
        verdicts: v.array(vGoalVerdict),
    })
        .shardBy("userId")
        .index("by_thread", ["threadId"])
        .index("by_thread_and_status", ["threadId", "status"])
        .index("by_user", ["userId"])
        .index("by_status_and_updatedAt", ["status", "updatedAt"])
        .relations((r) => {
            return {
                thread: r.one("threads", { field: "threadId" }),
            };
        }),

    /**
     * A guest link for one thread (`chat/guest-links.ts`): what a person without access can use to LEAVE a
     * message for the owner. It grants no read of the thread. Only the SHA-256 of the link token is stored
     * (the owner sees the token once, at creation), and `guestHash` is the hash of the one browser's token
     * that first posted. It lasts 24 hours; revoking, archiving or deleting the thread removes it with its
     * held messages. Routed from `shardRoutes` (`guest-link`) so an anonymous request finds the owner's shard.
     */
    threadGuestLinks: defineTable({
        createdAt: v.number(),
        expiresAt: v.number(),
        guestHash: v.optional(v.string()),
        linkHash: v.string(),
        threadId: v.id("threads"),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_thread_expiresAt", ["threadId", "expiresAt"])
        .index("by_linkHash", ["linkHash"])
        .index("by_expiresAt", ["expiresAt"])
        .index("by_userId", ["userId"]),

    /**
     * A message a guest left through a link. UNTRUSTED text that waits here: nothing reads it into a model,
     * a title or a summary. Only the owner's Send hands it to the owner's own client, which sends it through
     * the ordinary path; `sent` records that, so the guest sees it was taken up. Dismiss deletes the row.
     */
    threadGuestMessages: defineTable({
        createdAt: v.number(),
        linkId: v.id("threadGuestLinks"),
        status: v.union(v.literal("held"), v.literal("sent")),
        text: v.string(),
        threadId: v.id("threads"),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_link", ["linkId"])
        .index("by_thread", ["threadId"])
        .index("by_userId", ["userId"]),

    threadInvites: defineTable({
        /** The id the person accepted under, which their messages in the chat carry: a guest's merge re-points `acceptedBy` and not those. */
        acceptedAs: v.optional(v.string()),
        acceptedAt: v.optional(v.number()),
        acceptedBy: v.optional(v.string()),
        expiresAt: v.number(),
        invitedBy: v.string(),
        invitedEmail: v.string(),
        inviteToken: v.string(),
        /** The thread's owner, so a token redeemed from the invitee's shard leads to the thread's. */
        ownerId: v.optional(v.string()),
        permission: v.union(v.literal("read"), v.literal("write"), v.literal("admin")),
        status: v.union(v.literal("pending"), v.literal("accepted"), v.literal("expired"), v.literal("revoked")),
        threadId: v.id("threads"),
    })
        // `.global()`, not `.shardBy("userId")`: read across users.
        .global()
        .index("by_thread", ["threadId"])
        .index("by_invite_token", ["inviteToken"])
        // An owner's pending invites, for the share card pass that finds a chat whose card never got its gate (`agent/share-card-jobs.ts#discoverShareCards`).
        .index("by_owner", ["ownerId"])
        // Who a guest that wrote in a chat became (`agent/deleted-authors.ts`).
        .index("by_accepted_as", ["acceptedAs"])
        // Every other way an invite names a person, for the account erasure (`agent/gdpr.ts#eraseThreadInvitesForUser`).
        .index("by_accepted_by", ["acceptedBy"])
        .index("by_invited_by", ["invitedBy"])
        .index("by_invited_email", ["invitedEmail"])
        .relations((r) => {
            return {
                thread: r.one("threads", { field: "threadId" }),
            };
        }),

    // The issues a thread is about: the owner pasted their links into it (`source-control/issue-links.ts`). One row per
    // thread and `url`, which is the identity: two Linear workspaces can both have ENG-12.
    threadIssueLinks: defineTable({
        createdAt: v.number(),
        createdBy: v.union(v.literal("owner"), v.literal("agent")),
        // The tracker's address, e.g. `https://github.com` or `https://acme.atlassian.net`.
        hostOrigin: v.string(),
        // Lower-cased, what search looks up: `octo/hello#12`, `eng-12`.
        key: v.string(),
        // The issue number on GitHub, GitLab and Azure DevOps, so `#12` finds it.
        number: v.optional(v.number()),
        // Set on the link of a chat that was opened to work on the issue (`source-control/issue-work.ts`), not on one that only names it.
        startedWork: v.optional(v.literal(true)),
        threadId: v.id("threads"),
        tracker: v.union(v.literal("azure"), v.literal("github"), v.literal("gitlab"), v.literal("jira"), v.literal("linear")),
        // Built from the parsed parts of the pasted link, never the pasted text.
        url: v.string(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user_and_threadId", ["userId", "threadId"])
        .index("by_user_and_key_url", ["userId", "key", "url"])
        .index("by_user_and_number", ["userId", "number"]),

    threadKnowledge: defineTable({
        addedAt: v.number(),
        knowledgeFileId: v.id("knowledgeFiles"),
        threadId: v.id("threads"),
    })
        .index("by_threadId", ["threadId"])
        .index("by_knowledgeFileId", ["knowledgeFileId"]),

    // A locked thread's passcode. Kept OUT of `threads` (thread docs reach
    // clients raw), on the owner's shard next to the thread. Hash, salt and the
    // failure/backoff state never leave the backend. `epoch` is what proofs are
    // bound to: rotated by lock, change and removal, so old proofs die.
    threadPasscodes: defineTable({
        createdAt: v.number(),
        epoch: v.string(),
        failedAttempts: v.number(),
        // Set once the chat's file links are indexed (`agent/file-link-backfill.ts`). Unset: the lock gate scans messages.
        filesIndexedAt: v.optional(v.number()),
        hash: v.string(),
        iterations: v.number(),
        lockoutUntil: v.optional(v.number()),
        salt: v.string(),
        threadId: v.id("threads"),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_thread", ["threadId"])
        .index("by_userId", ["userId"])
        .relations((r) => {
            return {
                thread: r.one("threads", { field: "threadId" }),
            };
        }),

    threadPins: defineTable({
        createdAt: v.number(),
        // A document pin's document (in the same thread) and its kind, which the pins tab shows as its icon.
        documentId: v.optional(v.id("documents")),
        documentKind: v.optional(v.string()),
        // An image pin's place among the message's images (`kind: "image"`, `imageOrdinals` in chat-ui); a message pin has none.
        imageIndex: v.optional(v.number()),
        // An image pin's key, a hash of where its image is stored (`imageKeyOf` in the web app): found wherever the image now
        // sits, which an image index alone cannot do when an earlier image is gone. No address is stored.
        imageKey: v.optional(v.string()),
        // What is pinned: the whole message (absent, as every pin before images), one image of it, or a document of the thread.
        kind: v.optional(v.union(v.literal("message"), v.literal("image"), v.literal("document"))),
        // The message a pin quotes. A document pin has one only when its document was made by a message.
        messageId: v.optional(v.string()),
        messageRole: v.union(v.literal("user"), v.literal("assistant")),
        note: v.optional(v.string()),
        selectedText: v.optional(v.string()),
        threadId: v.id("threads"),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_thread", ["threadId"])
        .index("by_thread_and_document", ["threadId", "documentId"])
        .index("by_user_and_thread", ["userId", "threadId"])
        // One document pin per person and document, so pinning the same document again finds it.
        .index("by_user_and_document", ["userId", "documentId"])
        .relations((r) => {
            return {
                thread: r.one("threads", { field: "threadId" }),
            };
        }),

    /**
     * A chat deleted for good (`agent/grant-revision.ts#markThreadPurged`): written by its grant purge before the purge
     * reads a grant or a revision, and read by every write that makes one (a new grant, a new count) after its own write,
     * which then takes it back. So a write the purge's reads miss (an invite accept already past its invite read) finds
     * the mark. Holds no user; dropped a day after the purge finishes (`dropThreadPurgeMark`), when no such write is left.
     *
     * `claimedUntil`: a claim, not yet a mark (`claimThreadPurge`). The delete's first page writes it before anything else, since a job it
     * schedules can only write the mark after the page committed; it refuses grants the same way until that time, and lapses if the page
     * never commits.
     */
    threadPurgeMarks: defineTable({
        claimedUntil: v.optional(v.number()),
        purgedAt: v.number(),
        threadId: v.id("threads"),
    })
        .global()
        // Unique: a purge redelivered or run twice (a delete and the account's erasure) writes one mark.
        .index("by_thread", ["threadId"], { unique: true }),

    threadRelationships: defineTable({
        branchPoint: v.optional(v.number()),
        // "side": a side chat started beside its parent (`chat/side-chat.ts`); the parent is read, never written.
        branchType: v.optional(v.union(v.literal("branch"), v.literal("continuation"), v.literal("comparison"), v.literal("side"), v.literal("subagent"))),
        createdAt: v.number(),
        parentThreadId: v.id("threads"),
        threadId: v.id("threads"),
        userId: v.optional(v.string()),
    })
        .shardBy("userId")
        .index("by_thread", ["threadId"])
        .index("by_parent_and_thread", ["parentThreadId", "threadId"])
        .index("by_userId", ["userId"])
        .relations((r) => {
            return {
                parentThread: r.one("threads", { field: "parentThreadId" }),
                thread: r.one("threads", { field: "threadId" }),
            };
        }),

    threads: defineTable({
        // Cache of the agent the active path runs on, for the thread list and the composer's
        // first paint; the path's last `agentSwitch` row decides (`agent/agent-switch.ts`).
        // Unset = the thread was never switched, and every send keeps its own model.
        activeAgent: v.optional(vAgentRef),
        // The message the user last pointed the in-thread branch switcher at.
        // Unset = the thread never branched, and reads stay on the linear fast
        // path. The displayed path descends from here by latest child.
        activeLeafMessageId: v.optional(v.string()),
        // When the chat was last archived (by hand, idle, or for a merge). A merge that predates it was covered by that archive, so a
        // later read does not archive the reopened chat again for it (`agent/auto-archive.ts`). Kept on reopen.
        archivedAt: v.optional(v.number()),
        // Each send resolves to one concrete model chosen by the gateway's query routing (`chat/lib/auto-model.ts`).
        // `model` stays a concrete id (the fallback); unset = off. Never set on a switched thread's behalf.
        autoModel: v.optional(v.boolean()),
        // The last run paused for the owner (a tool approval, or an askUser question). Set in the
        // same patch that ends the run (`chat/lib/agent-run.ts#setThreadStatus`); removed by any
        // write that puts the thread back to `running` (`agent/table-writes.ts#patchThread`).
        awaitingInput: v.optional(v.union(v.literal("approval"), v.literal("question"))),
        // The bot this chat was started with. Set once at creation; its
        // instructions are read live on each run (`chat/lib/agent-run.ts`).
        botId: v.optional(v.id("bots")),
        // The organization a temporary chat was started in, kept for its permission cap only
        // (`chat/lib/run-permission-cap.ts`). A temporary chat is never filed under `organizationId`, so it stays off that
        // organization's list, but a later turn sent from another space must not lift the cap it started under.
        // Written by `agent/threads.ts#createTemporaryThread`. Saving or branching the chat files the lasting chat under this
        // organization while its owner is a member, and keeps this field instead once they left (`placeLastingChat`).
        capOrganizationId: v.optional(v.string()),
        category: v.optional(v.string()),
        // The person's own `threadCollections` row this chat is filed in, at most one (`chat/collections/functions.ts`). Owner-only
        // state: a viewer's read never carries it (`OWNER_STATE_KEYS`), and no trigger reads it.
        collectionId: v.optional(v.id("threadCollections")),
        // The newest context reset on the ACTIVE path, kept by `syncActiveAgent` and the clear writers so a reply reads it in
        // one lookup (`agent/context-reset.ts#resetForTip`). "" = none on the path; unset = not known (walk the path).
        contextResetMessageId: v.optional(v.string()),
        // Creation time in ms, the sidebar's sort key. `_creationTime` is system-set and
        // cannot carry an imported chat's source time; unset on rows from before this column.
        createdAt: v.optional(v.number()),
        createdBy: v.optional(v.string()),
        customSystemPrompt: v.optional(v.string()),
        deleted: v.optional(v.boolean()),
        deletedAt: v.optional(v.number()),
        // Set on a hard delete's first page (`agent/threads.ts`): the thread is going, and a sub-agent's result no longer
        // posts into it (`isGoneParent`), whatever page the delete is on.
        deletingAt: v.optional(v.number()),
        dictationLanguage: v.optional(v.string()),
        // Entries (`connector:<slug>`, `server:<name>`) of the servers the owner turned off for this chat, at most 50
        // (`chat/thread-servers.ts`). Owner-only state: a viewer's read never carries it (`OWNER_STATE_KEYS`); every run in the chat
        // leaves them out. Absent = nothing off.
        disabledConnectors: v.optional(v.array(v.string())),
        enabledFeatures: v.optional(v.array(v.string())),
        externalThreadId: v.optional(v.string()),
        // The grant removal holding suggestion requests back: a short lease on the chat's own row, read by the request's admission in
        // one transaction (`agent/followup-suggestions.ts`). `expiresAt` 0 (or in the past) is no lease. A request in flight is a claim
        // in `idempotencyClaims` now; `followupDispatch` is only what a version from before that wrote, still honoured while it lives.
        followupDispatch: v.optional(v.object({ claimedAt: v.number(), expiresAt: v.number(), requestId: v.optional(v.string()) })),
        followupRevoke: v.optional(v.object({ claimedAt: v.number(), expiresAt: v.number() })),
        // Multi-agent group chat: participants (skill ids) and who-speaks mode.
        // Written only by `chat/group/functions.ts`, which checks access.
        groupChat: v.optional(vGroupChat),
        // Set once `/clear` writes a context reset on this thread (`chat/context-reset.ts`): unset, a reply never
        // reads the thread's pointer (`agent/context-reset.ts#resetForTip`).
        hasContextReset: v.optional(v.boolean()),
        // Set once a switch on this thread stores a handoff (`chat/agent-switch.ts`): unset, a reply never
        // walks the path looking for one (`agent/agent-switch.ts#handoffAboveOf`).
        hasHandoff: v.optional(v.boolean()),
        // The coding agent and the paired computer of the chat's newest session, for its row in the list. A copy: a session row is written on every
        // report of a running agent, so the list does not read it. Kept by whatever opens a session (`agent/table-writes.ts#setThreadHost`). Unset on a
        // cloud chat. Owner-only state (`OWNER_STATE_KEYS`).
        hostAgentKey: v.optional(v.string()),
        hostAgentLabel: v.optional(v.string()),
        hostDeviceId: v.optional(v.id("devices")),
        // A command the agent left running on a paired computer waits for the person, at the latest until then: when the last command
        // of the chat will have ended (`devices/person-wait.ts`). Removed once it goes on or ends.
        inputNeededUntil: v.optional(v.number()),
        isPublic: v.optional(v.boolean()),
        isTemporary: v.optional(v.boolean()),
        // Whether a merged pull request leaves this chat open where `userSettings.autoArchiveMergedChats` would archive it, and who
        // decided: the agent, or the owner, whose choice the agent never changes (`source-control/merge-keep.ts`). Owner-only state.
        keepAfterMerge: v.optional(v.object({ by: v.union(v.literal("agent"), v.literal("owner")), keep: v.boolean() })),
        language: v.optional(v.string()),
        lastCompressionStartedAt: v.optional(v.number()),
        // When the last run finished successfully; written with the status write that ends it.
        lastReplyAt: v.optional(v.number()),
        // When the last run failed; removed once a run starts, or ends without failing. A chat whose last run failed is not archived for
        // a merge (`agent/auto-archive.ts`). Written only by `agent/table-writes.ts#patchThread`, with the write that records the end.
        lastRunFailedAt: v.optional(v.number()),
        // When the user last saved a reply in the thread (not the prompt a routine run opens it with).
        // Written by `agent/messages.ts#addMessagesHandler`; the routines' quiet check reads it.
        lastUserMessageAt: v.optional(v.number()),
        // When the OWNER last viewed the latest reply; written only by `chat/thread-state.ts` (`markThreadViewed`, `markThreadUnread`).
        lastViewedAt: v.optional(v.number()),
        // Set while the thread has a passcode (locked). Content is refused
        // without a proof; `lib/thread-lock.ts`. The hash lives in `threadPasscodes`.
        lockedAt: v.optional(v.number()),
        // Set while a merge owes this chat an archive (`source-control/pr-thread-links.ts#setThreadMergeOwed`), cleared once its owed
        // links settle. The sweep reads a chat's links for an owed merge only while this is set, so a chat with none is never read.
        mergeOwed: v.optional(v.boolean()),
        // Where the sweep's scan for an owed merge stands in this chat's links, saved between sweeps for a chat too large to scan in
        // one mutation. Empty: the scan starts from the first link. Any new owed merge empties it, so a scan cannot pass that link.
        mergeOwedScan: v.optional(v.string()),
        // Moves each time a message's content is rewritten in place (`agent/messages.ts#updateMessage`): a fork that copies the history in
        // several batches refuses to open when it moved meanwhile (`acp/remote.ts#openHostFork`). Unset = never rewritten.
        messageContentRevision: v.optional(v.number()),
        messengerConnectionId: v.optional(v.id("messengerConnections")),
        mode: v.optional(v.string()),
        model: v.optional(v.string()),
        multiChat: v.optional(v.boolean()),
        order: v.optional(v.number()),
        organizationId: v.optional(v.string()),
        // The organization this chat is shared with, read-only (`agent/org-share.ts`). Set with its `threadShares` row; either
        // one alone grants nothing. Written only by `chat/sharing.ts#setThreadOrgShare` and the revocation jobs.
        orgSharedWith: v.optional(v.string()),
        // The marker of the share that set `orgSharedWith`, fresh with every share write and kept in the row (`threadShares.shareId`): a queued clear removes the field only if it still carries the marker it was told to remove, so a share written meanwhile survives it.
        orgShareId: v.optional(v.string()),
        // When the chat first took in words its owner did not write; set once, never cleared (`agent/others-words.ts`). Server-only.
        othersWordsAt: v.optional(v.number()),
        parentThreadIds: v.optional(v.array(v.string())),
        // How much of a cloud run the owner leaves unasked (`chat/lib/thread-permission-mode.ts`). Unset = "auto", today's
        // behaviour. Never set on a host thread, whose approvals keep their own rules.
        permissionMode: v.optional(v.union(v.literal("supervised"), v.literal("auto"), v.literal("full"))),
        pinnedAt: v.optional(v.number()),
        // The goal every following message in this chat runs with, until it is cleared (`chat/goals/functions.ts`).
        pinnedGoal: v.optional(vPinnedGoal),
        // A plugin install's child. Written only by internal wrappers.
        pluginInstallId: v.optional(v.string()),
        pluginMarker: v.optional(v.string()),
        projectId: v.optional(v.id("projects")),
        publicAccessToken: v.optional(v.string()),
        // When a pull request linked to the chat was last linked, changed state or merged. Kept by the `pullRequestThreads` triggers
        // (`source-control/pr-event-triggers.ts`), so every writer of a link counts. The settle rule reads it: an event brings an idle
        // chat back to the list. Owner-only state (`OWNER_STATE_KEYS`).
        pullRequestEventAt: v.optional(v.number()),
        reasoningEffort: v.optional(v.number()),
        // Where this thread's turns run (`acp/lib/host-thread.ts`): "host" = a coding agent on a paired
        // device. Unset = the cloud. Set at creation, never changed.
        runner: v.optional(v.literal("host")),
        // Moves up by one each time a run or an edit starts in the thread (`agent/table-writes.ts#takeThreadRunSeq`). It outlives the
        // streams it was handed to, so a stop by id can tell a replaced run after its replacement has been purged.
        runSeq: v.optional(v.number()),
        // The sync's claim on embedding this thread's texts (`thread-search.ts`): one job at a time, and it expires.
        searchClaim: v.optional(
            v.object({
                expiresAt: v.number(),
                id: v.string(),
                texts: v.array(v.object({ kind: v.union(v.literal("summary"), v.literal("title")), text: v.string() })),
            }),
        ),
        // When a sync last found the owner's model rules refusing the embedding model: replies re-sync such a thread at most daily.
        searchRefusedAt: v.optional(v.number()),
        // Set once the chat has a share card (`agent/share-card.ts`): the gate of the card trigger, and the due time of its pending
        // activity sync (0 = none pending). Written only by the card writers and the trigger's job; never a client field.
        shareCard: v.optional(v.number()),
        // When this chat last stopped being shareable (locked, trashed, made temporary): a snapshot link made at or before it is dead
        // for good, whatever state the chat is in now or what the removal job does (`chat/snapshots.ts#threadStillShareable`).
        // Only ever moved forward, by the write that ends sharing; restore and passcode removal never clear it.
        snapshotsEndedAt: v.optional(v.number()),
        // The newest snooze ordering: an owner's choice time (client clock, capped at the server's) or a wake's server time.
        // A queued snooze or unsnooze chosen before it changes nothing (`agent/table-writes.ts#setThreadSnooze`).
        snoozeChosenAt: v.optional(v.number()),
        // Hidden from the owner's active list until then. Written by `chat/thread-state.ts`, cleared by a wake (`agent/table-writes.ts#patchThread`).
        snoozedUntil: v.optional(v.number()),
        // Set while the chat is snoozed until a pull request linked to it changes: when the owner chose it, so only what came after counts.
        // `snoozedUntil` is then the latest it may stay away. The links it waits on carry the same time (`pullRequestThreads.snooze`), and a
        // read for a chat that no longer holds it changes nothing (`source-control/pr-snooze-poll.ts`). Owner-only state (`OWNER_STATE_KEYS`).
        snoozePullRequestSince: v.optional(v.number()),
        // Why such a snooze ended, until the owner opens the chat or snoozes it again. Owner-only state (`OWNER_STATE_KEYS`).
        snoozeWake: v.optional(vSnoozeWake),
        source: v.optional(v.string()),
        statelessMode: v.optional(v.boolean()),
        status: v.string(),
        summary: v.optional(v.string()),
        // Moves each time a reply is edited in place; a context summary is stored only if it did not move since the
        // run was prepared (`agent/thread-summaries.ts`). Unset = never edited.
        summaryEpoch: v.optional(v.number()),
        // When a summary run found the path too long to read from the top; later runs skip the walk.
        summaryPathTooLongAt: v.optional(v.number()),
        // Palette search by meaning (`agent/thread-search.ts`): the vector ids of the title and summary, embedded only for a
        // thread with enough turns and not locked. Derived data: never exported, and removed with the thread.
        summaryVectorId: v.optional(v.string()),
        // User-defined `threadTags` ids. NOT `tags` — that column holds
        // system-assigned source labels ("chat", "telegram", ...).
        tagIds: v.optional(v.array(v.string())),
        tags: v.optional(v.array(v.string())),
        teamId: v.optional(v.string()),
        title: v.optional(v.string()),
        titleVectorId: v.optional(v.string()),
        updatedAt: v.optional(v.number()),
        userId: v.optional(v.string()),
        // User turns on the thread, kept by the messages triggers (`agent/thread-search-triggers.ts`): the palette's turn gate reads it.
        userTurnCount: v.optional(v.number()),
        // The others-words mark version a chat a person started by typing was created under (`agent/others-words.ts`). Server-only.
        wordsMarkVersion: v.optional(v.number()),
        // Which sources may dispatch to this lead's workers; unset = the lead and the user.
        workerPolicy: v.optional(vWorkerPolicy),
    })
        .shardBy("userId")
        // The usage backfill's walk (`usage/backfill.ts`): a key no thread edit
        // moves, so a thread archived or restored mid-walk is neither skipped
        // nor seen twice.
        .index("by_userId", ["userId"])
        .index("by_user_and_status", ["userId", "status", "deleted"])
        // The sidebar page: newest created first.
        .index("by_user_and_status_createdAt", ["userId", "status", "deleted", "createdAt"])
        .index("by_user_and_pinned", ["userId", "pinnedAt"])
        .index("by_publicAccessToken", ["publicAccessToken"])
        // The person's own public chats, for the list of what they share (`shared-items/sources.ts`).
        .index("by_user_and_isPublic", ["userId", "isPublic"])
        .index("by_user_and_pinned_deleted", ["userId", "deleted", "pinnedAt"])
        .index("by_projectId", ["projectId"])
        .index("by_user_and_organization", ["userId", "organizationId"])
        .index("by_user_and_team", ["userId", "teamId"])
        .index("by_userId_externalThreadId", ["userId", "externalThreadId"])
        .index("by_user_and_order", ["userId", "order"])
        // Home's "recent threads" and the Daily Brief's "threads touched since".
        .index("by_user_and_updatedAt", ["userId", "updatedAt"])
        .index("by_plugin_install", ["pluginInstallId"])
        .index("by_plugin_marker", ["pluginMarker"])
        .index("by_user_and_organization_and_updatedAt", ["userId", "organizationId", "updatedAt"])
        // The chats that name an organization share (`agent/org-share-jobs.ts#sweepOrgSharedFields`): the sweep finds a field its row has left.
        .index("by_user_and_orgSharedWith", ["userId", "orgSharedWith"])
        // The chats that have a share card (`agent/share-card-jobs.ts#reconcileShareCards`): the housekeeping pass repairs a card its writers missed.
        .index("by_user_and_shareCard", ["userId", "shareCard"])
        // A collection's members, and the person's collected chats for the first-paint list (`chat/collections/`).
        .index("by_user_and_collection", ["userId", "collectionId"])
        // The few chats whose background command waits for the person, for the count of waiting chats.
        .index("by_user_and_inputNeededUntil", ["userId", "inputNeededUntil"])
        .searchIndex("title", { field: "title", filterFields: ["userId"] })
        .searchIndex("summary", { field: "summary", filterFields: ["userId"] })
        .triggers((t) => {
            return {
                ...threadSearchTriggers(t),
                ...groupSkillIndexTriggers(t),
                ...shareCardTriggers(t),
                ...mergedArchiveTriggers(t),
                ...othersWordsThreadTriggers(t),
            };
        })
        .relations((r) => {
            return {
                access: r.many("threadAccess", { field: "threadId" }),
                documents: r.many("documents", { field: "threadId" }),
                invites: r.many("threadInvites", { field: "threadId" }),
                messages: r.many("messages", { field: "threadId" }),
                parentRelationships: r.many("threadRelationships", { field: "parentThreadId" }),
                pins: r.many("threadPins", { field: "threadId" }),
                project: r.one("projects", { field: "projectId" }),
                relationships: r.many("threadRelationships", { field: "threadId" }),
            };
        }),

    /**
     * The card of a chat that is, or was, shared with others (`agent/share-card.ts`, which holds the state table): a title and an
     * activity time for a list of shared chats, so the list needs no request to each owner's shard. It DECORATES and never decides:
     * who may see or open a chat is the grant or the share row, and a card with neither grants nothing. One row per chat; the owner
     * shard's writers insert and patch it, and the sweep removes one nothing references.
     */
    threadShareCards: defineTable({
        lastActivityAt: v.number(),
        ownerId: v.string(),
        threadId: v.id("threads"),
        /** Unset for a chat that is locked, temporary or deleted: its title is never copied here. */
        title: v.optional(v.string()),
        updatedAt: v.number(),
    })
        // `.global()`: read across users by the lists that follow.
        .global()
        .index("by_thread", ["threadId"], { unique: true })
        .index("by_owner", ["ownerId"]),

    /**
     * The record of a chat shared with its organization (`agent/org-share.ts`, which holds the state table): one IMMUTABLE row per
     * share, inserted once and never updated; a re-share inserts a new row under a new `shareId`. This change only RECORDS shares and
     * ends them: nothing reads through a row yet. Admission, the follow-up, will let organization members read a chat only when the
     * thread's field carries the same `shareId` and the owner and the reader are still members. Erased with the chat, the
     * organization and either account.
     */
    threadShares: defineTable({
        organizationId: v.string(),
        orgPermission: v.literal("read"),
        orgSharedAt: v.number(),
        /** The thread's owner: the shard the chat lives on, and what the follow-up's shard routing will key on. */
        ownerId: v.string(),
        /** Unique per share (`<ms>.<uuid>`, its time first); the thread's `orgShareId` carries the same value while the share holds. */
        shareId: v.string(),
        threadId: v.id("threads"),
    })
        // `.global()`: read across users, and by the shard gate in raw SQL.
        .global()
        // Not unique: an earlier share's row may linger beside the current one until it is deleted.
        .index("by_thread", ["threadId"])
        .index("by_share", ["shareId"], { unique: true })
        .index("by_owner", ["ownerId"])
        .index("by_organization", ["organizationId"])
        // The organization's list of shared chats: newest share first, paged by cursor.
        .index("by_organization_and_shared_at", ["organizationId", "orgSharedAt"])
        // The shard gate's join: an owner's shares in an organization the caller belongs to.
        .index("by_owner_and_organization", ["ownerId", "organizationId"]),

    // User-defined thread labels. Sharded with `threads` because deleting a tag
    // strips its id from the owner's threads in the same mutation.
    threadTags: defineTable({
        // `THREAD_TAG_COLORS` from `chat/tags/logic.ts`, spelled inline because
        // codegen reads columns only as written here; `chat/tags/functions.ts`
        // pins the two together.
        color: v.union(
            v.literal("gray"),
            v.literal("red"),
            v.literal("orange"),
            v.literal("amber"),
            v.literal("green"),
            v.literal("teal"),
            v.literal("blue"),
            v.literal("violet"),
            v.literal("pink"),
        ),
        createdAt: v.number(),
        name: v.string(),
        order: v.number(),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user_and_order", ["userId", "order"]),

    threadVariables: defineTable({
        threadId: v.string(),
        updatedAt: v.number(),
        userId: v.string(),
        variables: v.array(v.object({ name: v.string(), value: v.string() })),
        // The names of the values an admin acting as the user changed or added, and kept (`prompts/functions.ts#markedNames`):
        // filled into a prompt, such a value marks the draft (`impersonated`).
        variablesByImpersonator: v.optional(v.array(v.string())),
    })
        .shardBy("userId")
        .index("by_thread", ["threadId"])
        .index("by_user", ["userId"]),

    /**
     * One row per `tool-approval-request` the agent paused on. `config` is a
     * snapshot of the run that paused (`chat/lib/tool-run-config.ts`), so the
     * post-approval continuation (`continueAfterToolApproval` in
     * `chat/execute.ts`) resumes with exactly the same model, tools, MCP servers
     * and instructions instead of re-deriving them. The status
     * transition `pending -> approved|denied` is what makes answering idempotent.
     */
    toolApprovalRuns: defineTable({
        approvalId: v.string(),
        config: vToolRunConfig,
        // Set when the call waits for a connector the person must sign in to again (`chat/lib/connector-sign-in-pause.ts`): the catalogue
        // connector's slug, nothing else. Answered only once that connector is signed in; an abandoned pause closes it like a secret card.
        connectorSignIn: v.optional(v.object({ slug: v.string(), source: v.literal("connector") })),
        createdAt: v.number(),
        // The pause the request was asked in: the first request's id, shared by every row of that pause. Absent on rows written before
        // it existed, which the reminder groups by creation time instead.
        pauseId: v.optional(v.string()),
        // For an `askUser` question only: its first question, cut to 200 characters (`chat/lib/request-preview.ts`), for the sidebar
        // row (`getWaitingDetails`). Never set for a tool approval, a secret card or a connector sign-in; absent when the text held a
        // sensitive-term placeholder. Goes with the row.
        preview: v.optional(v.string().max(200)),
        // When the one reminder push for this pending request went out (`lib/approval-reminder.ts`). Absent until it does.
        reminderSentAt: v.optional(v.number()),
        // The reply the request belongs to: `config.replyKey`, else the stream that answered it (`replyKeyOfStream` resolves the
        // same). Indexed so a stop that names a reply reads only that reply's pending requests. Absent on rows written before it
        // existed (`backfill-approval-reply-key`); `discardPausedThreadSecrets` still reads those through the pending index.
        replyKey: v.optional(v.string()),
        resolvedAt: v.optional(v.number()),
        resolvedBy: v.optional(v.string()),
        // Whether the request is a `requestSecret` card (false: a plain approval or a question). Absent on rows written before it
        // existed, which `discardPausedThreadSecrets` classifies from the saved messages instead.
        secretRequest: v.optional(v.boolean()),
        // The same for an MCP server the person added themselves: the name it is saved under, nothing else.
        serverSignIn: v.optional(v.object({ name: v.string() })),
        /** Who started the paused run, when that is not the chat's owner (`config.startedBy`, which no index reaches): their erasure finds it by this. */
        startedBy: v.optional(v.string()),
        status: v.union(v.literal("pending"), v.literal("approved"), v.literal("denied")),
        streamId: v.optional(v.string()),
        threadId: v.string(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_approvalId", ["approvalId"])
        .index("by_threadId", ["threadId"])
        // The reply a stream belongs to (`replyKeyOfStream`): one stream's snapshots, not the thread's whole history.
        .index("by_threadId_streamId", ["threadId", "streamId"])
        // A named stop's pending requests of one reply (`discardPausedThreadSecrets`).
        .index("by_threadId_status_replyKey", ["threadId", "status", "replyKey"])
        // Auto-archive's "does this thread still wait on a person" (`agent/auto-archive.ts`).
        .index("by_threadId_status_createdAt", ["threadId", "status", "createdAt"])
        .index("by_status_createdAt", ["status", "createdAt"])
        .index("by_status_resolvedAt", ["status", "resolvedAt"])
        // Only the requests a collaborator's run is waiting on (`chat/gdpr.ts#eraseRequestsStartedBy`).
        .index("by_startedBy", ["startedBy"])
        // The home dashboard's "needs you" (`home/overview.ts`).
        .index("by_userId_status_createdAt", ["userId", "status", "createdAt"]),

    triggerExecutions: defineTable({
        completedAt: v.optional(v.number()),
        // A delivery an agent on the person's computer works on, or that waits for that computer (`triggers/computer.ts`).
        computer: v.optional(vTriggerRunComputer),
        // Messenger announcement (`notifications/messenger-delivery.ts`): the connection the routine named when this run
        // FIRST settled with a result and a chat, and whether the announcement was scheduled. A redelivered settlement
        // announces only what was owed then, never to a destination enabled later or twice.
        deliverTo: v.optional(v.id("messengerConnections")),
        deliveryQueued: v.optional(v.boolean()),
        error: v.optional(v.string()),
        // The firing of an event trigger that started this run (its `eventState.firedAt`); absent on every other run, a manual one included.
        // A moment in time is switched off only by the run of its own firing (`switchOffFiredMoment`).
        firing: v.optional(v.number()),
        // With `pausedTrigger`: the run failed in a way no later run can cure (its owner left the organization), so a
        // re-sent pause notice gives that cause, not a streak of failures.
        pausedPermanently: v.optional(v.boolean()),
        // Set on the run whose failure paused its trigger, so a redelivered settlement re-sends the pause notice rather than the plain one.
        pausedTrigger: v.optional(v.boolean()),
        payload: v.optional(v.string()),
        // The text the agent was given (the rendered Input Template for a webhook, hidden characters removed), cut to 2,000 characters.
        // Set when the run settles.
        prompt: v.optional(v.string()),
        // When the saved prompt is cleared (`pruneExpiredRunPrompts`): 28 days after the run settled. Set with the prompt.
        promptExpiresAt: v.optional(v.number()),
        // Whether the saved prompt quoted text another person wrote in a thread a routine checks first (set with the prompt). The export blanks
        // such a prompt and its payload by this, whatever the routine checks later; a row without it falls back to the routine as it is now.
        quotesThread: v.optional(v.boolean()),
        startedAt: v.number(),
        // "filtered": a run that was skipped and ran nothing: a verified delivery whose payload failed the
        // trigger's filters, or a quiet routine's scheduled run with nothing to report. `error` holds the reason.
        // "stopped": a run on the person's computer that was ended before it was done, and nothing is broken.
        status: v.union(v.literal("running"), v.literal("completed"), v.literal("failed"), v.literal("filtered"), v.literal("stopped")),
        threadId: v.optional(v.string()),
        triggerId: v.id("triggers"),
        // The workflow run this one started, whose own end is told by `workflow/engine.ts`.
        workflowExecutionId: v.optional(v.id("workflowExecutions")),
    })
        .index("by_triggerId_startedAt", ["triggerId", "startedAt"])
        // Finds the executions of one firing of an event trigger, however many runs came after it (`isEventRunOutstanding`).
        .index("by_triggerId_firing", ["triggerId", "firing"])
        // Finds a trigger's one "filtered" row however many runs followed it (`recordFilteredExecution`).
        .index("by_triggerId_status", ["triggerId", "status"])
        // Finds the prompts past their expiry, so the sweep never rescans rows it already cleared.
        .index("by_promptExpiresAt", ["promptExpiresAt"]),

    triggers: defineTable({
        // Set when the routine belongs to a bot: the run uses the bot's model and instructions.
        // With `botComputer` too, the run may use the bot's shell and file tools (scheduled routines only).
        botComputer: v.optional(v.boolean()),
        botId: v.optional(v.id("bots")),
        // An API key made or edited it: its runs' prompts count as a key's words (`chat/lib/attached-text.ts#TaskAuthor`). Never unset.
        byKey: v.optional(v.literal(true)),
        // Set exactly while `precheck` is, so the cap on switched-on watchers counts the routines that check first by index (`triggers/precheck.ts`).
        checksFirst: v.optional(v.boolean()),
        // Webhook triggers: the agent on the person's own computer that works on each delivery, by the names of when it was chosen (`triggers/computer-target.ts`). Only
        // the person's own sign-in sets or changes it, and switches such a trigger on.
        computerAgent: v.optional(vTaskComputerAgent),
        // Another with each change that takes the trust from what came before (`triggers/computer.ts#endUnsent`): what was accepted under an earlier one starts nothing there any more.
        computerFrom: v.optional(v.number()),
        // Why the computer was last said to take no delivery, until one starts there: all in a row for one reason are told once.
        computerSkipTold: v.optional(v.string()),
        createdAt: v.number(),
        // "agent" when the chat agent proposed this trigger and the person approved it (`chat/follow-ups.ts`); unset for one the person made.
        createdBy: v.optional(v.literal("agent")),
        cronExpression: v.optional(v.string()),
        // One of the owner's own paired messenger connections that is told, in generic text and a link, when a run
        // finishes with a result (`notifications/messenger-delivery.ts`). Unset = off.
        deliverTo: v.optional(v.id("messengerConnections")),
        description: v.optional(v.string()),
        enabled: v.boolean(),
        // When the owner last turned the trigger on from off; a run that started earlier is not counted toward the failure streak.
        enabledAt: v.optional(v.number()),
        eventConnectionId: v.optional(v.string()),
        eventFilter: v.optional(v.string()),
        eventProvider: v.optional(v.string()),
        // Event triggers: the condition that is watched, and what the last check left behind (`triggers/events.ts`).
        eventSource: v.optional(vEventSource),
        eventState: v.optional(vEventState),
        eventType: v.optional(v.string()),
        // Consecutive runs that failed for a reason the owner can fix; absent = 0. Enough of them pause the trigger (`triggers/failure-streak.ts`).
        failureStreak: v.optional(v.number()),
        // Webhook triggers: every filter must match the JSON body for a delivery to run (`triggers/filters.ts`).
        filters: v.optional(
            v.array(
                v.object({
                    op: v.union(
                        v.literal("equals"),
                        v.literal("not_equals"),
                        v.literal("contains"),
                        v.literal("starts_with"),
                        v.literal("exists"),
                        v.literal("not_exists"),
                    ),
                    path: v.string(),
                    value: v.optional(v.string()),
                }),
            ),
        ),
        // A coding agent on the person's computer proposed it; see `tasks.fromComputer`.
        fromComputer: v.optional(v.literal(true)),
        inputTemplate: v.optional(v.string()),
        lastError: v.optional(v.string()),
        // Start time of the latest run that succeeded; a run that began earlier no longer counts toward the failure streak.
        lastSuccessStartedAt: v.optional(v.number()),
        lastTriggeredAt: v.optional(v.number()),
        model: v.string(),
        name: v.string(),
        nextTriggerAt: v.optional(v.number()),
        organizationId: v.optional(v.string()),
        payloadTemplate: v.optional(v.string()),
        pluginInstallId: v.optional(v.string()),
        pluginMarker: v.optional(v.string()),
        // Scheduled routines: look at these sources first and run the agent only when something changed (`triggers/precheck.ts`). Absent = off.
        precheck: v.optional(vPrecheck),
        // Where the check last looked, per source, and the run that holds the cursors. Never sent to a client.
        // When each source of that check was last observed, so a report that arrives late is told from a current one (`triggers/precheck.ts`).
        // The token of the run that holds those cursors (`precheckState.inFlight`): two runs can start in the same millisecond, so the start time alone
        // cannot tell whose hold it is. A column of its own, because a field added inside `precheckState` is a changed shape (`triggers/precheck.ts`).
        precheckHolder: v.optional(v.string()),
        precheckSeen: v.optional(v.array(vPrecheckSeen)),
        precheckState: v.optional(vPrecheckState),
        // The sources of that check which could not be read, in a row (`triggers/precheck.ts`). Never sent to a client.
        precheckUnreadable: v.optional(v.array(vPrecheckUnreadable)),
        // A bot routine that only posts when there is something to report (`triggers/quiet.ts`). Absent = off. Only with a botId.
        quietWhenEmpty: v.optional(v.boolean()),
        searchMode: v.optional(v.string()),
        // The chat an agent-created trigger was proposed in (`createdBy: "agent"`).
        sourceThreadId: v.optional(v.string()),
        // The tool call that created an agent-created trigger (`createdBy: "agent"`); see `tasks.sourceToolCallId`.
        sourceToolCallId: v.optional(v.string()),
        systemPrompt: v.optional(v.string()),
        timezone: v.optional(v.string()),
        // `follow`: `timezone` is the person's own, kept in step (`triggers/follow-zone.ts`). Unset = fixed.
        timezoneMode: v.optional(vTimeZoneMode),
        triggerCount: v.number(),
        type: v.union(v.literal("schedule"), v.literal("webhook"), v.literal("event")),
        updatedAt: v.number(),
        userId: v.string(),
        // The secret a rotation replaced, still accepted until `webhookPreviousSecretExpiresAt` (an opt-in overlap; `triggers/http.ts`).
        webhookPreviousSecret: v.optional(v.string()),
        webhookPreviousSecretExpiresAt: v.optional(v.number()),
        webhookSecret: v.optional(v.string()),
        // How a webhook delivery is signed; unset = "timestamped" (`triggers/http.ts`).
        // A trigger accepts only its own scheme's headers. Widening this union is additive.
        webhookSignatureScheme: v.optional(vWebhookSignatureScheme),
        // The workflow the trigger starts instead of an agent (`triggers/workflow-target.ts`).
        workflow: v.optional(vTriggerWorkflow),
    })
        .shardBy("userId")
        .index("by_userId_organizationId", ["userId", "organizationId"])
        .index("by_userId_sourceThreadId_sourceToolCallId", ["userId", "sourceThreadId", "sourceToolCallId"])
        .index("by_type_enabled", ["type", "enabled"])
        .index("by_enabled_nextTriggerAt", ["enabled", "nextTriggerAt"])
        // The active-watcher cap counts one user's switched-on event triggers; the dispatcher reads the due ones in order. Both stop at a bound.
        .index("by_userId_type_enabled", ["userId", "type", "enabled"])
        // The triggers a change of the person's time zone moves (`triggers/follow-zone.ts`).
        .index("by_userId_timezoneMode_timezone", ["userId", "timezoneMode", "timezone"])
        .index("by_userId_checksFirst_enabled", ["userId", "checksFirst", "enabled"])
        .index("by_type_enabled_nextTriggerAt", ["type", "enabled", "nextTriggerAt"])
        // Finds every routine announcing to one connection when it is unpaired or deleted (`triggers/delivery.ts`).
        .index("by_deliverTo", ["deliverTo"])
        .index("by_plugin_install", ["pluginInstallId"])
        .index("by_plugin_marker", ["pluginMarker"]),

    twoFactor: defineTable({
        backupCodes: v.string(),
        // better-auth 1.7.3 brute-force lockout: failed code attempts and the
        // time the lock lifts. Both optional; better-auth defaults the count to 0.
        failedVerificationCount: v.optional(v.number()),
        lockedUntil: v.optional(v.number()),
        secret: v.string(),
        userId: v.string(),
        // Unset on rows from before 1.7.3, which better-auth reads as verified.
        verified: v.optional(v.boolean()),
    })
        .externallyManaged()
        .global()
        .index("userId", ["userId"])
        .triggers((t) => auditTriggersFor(t, "twoFactor", AUDIT_TABLES["twoFactor"]!)),

    // Per-day usage rollup behind the usage page's activity heatmap and skill
    // breakdown (`usage/activity.ts`). Written once per reply — one `__total__`
    // row per day, one row per (day, skill), and one `__project__` row per
    // (day, project) when the reply's thread is in a project.
    // One per user: the resumable walk that fills `usageDaily` from the replies
    // written before the rollup existed (`usage/backfill.ts`).
    usageBackfill: defineTable({
        finishedAt: v.optional(v.number()),
        // The last `order` fully walked in `threadId`; unset = from its start.
        lastOrder: v.optional(v.number()),
        // Past it the next step picks the job up again (a chain that died).
        leaseUntil: v.number(),
        // Replies the walk added to the rollup.
        replies: v.number(),
        // Steps check it, so a restarted walk ends the chain it replaced.
        runId: v.string(),
        // Replies created from here on are the live path's (`recordReplyUsage`).
        startedAt: v.number(),
        status: v.union(v.literal("running"), v.literal("done")),
        // Pagination cursor for the thread AFTER `threadId`.
        threadCursor: v.optional(v.string()),
        threadId: v.optional(v.string()),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId", ["userId"]),

    usageDaily: defineTable({
        costMicrodollars: v.number(),
        // The user's calendar day (their time zone when the reply landed), YYYY-MM-DD.
        date: v.string(),
        // The project the reply's thread was in when it was recorded; set only on `__project__` rows.
        projectKey: v.optional(v.string()),
        // The thinking part of `tokens`, summed over the replies of the day that reported it; unset when none did (unknown, not zero).
        reasoningTokens: v.optional(v.number()),
        replies: v.number(),
        // `__total__`, `__project__`, `__assistant__`, a skill id, or `draft:<slug>`. See `usage/activity-logic.ts`.
        skillKey: v.string(),
        skillName: v.optional(v.string()),
        tokens: v.number(),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user_skill_date", ["userId", "skillKey", "date"])
        .index("by_user_date", ["userId", "date"])
        // One project's rows (the project settings' totals, and the project rows' upsert).
        .index("by_user_project_date", ["userId", "projectKey", "date"])
        // The retention sweep (`gdpr/retention.ts`), which serves a whole shard.
        .index("by_date", ["date"]),
    // The export's pieces: one per rows page, projects page and title or verification step of a run. The export's clear step
    // removes them after the usage object, and the sweep and erasure remove the rest.
    usageExportPieces: defineTable({
        // The user's backfill row when the rows were read: a change to it during the export means history was written meanwhile.
        backfill: v.optional(v.string()),
        bytes: v.number(),
        // The same rows' totals: a backfill can patch a closed day's row without adding one, and the totals catch that.
        closed: v.optional(v.object({ cost: v.number(), replies: v.number(), rows: v.number(), tokens: v.number() })),
        // Rows of the page dated before the cutoff, which the recount of the pass must match.
        closedRows: v.optional(v.number()),
        // When the piece was written. The sweep does not read it: a run's pieces go at the run's `deleteAt`.
        createdAt: v.optional(v.number()),
        // The day the export's recount is taken before (YYYY-MM-DD): rows dated before it are counted, later ones are not.
        cutoff: v.optional(v.string()),
        // `titles` is no longer written; it stays in the union so stored rows still fit the blessed schema baseline.
        kind: v.union(v.literal("projects"), v.literal("rows"), v.literal("titles"), v.literal("verified")),
        // The rows page's cursor for the next page (unset on the last page).
        nextCursor: v.optional(v.string()),
        pass: v.number(),
        // The exported JSON of the piece: rows, or a map of project id to a title and its grant.
        payload: v.string(),
        // The rows page's distinct project ids, which the title steps read.
        projectIds: v.array(v.string()),
        // The export run that wrote the piece, `<request id>:<workflow instance id>`: a run reads and clears only its own.
        requestId: v.string(),
        // Rows the piece holds, or titles it names.
        rowCount: v.number(),
        // The page's (or the group's) order within its pass and kind.
        seq: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId", ["userId"])
        .index("by_createdAt", ["createdAt"])
        // A run's pieces of one pass and kind, in their order: what the usage action reads them by.
        .index("by_request", ["requestId", "pass", "kind", "seq"]),

    // One row per project a pass names, written once per pass: a project on several rows pages is read once. Cleared with the pass.
    usageExportProjects: defineTable({
        pass: v.number(),
        projectId: v.string(),
        requestId: v.string(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_userId", ["userId"])
        .index("by_request_project", ["requestId", "pass", "projectId"]),

    // One small row per export run: its key, its owner, when it began, and the key of the usage JSON object it stored, if any. The
    // row is that object's record: kept until the object is confirmed deleted, so the sweep can retry the purge from it. `deleteAt` is
    // the time the sweep next acts on the run: each sweep that finds the run live sets it one time to live ahead, so a dead run's pieces
    // go at that time. A run the account erasure re-armed (`erasingSince`) is checked a minute ahead instead, so its object goes soon after its
    // export ends. A run is stored with its `deleteAt`, so the sweep finds every run. The sweep reads these rows, which hold no payloads.
    usageExportRuns: defineTable({
        createdAt: v.number(),
        deleteAt: v.number(),
        // When the erasure re-armed a live run it could not finish. Such a run is checked a minute ahead while live, for an hour from then.
        erasingSince: v.optional(v.number()),
        requestId: v.string(),
        usageKey: v.optional(v.string()),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_createdAt", ["createdAt"])
        .index("by_deleteAt", ["deleteAt"])
        .index("by_userId", ["userId"])
        .index("by_requestId", ["requestId"]),

    // One claimed booking slot per contributor booked under an organization (`usage/cohorts.ts`). The unique slot is the claim: two bookings
    // cannot take the same one. Holds no user, so it carries no one's usage.
    usageOrganizationCohortSlots: defineTable({
        // When the slot was claimed: the organization view counts a cohort sealed only once its last slot has settled (`SLOT_SETTLE_MS`).
        claimedAt: v.number(),
        // Set once the slot's contributor row has landed: a cohort is sealed only when each of its slots is (`sealedCohortsOf`).
        filled: v.optional(v.literal(true)),
        organizationId: v.string(),
        slot: v.number(),
    })
        .global()
        .index("by_organization_and_slot", ["organizationId", "slot"], { unique: true }),
    // Everyone with ledger rows under an organization, whether or not they are still a member: the organization view lists these, so a
    // member who leaves keeps counting. Global, so the live path, the view and erasure reach it from any shard.
    usageOrganizationContributors: defineTable({
        // The stable cohort the contributor was booked into (`usage/cohorts.ts`); it never changes once set.
        cohort: v.number(),
        createdAt: v.number(),
        // Set while a guest's merge into this account runs (`lib/account-merge.ts#handOverOrganizationContributors`): the guest whose entry,
        // and cohort, this became, so the merge moves that guest's closed-week ledger rows with it. Cleared once the merge has moved them.
        mergedFrom: v.optional(v.string()),
        organizationId: v.string(),
        userId: v.string(),
    })
        .global()
        // Unique: a member has one entry under an organization, so two first replies booked at once cannot place them in two cohorts.
        .index("by_organization_and_user", ["organizationId", "userId"], { unique: true })
        .index("by_organization_and_cohort", ["organizationId", "cohort", "userId"])
        // The entry a merging guest was handed over to: the guest is not booked again while the merge runs (`insertContributor`).
        .index("by_organization_and_merged_from", ["organizationId", "mergedFrom"])
        .index("by_user", ["userId"]),

    // One row per reply filed under a project the user's organization owns, when the reply is recorded. The organization view sums
    // these by instant, so a project moved into an organization later does not expose its earlier usage, and a reply stays with the
    // organization it was recorded under. Sharded with the member, so erasure and the member's view read the member's shard.
    usageOrganizationReplies: defineTable({
        // The reply's instant (epoch ms), as recorded.
        at: v.number(),
        costMicrodollars: v.number(),
        // Set by a guest merge (`lib/account-merge.ts#importShardRows`) on a guest's row of a week the view may already show that could not
        // move into the cohort that counted it: the guest whose row it was. The row stays the account's record (export, erasure, retention
        // prune by `at`), and the organization view and the contributor reconcile never read it, so no released week changes by it.
        heldFrom: v.optional(v.string()),
        organizationId: v.string(),
        projectKey: v.string(),
        replyKey: v.string(),
        tokens: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_organization_and_at", ["organizationId", "at"])
        // The retention sweep (`gdpr/retention.ts`), which reads a shard's rows by age.
        .index("by_at", ["at"])
        .index("by_user_and_reply", ["userId", "replyKey"]),

    // The replies already in `usageDaily`, keyed by the reply's first row id:
    // what makes `recordReplyUsage` and the backfill count a reply once.
    // Pruned by `usage/backfill.ts#sweepUsageRollup` once the backfill is done.
    usageReplies: defineTable({
        // Set by a retry's record that arrived more than a day after the reply with no key to find: the reply's total is
        // still to come, from its first record, which counts it with `deferredProjectKey` (`usage/activity.ts`).
        awaitingTotal: v.optional(v.boolean()),
        deferredProjectKey: v.optional(v.string()),
        recordedAt: v.number(),
        replyKey: v.string(),
        userId: v.string(),
        // Set when the reply was counted while its project could not be read (`usage/activity.ts`): a retry of its
        // record still files the project, once, and clears it.
        withoutProject: v.optional(v.boolean()),
    })
        .shardBy("userId")
        .index("by_user_reply", ["userId", "replyKey"])
        // The prune, which serves a whole shard.
        .index("by_recordedAt", ["recordedAt"]),

    user: defineTable({
        banExpires: v.optional(v.number()),
        banned: v.optional(v.boolean()),
        banReason: v.optional(v.string()),
        /** The user's OWN plan — Pro is bought per user (`billing/`); an organization's Team plan is `organization.baseTier`. */
        baseTier: v.optional(v.union(v.literal("free"), v.literal("pro"))),
        createdAt: v.number(),
        /** Set by the Creem webhook for the user's Pro subscription; the portal opens on it. */
        creemCustomerId: v.optional(v.string()),
        /** The Creem subscription that set `baseTier`; a cancel of any other one leaves it alone. */
        creemSubscriptionId: v.optional(v.string()),
        email: v.string(),
        /** `@lunora/auth`'s case- and Unicode-folded copy of `email`, added to the user table by its plugin. */
        emailCanonical: v.optional(v.string()),
        emailVerified: v.boolean(),
        image: v.optional(v.string()),
        isAnonymous: v.optional(v.boolean()),
        name: v.string(),
        role: v.optional(v.string()),
        twoFactorEnabled: v.optional(v.boolean()),
        updatedAt: v.number(),
        userId: v.optional(v.string()),
    })
        .global()
        // Unique: `@lunora/auth` relies on it to reject a concurrent sign-up that repeats a folded address.
        .index("emailCanonical", ["emailCanonical"], { unique: true })
        .index("email_name", ["email", "name"])
        .index("name", ["name"])
        .index("role", ["role"])
        .index("userId", ["userId"])
        .index("by_isAnonymous", ["isAnonymous"])
        .triggers((t) => auditTriggersFor(t, "user", AUDIT_TABLES["user"]!)),

    // A user's grant for one connector. `encryptedTokens` is the access/refresh
    // pair as ONE ciphertext (`connectors/lib/token-crypto.ts`); `oauthClient`
    // is how to refresh and revoke it. `kvTokenKey` is the retired proxy-Worker
    // design and is no longer written.
    userConnectors: defineTable({
        accountLabel: v.optional(v.string()),
        connectedAt: v.number(),
        connectorDefinitionId: v.id("connectorDefinitions"),
        encryptedTokens: v.optional(v.string()),
        /** Whether `encryptedTokens` holds a refresh token — lets reads tell "expired" from "refreshable" without decrypting. */
        hasRefreshToken: v.optional(v.boolean()),
        kvTokenKey: v.optional(v.string()),
        lastError: v.optional(v.string()),
        lastUsedAt: v.optional(v.number()),
        metadata: v.optional(v.any()),
        oauthClient: v.optional(vOAuthClientRecord),
        organizationId: v.optional(v.string()),
        // When the background refresh last picked this grant up, so a failed attempt waits (`connectors/refresh-sweep.ts`).
        refreshAttemptedAt: v.optional(v.number()),
        // Until when one caller holds the right to exchange this grant's refresh token, so a run and the background refresh never both spend it (`connectors/store.ts#claimRefreshLease`).
        refreshLeaseUntil: v.optional(v.number()),
        // The refreshes in a row the provider refused, and when the first was: after a day of them the grant is over (`connectors/lib/refresh-timing.ts#isRefusedForGood`).
        refreshRefusals: v.optional(v.object({ count: v.number(), since: v.number() })),
        scopes: v.array(v.string()),
        status: v.union(v.literal("connected"), v.literal("disconnected"), v.literal("expired"), v.literal("error")),
        tokenExpiresAt: v.optional(v.number()),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user_and_definition", ["userId", "connectorDefinitionId"])
        .index("by_organization", ["organizationId"])
        .index("by_status", ["status"])
        .index("by_connectorDefinitionId", ["connectorDefinitionId"])
        .relations((r) => {
            return {
                definition: r.one("connectorDefinitions", { field: "connectorDefinitionId" }),
            };
        }),

    userSettings: defineTable({
        aboutMe: v.optional(v.string()),
        // Appearance presets (accepted values: `auth/fields.ts`).
        accentColor: v.optional(v.string()),
        // The language the person uses the app in, and the one mails they did not ask for are written in (`email/language.ts`). One of the nine web
        // locales. NOT `language` below, which is the language of the AI's replies. Absent = English.
        appLanguage: v.optional(v.string()),
        // Ask before a sub-agent runs on another model than the reply that delegates (`sub-agents/delegation-model.ts`). Absent = on.
        askBeforeOtherModel: v.optional(v.boolean()),
        // Auto-archive threads idle this many days (`agent/auto-archive.ts`). Absent or 0 = off; 7-365 otherwise.
        autoArchiveAfterDays: v.optional(v.number()),
        // Archive a chat when a pull request it is linked to merges (`agent/auto-archive.ts#archiveMergedThread`). Absent = off.
        autoArchiveMergedChats: v.optional(v.boolean()),
        // When the owner last turned `autoArchiveMergedChats` on (set by the settings write, never by the client). Only a merge at or
        // after it archives a chat: a merge from before the opt-in, first seen after it, does not.
        autoArchiveMergedChatsSince: v.optional(v.number()),
        // Compact a thread's model context before a reply once it fills this percentage of the model's window (`agent/thread-compaction.ts`). Absent or 0 = off; 50-95 otherwise.
        autoCompactThreshold: v.optional(v.number()),
        // Opt-in: speak every finished reply aloud (`features/chat/voice-mode`). Absent = off.
        autoReadReplies: v.optional(v.boolean()),
        // Opt-in: a device that moves to another time zone changes `timezone` and says so; absent, the person is asked (`time-zone/` in the web app).
        autoUpdateTimezone: v.optional(v.boolean()),
        // `custom:<endpoint>/<model>`: the person's own local model writes titles, commit and pull request text, on their computer, and no cloud model does. Absent or "" = Neore's.
        backgroundModel: v.optional(v.string()),
        // The single backup model saved before `backupModels`, read only while that list is absent (`chat/lib/backup-model.ts#storedBackupModels`).
        backupModel: v.optional(v.string()),
        // Models a reply is retried on, in order, when the chosen model fails with an infrastructure error (`chat/lib/backup-model.ts`). Empty = none; absent = `backupModel`.
        backupModels: v.optional(v.array(v.string())),
        // Appearance: cap long chat code blocks (absent = on). Accepted values: `auth/fields.ts`.
        capLongCodeBlocks: v.optional(v.boolean()),
        // In-app toasts for chat events (`features/notifications/lib/chat-toasts.ts`). Absent = on.
        chatFailedToastEnabled: v.optional(v.boolean()),
        chatFinishedToastEnabled: v.optional(v.boolean()),
        chatInputToastEnabled: v.optional(v.boolean()),
        // Appearance: chat column width (accepted values: `auth/fields.ts`).
        chatWidth: v.optional(v.string()),
        codeFont: v.optional(v.string()),
        codeHighlightTheme: v.optional(v.string()),
        codeLineNumbers: v.optional(v.boolean()),
        // The MCP servers and connected apps this person lets coding agents on their own computers use, as server keys (see `projectToolChoices`), so they can carry
        // an address. Absent = none. Written only by `setCodingAgentServer` (`acp/connected-servers.ts`), read by the proxy (`acp/mcp-proxy.ts`).
        codingAgentServers: v.optional(v.array(v.string())),
        // Opt-in composer ghost-text completions (`chat/autocomplete.ts`). Absent = off.
        composerAutocompleteEnabled: v.optional(v.boolean()),
        // Opt-in Vim keys in the chat composer. Absent = off.
        composerVimMode: v.optional(v.boolean()),
        // Ask before a chat is archived, deleted or unpinned in the web app. Archive and unpin: absent = off; delete: absent = on.
        confirmBeforeArchiveChat: v.optional(v.boolean()),
        confirmBeforeDeleteChat: v.optional(v.boolean()),
        confirmBeforeUnpinChat: v.optional(v.boolean()),
        // Appearance: contrast mode (accepted values: `auth/fields.ts`). Absent = follow the system.
        contrast: v.optional(v.string()),
        customInstructions: v.optional(v.string()),
        // Opt-in morning summary (`notifications/daily-brief.ts`). Absent = off.
        dailyBriefEnabled: v.optional(v.boolean()),
        // When the user answered "Not now" to the home page's one-time Daily Brief offer (`home/overview.ts`). Server-written only. Absent = not answered.
        dailyBriefOfferDismissedAt: v.optional(v.number()),
        // The permission mode a new chat starts with (`chat/lib/thread-permission-mode.ts`). Absent = auto.
        defaultPermissionMode: v.optional(v.union(v.literal("supervised"), v.literal("auto"), v.literal("full"))),
        // Delete archived chats for good after this many days (`chat/archive-retention.ts`): 30, 90 or 365. Absent, 0 or any other value
        // deletes nothing. Written only by `setArchivedRetention`, never by `updateUserSettings`.
        deleteArchivedAfterDays: v.optional(v.number()),
        // When the person last changed it (server time). A notice from before it announced another window and no longer counts.
        deleteArchivedChangedAt: v.optional(v.number()),
        // Appearance: UI spacing preset (accepted values: `auth/fields.ts`).
        density: v.optional(v.string()),
        dictationLanguage: v.optional(v.string()),
        disableExternalLinkWarning: v.optional(v.boolean()),
        // The person's organization turned unsent text off and drafts of theirs were deleted: told once, then cleared
        // (`auth/lib/draft-notice.ts`). Server-written only; `auth/fields.ts` deliberately omits it.
        draftsRemovedByOrganizationAt: v.optional(v.number()),
        // Text typed and not sent is kept on the server for the person's other devices (`drafts/`). Absent = `DRAFT_SYNC_DEFAULT`.
        draftSyncEnabled: v.optional(v.boolean()),
        enableFollowupSuggestions: v.optional(v.boolean()),
        favoriteModels: v.optional(v.array(v.string())),
        // Opt-in: the agent may propose a reminder or a recurring task from a chat, created only after the person approves it
        // (`chat/follow-ups.ts`, `chat/tools/schedule-follow-up.ts`). Absent = off.
        followUpsEnabled: v.optional(v.boolean()),
        // A message sent while a reply streams joins that reply at its next step, instead of queueing behind it. Absent = queue.
        followUpSteer: v.optional(v.boolean()),
        hidePersonalInfo: v.optional(v.boolean()),
        // A message sent during a coding agent's turn interrupts that turn and goes next, instead of queueing behind it. Absent = queue.
        hostFollowUpSteer: v.optional(v.boolean()),
        isAdvancedUser: v.optional(v.boolean()),
        // Keep an idle chat out of auto-archive while it has a linked pull request that is open (`agent/auto-archive.ts`). Absent = on.
        keepOpenPullRequestChats: v.optional(v.boolean()),
        keyboardShortcuts: v.optional(v.any()),
        language: v.optional(v.string()),
        lastChatId: v.optional(v.string()),
        // The assistant saves procedures it worked out (`skills/learned.ts`). OPT-IN: absent means off, and memory must be on too.
        learnedSkillsEnabled: v.optional(v.boolean()),
        location: v.optional(v.string()),
        mainFont: v.optional(v.string()),
        memoryEnabled: v.optional(v.boolean()),
        mermaidTheme: v.optional(v.string()),
        // The user's own names for models, model id → nickname (`auth/lib/model-nicknames.ts`). Absent = none.
        modelNicknames: v.optional(v.record(v.string(), v.string())),
        // New composer chats are temporary by default. Absent = off.
        newChatsTemporary: v.optional(v.boolean()),
        nickname: v.optional(v.string()),
        onboardingCompleted: v.optional(v.boolean()),
        // Set when a sign-in not the user's own (an admin acting as them, an extension's grant) wrote a personalization field that reaches the system prompt
        // (`auth/lib/personalization.ts`), and kept: a run with it gets no saved login. Server-written only.
        personalizationByImpersonator: v.optional(v.literal(true)),
        profession: v.optional(v.string()),
        // The runner a new thread in each organization project starts on for this person, keyed by project id (`acp/lib/project-runner.ts`). Written server-side only, at most 200 projects.
        projectRunnerDefaults: v.optional(
            v.record(
                v.string(),
                v.object({
                    agentKey: v.string(),
                    deviceId: v.string(),
                    folderId: v.string(),
                    threadAt: v.optional(v.number()),
                    threadId: v.optional(v.string()),
                }),
            ),
        ),
        // Which skills the chats of each project use for this person, keyed by project id. Absent = every skill they have switched on; a list = only
        // those (empty = none). Written by `setProjectSkillChoice` (`projects/skill-choice.ts`).
        projectSkillChoices: v.optional(v.record(v.string(), v.array(v.string()))),
        // Which MCP servers and connected apps the chats of each project use for this person, keyed by project id; the values are server keys
        // (`bots/tool-selectors.ts`: `mcp=<address>`, `connector=<slug>`), so they can carry an address and are read only by the person's own runs.
        // Absent = every server; a list = only those (empty = none). Written only by `setProjectToolChoice` (`projects/tool-choice.ts`).
        projectToolChoices: v.optional(v.record(v.string(), v.array(v.string()))),
        // The organization projects this person starts each new coding-agent thread in its own worktree for, keyed by project id; the value is the
        // organization the choice was made in, so it stops applying once the project is in another one (`acp/lib/worktree-option.ts`). At most 200, refused past that, never evicted.
        projectWorktrees: v.optional(v.record(v.string(), v.string())),
        // Which events push to the phone, the desktop shell and the browser (`notifications/push-events.ts`). Absent = on.
        pushFailedEnabled: v.optional(v.boolean()),
        pushFinishedEnabled: v.optional(v.boolean()),
        pushInputEnabled: v.optional(v.boolean()),
        // What the web app calls a change on a Git host (accepted values: `auth/fields.ts`). Absent or `host` = the host's own word.
        requestNoun: v.optional(v.string()),
        // A reply paused by a provider's usage limit resumes by itself when the limit resets. Absent = on (`chat/lib/usage-limit-settings.ts`).
        resumeAfterUsageLimit: v.optional(v.boolean()),
        // A run whose worker died resumes from its last saved row, up to 3 times per reply (`chat/streaming/persistent/interrupted.ts`). Absent = on.
        resumeInterruptedRuns: v.optional(v.boolean()),
        // Opt-in: opening /chat lands on the most recent thread. Absent = off.
        resumeLastChat: v.optional(v.boolean()),
        // Opt-in: suggest scheduled tasks drawn from the user's own messages (`tasks/suggestions.ts`). Absent = off.
        scheduleIdeasEnabled: v.optional(v.boolean()),
        // Hostnames the web search tool never returns (`chat/tools/search-domains.ts`). Absent = none.
        searchDomainBlocklist: v.optional(v.array(v.string())),
        sendBehavior: v.optional(v.string()),
        // Idle chats move to the Settled group of the chat list after this many days (`@neore/client-runtime`, `thread-settle.ts`). Absent or 0 = off;
        // 3, 7, 14 or 30 otherwise. Read by the clients only: settling is derived from the row, nothing is written.
        settleIdleChatsAfterDays: v.optional(v.number()),
        // First-run setup steps the user skipped (`auth/setup-steps.ts`): "pair" | "ssh" | "agent". At most 8, capped by `auth/lib/setup-step-limits.ts`. Absent = none.
        setupStepsSkipped: v.optional(v.array(v.string())),
        // A chat whose reply is paused by a usage limit is snoozed until the reset time. Absent = off.
        snoozeUntilUsageLimitReset: v.optional(v.boolean()),
        // A model and instructions per kind of delegated work (`sub-agents/roles.ts`).
        subAgentRoles: v.optional(vUserSubAgentRoles),
        // Opt-in email when a task or trigger run finishes with a result (`notifications/task-email.ts`). Absent = off.
        taskEmailEnabled: v.optional(v.boolean()),
        // Seconds a teammate's message into this person's running reply waits for their veto: 0 to 60, absent = 8, 0 = never
        // without their accept (`chat/lib/held-steer.ts`). No settings control writes it yet.
        teammateSteerWindowSeconds: v.optional(v.number()),
        temporaryChatRetentionHours: v.optional(v.number()),
        // Summaries of a long thread's older turns, made while it sits idle (`agent/thread-summaries.ts`). OPT-IN: absent means off.
        threadSummariesEnabled: v.optional(v.boolean()),
        // How the user wants thread titles worded; appended to the title prompt (`chat/functions.ts#createTitleChat`). Blank or absent = none.
        threadTitleInstructions: v.optional(v.string().max(MAX_THREAD_TITLE_INSTRUCTIONS_LENGTH)),
        timezone: v.optional(v.string()),
        // Set when a sign-in not the user's own (an admin acting as them, a browser extension's grant) changed `threadTitleInstructions`,
        // and kept: a title written with them marks its chat (`agent/others-words.ts`). Server-written only.
        titleInstructionsByOthersAt: v.optional(v.number()),
        userId: v.string(),
        // Default voice for spoken replies (`voice/speech.ts`); a skill's own voice wins. Absent = the model's default.
        voiceModeVoice: v.optional(v.string()),
    })
        .shardBy("userId")
        .index("by_userId", ["userId"])
        .triggers((t) => auditTriggersFor(t, "userSettings", AUDIT_TABLES["userSettings"]!)),

    userSkills: defineTable({
        addedAt: v.number(),
        autoRun: v.optional(v.boolean()),
        // Where on one of the person's computers this skill's text came from (`skills/computer-copies.ts`), with the fingerprint of that text and the
        // skill's revision it became: what tells "changed there" from "changed here". On this row, which only its owner reads, and gone with it.
        computerCopy: v.optional(
            v.object({
                deviceId: v.string(),
                folder: v.string(),
                name: v.string(),
                sha256: v.string(),
                syncedAt: v.number(),
                version: v.number(),
            }),
        ),
        enabled: v.boolean(),
        skillId: v.id("skills"),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_user_and_skill", ["userId", "skillId"])
        .index("by_user_and_enabled", ["userId", "enabled"])
        .index("by_skillId", ["skillId"])
        .relations((r) => {
            return {
                skill: r.one("skills", { field: "skillId" }),
            };
        }),

    userVariableDefaults: defineTable({
        organizationId: v.optional(v.string()),
        updatedAt: v.number(),
        userId: v.string(),
        variables: v.array(v.object({ name: v.string(), value: v.string() })),
        // The names of the values an admin acting as the user changed or added, and kept (`prompts/functions.ts#markedNames`):
        // filled into a prompt, such a value marks the draft (`impersonated`).
        variablesByImpersonator: v.optional(v.array(v.string())),
        // A fresh id from every write of the values or marks (`updatedAt` can repeat within a millisecond): a "Keep as mine"
        // clears a mark only while it is still the one read (`clearDefaultsMark`). Absent on a row no such write has had yet.
        writeId: v.optional(v.string()),
    })
        // `.global()`, not `.shardBy("userId")`: read across users.
        .global()
        .index("by_organization", ["organizationId"])
        .index("by_user_and_organization", ["userId", "organizationId"]),

    verification: defineTable({
        createdAt: v.number(),
        expiresAt: v.number(),
        identifier: v.string(),
        updatedAt: v.number(),
        value: v.string(),
    })
        .externallyManaged()
        .global()
        .index("expiresAt", ["expiresAt"])
        .index("identifier", ["identifier"])
        .triggers((t) => auditTriggersFor(t, "verification", AUDIT_TABLES["verification"]!)),

    // Develop mode: the files a person marked viewed on a pull request whose host keeps no such marks (`source-control/viewed-marks.ts`).
    // One row per user and pull request. `expiresAt` moves out with every mark and in once the pull request is seen merged or closed.
    viewedFileMarks: defineTable({
        expiresAt: v.number(),
        files: v.array(vViewedMark),
        hostOrigin: v.string(),
        number: v.number(),
        repository: v.string(),
        updatedAt: v.number(),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_expiresAt", ["expiresAt"])
        .index("by_user_and_pull", ["userId", "hostOrigin", "repository", "number"]),

    // Develop mode: a repository the user chose to keep fresh (`source-control/freshness.ts`). One row per
    // user and repository holds the list cache (the open, non-draft pull requests that ask the user for a review),
    // its ETag, and the poll schedule. `nextPollAt` > 0 is the lease or the next poll the shard tick reads (0 never
    // armed); `leasedAt` stamps the poll in flight, and a result is applied only while it still matches. `dirtyAt`
    // is all a webhook ever writes. The webhook secret is encrypted and is never returned.
    watchedRepositories: defineTable({
        checkedAt: v.number(),
        createdAt: v.number(),
        dirtyAt: v.number(),
        etag: v.union(v.string(), v.null()),
        hostOrigin: v.string(),
        lastStatus: vPollStatus,
        leasedAt: v.number(),
        login: v.union(v.string(), v.null()),
        nextPollAt: v.number(),
        repository: v.string(),
        requested: v.array(vCachedRequest),
        // False until the first successful poll: that one is the baseline and notifies nothing.
        seeded: v.boolean(),
        userId: v.string(),
        webhookSecret: v.optional(v.string()),
        webhookSeenAt: v.number(),
    })
        .shardBy("userId")
        .index("by_nextPollAt", ["nextPollAt"])
        .index("by_user_and_repository", ["userId", "hostOrigin", "repository"]),

    // One run of a workflow (`workflow/engine.ts`), over the graph as it was when it started.
    workflowExecutions: defineTable({
        completedAt: v.optional(v.number()),
        // The run is failed when it is still open at this time.
        deadlineAt: v.optional(v.number()),
        error: v.optional(v.string()),
        // Frames cut from this run's clips, by source step and kind: a frame two steps read is cut and billed once.
        frames: v.optional(v.record(v.string(), v.string())),
        // What the run was started with, as its input step types it.
        inputs: v.optional(v.record(v.string(), v.any())),
        // The organization whose credits and rules apply; its membership is checked again at every step.
        organizationId: v.optional(v.string()),
        origin: v.optional(vRunOrigin),
        projectId: v.id("projects"),
        // The run this one repeats, and the step it starts again from.
        repeatOf: v.optional(v.object({ executionId: v.id("workflowExecutions"), nodeId: v.string() })),
        // The output steps' results, by name.
        result: v.optional(v.any()),
        startedAt: v.optional(v.number()),
        status: vExecutionStatus,
        totalUsage: v.optional(v.object({ completionTokens: v.number(), promptTokens: v.number(), totalTokens: v.number() })),
        // The trigger that started it, whose failure streak its end counts toward.
        triggerId: v.optional(v.id("triggers")),
        // The inputs came with a webhook or an event, or this run repeats one whose did: an agent is given them as data.
        untrustedInputs: v.optional(v.boolean()),
        userId: v.string(),
        variables: v.optional(v.record(v.string(), v.string())),
        workflowSnapshot: v.optional(v.any()),
    })
        .shardBy("userId")
        .index("by_user", ["userId"])
        .index("by_status", ["status"])
        .index("by_user_and_status", ["userId", "status"])
        .index("by_status_and_deadlineAt", ["status", "deadlineAt"])
        .index("by_project", ["projectId"])
        .index("by_project_and_status", ["projectId", "status"]),

    // A limit steps share by naming it: at most `limit` of them run at once, over all of the person's runs.
    workflowPools: defineTable({ limit: v.number(), name: v.string(), userId: v.string() }).shardBy("userId").index("by_user_and_name", ["userId", "name"]),

    workflowPresence: defineTable({
        cursorPosition: v.optional(v.union(v.object({ x: v.number(), y: v.number() }), v.null())),
        editingNodeId: v.optional(v.string()),
        lastHeartbeat: v.number(),
        projectId: v.id("projects"),
        selectedNodeId: v.optional(v.string()),
        sessionId: v.string(),
        userColor: v.string(),
        userId: v.string(),
        userName: v.string(),
        viewportCenter: v.optional(v.union(v.object({ x: v.number(), y: v.number(), zoom: v.number() }), v.null())),
    })
        .shardBy("userId")
        .index("by_project_and_user", ["projectId", "userId"])
        .index("by_session", ["sessionId"])
        .index("by_heartbeat", ["lastHeartbeat"])
        .index("by_userId", ["userId"]),
    workflowVersions: defineTable({
        content: v.optional(
            v.object({
                edges: v.array(
                    v.object({
                        id: v.string(),
                        source: v.string(),
                        sourceHandle: v.optional(v.string()),
                        target: v.string(),
                        targetHandle: v.optional(v.string()),
                        type: v.optional(v.string()),
                    }),
                ),
                nodes: v.array(v.object({ data: v.any(), id: v.string(), position: v.object({ x: v.number(), y: v.number() }), type: v.string() })),
                viewport: v.optional(v.object({ x: v.number(), y: v.number(), zoom: v.number() })),
            }),
        ),
        label: v.optional(v.string()),
        projectId: v.id("projects"),
        userId: v.string(),
    })
        .shardBy("userId")
        .index("by_project", ["projectId"])
        .index("by_userId", ["userId"]),
})
    // The `@lunora/payment` store's tables (`payment_customers`, `payment_events`,
    // `payment_referenceRevisions`, `payment_sessions`, `payment_subscriptions`,
    // `payment_usageEvents`), owned by
    // the billing module. Merged, never copied: the store reads and writes them by
    // these names, which the package may change on any upgrade.
    .extend(paymentExtension)
    // Pins every Durable Object (shards, scheduler, shard registry) to the EU. Codegen reads
    // this argument as a string literal, so it cannot follow `DATA_JURISDICTION`
    // (`lib/data-jurisdiction.ts`); `data-jurisdiction.test.ts` pins that it stays "eu", the
    // setting's default. A DO's jurisdiction is fixed at creation.
    .jurisdiction("eu");

export default schema;
