/**
 * The agent module's write surface for OTHER modules.
 *
 * `agent/module.ts` owns `threads`, `messages` and the rows hanging off them,
 * so the `cross_module_table_write` advisor flags any other module writing them
 * directly. Feature modules still annotate those rows (a group chat's
 * participants, a reply's knowledge sources, a thread's tags) — they do it
 * through these functions, which is what lets this module see every column
 * written from outside it in one place. The patch types below ARE that list:
 * widening one is a decision about this module's tables, made here.
 *
 * Plain functions over `ctx.db`, not procedures, on purpose: a caller's write
 * stays inside ITS mutation's transaction (a `ctx.runMutation` would be a
 * separate one, and a mutation has no `runMutation` anyway), on the same
 * shard, through the same RLS-guarded `ctx.db` it was handed. Moving a write
 * here therefore changes nothing at runtime.
 *
 * Patches go through `withoutUndefined`: an `undefined` value means "leave the
 * column unchanged". To REMOVE a column, use `patchById` (`lib/patch.ts`) in
 * this module instead.
 */
import { wordsMarkStamp } from "./others-words";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { encodeVector } from "../embed";
import { patchRow, withoutUndefined } from "../lib/patch";
import type { SnoozeWakeReason } from "../chat/lib/snooze-wake";
import { wokenThreadFields } from "../chat/lib/snooze-wake";
import { agentSwitchRowContent } from "./agent-switch-logic";
import { contextResetRowContent } from "./context-reset-shape";
import type { AgentSwitchPart } from "./agent-switch-validators";
import { hasUnreadReply } from "./reply-read";
import { findVectorTable, type VectorTableName } from "./vector/tables";
import { typedTextColumn } from "./shared";
import type { Message, MessageStatus, WorkflowContent } from "./validators";

type Database = MutationCtx["db"];
type NewRow<T extends "messages" | "threadRelationships" | "threads"> = Omit<Doc<T>, "_creationTime" | "_id">;

/** The `threads` columns other modules set. */
export type ThreadPatch = Partial<
    Pick<
        Doc<"threads">,
        | "activeAgent"
        | "activeLeafMessageId"
        | "autoModel"
        | "awaitingInput"
        | "category"
        | "groupChat"
        | "contextResetMessageId"
        | "hasContextReset"
        | "hasHandoff"
        | "lastCompressionStartedAt"
        | "lastReplyAt"
        | "model"
        | "permissionMode"
        | "status"
        | "tagIds"
        | "updatedAt"
        | "workerPolicy"
    >
>;

/** The `messages` columns other modules set. */
export type MessagePatch = Partial<
    Pick<Doc<"messages">, "agentName" | "fileIds" | "message" | "providerMetadata" | "retrievedMemories" | "sources" | "speakerSkillId" | "text">
> & {
    status?: MessageStatus;
};

/** The `temporaryThreads` columns other modules set. */
export type TemporaryThreadPatch = Partial<Pick<Doc<"temporaryThreads">, "skillDraft">>;

/**
 * Inserts a chat created outside the chat start path (group chats, local models, messenger, imports). The stamp that it holds only its
 * owner's words (`agent/others-words.ts`) is never taken from `row`, so a copy of another chat's row cannot carry it; only a creator of a
 * chat the owner starts by typing asks for it (`typedByOwner`).
 */
export const insertThread = async (
    db: Database,
    { wordsMarkVersion: _ignored, ...row }: NewRow<"threads">,
    options: { typedByOwner?: boolean } = {},
): Promise<Id<"threads">> =>
    await db.insert("threads", { ...row, createdAt: row.createdAt ?? Date.now(), ...(options.typedByOwner === true && wordsMarkStamp()) });

/** What a chat on a paired computer says of its newest session (`threads.hostDeviceId` and its two companions). */
export const threadHostFields = (session: { agentKey: string; agentLabel: string; deviceId: Id<"devices"> }) => {
    return { hostAgentKey: session.agentKey, hostAgentLabel: session.agentLabel, hostDeviceId: session.deviceId };
};

/** Records the agent and the computer the chat runs on from now on. Leaves `updatedAt` alone. */
export const setThreadHost = async (db: Database, threadId: Id<"threads">, session: Parameters<typeof threadHostFields>[0]): Promise<void> => {
    await db.patch("threads", threadId, threadHostFields(session));
};

/**
 * Whether a runner from the thread started at `threadAt` with id `threadId` may replace the one stored with `stored`: a thread
 * started later, or in the same millisecond, the one with the greater id, so two threads started in one millisecond keep the
 * same runner whichever records first. The same thread (equal time and id) rewrites; a stored runner with no time is older than
 * any, and one with no id loses a tie.
 */
export const runnerReplaces = (threadAt: number, threadId: string, stored: { threadAt?: number; threadId?: string } | undefined): boolean =>
    stored?.threadAt === undefined || threadAt > stored.threadAt || (threadAt === stored.threadAt && threadId >= (stored.threadId ?? ""));

/** How many times a runner write retries after another write changed the project in between. */
const RUNNER_WRITE_ATTEMPTS = 3;

/**
 * Remembers the runner a host thread in a personal project started on (`acp/lib/project-runner.ts`), with that thread's start
 * time. The row is its owner's, so no other member reads it. A thread started before the project's last move between spaces, or
 * in its millisecond, records nothing: a project moved into an organization and back must not get a runner from before the moves.
 * Each write is conditional on the organization, the move stamp, the owner and the runner stamp the row was read with: a
 * `.global()` read and a later write are not one transaction, so a project moved in between must not take the owner's runner
 * along, and a newer thread's runner recorded in between is not replaced. When another write got in first, the row as it now
 * stands is checked again: the write is retried only while the project is still the same owner's personal project, has not
 * moved since the thread started, and no thread newer than this one recorded its runner.
 */
export const setProjectRunnerDefault = async (
    db: Database,
    project: Doc<"projects">,
    runner: { agentKey: string; deviceId: string; folderId: string },
    threadAt: number,
    threadId: string,
): Promise<void> => {
    let current: Doc<"projects"> | null = project;

    for (let attempt = 0; attempt < RUNNER_WRITE_ATTEMPTS && current !== null; attempt += 1) {
        if (
            current.userId !== project.userId ||
            current.organizationId ||
            (current.organizationChangedAt ?? -Infinity) >= threadAt ||
            !runnerReplaces(threadAt, threadId, { threadAt: current.runnerThreadAt ?? undefined, threadId: current.runnerThreadId ?? undefined })
        ) {
            return;
        }

        const { applied, doc } = await db.patchIf("projects", current._id, {
            patch: {
                runnerAgentKey: runner.agentKey,
                runnerDeviceId: runner.deviceId,
                runnerFolderId: runner.folderId,
                runnerKind: "host",
                runnerThreadAt: threadAt,
                runnerThreadId: threadId,
            },
            where: {
                organizationChangedAt: current.organizationChangedAt ?? null,
                organizationId: current.organizationId ?? null,
                runnerThreadAt: current.runnerThreadAt ?? null,
                runnerThreadId: current.runnerThreadId ?? null,
                userId: current.userId,
            },
        });

        if (applied) {
            return;
        }

        current = doc as Doc<"projects"> | null;
    }
};

/**
 * The row a write that puts a thread back to `running`, or records a finished reply (`lastReplyAt`), must leave:
 * `awaitingInput` belongs to the pause that just ended. Every such write funnels through here or `agent/threads.ts#updateThread`, so no call site has to
 * remember to clear it.
 */
export const patchesWithoutAwaitingInput = (
    row: Pick<Doc<"threads">, "awaitingInput"> | null,
    fields: Pick<ThreadPatch, "awaitingInput" | "lastReplyAt" | "status">,
): boolean => (fields.status === "running" || fields.lastReplyAt !== undefined) && fields.awaitingInput === undefined && row?.awaitingInput !== undefined;

/**
 * The wake rule: a write that pauses for the owner (an approval or a question), or that records a failure. The owner should not
 * have to find the thread in Snoozed to answer it, or to learn that it broke. A finished reply or any other write keeps the snooze.
 */
const fieldsWake = (fields: Pick<ThreadPatch, "awaitingInput" | "status">, failed: boolean): boolean =>
    fields.awaitingInput !== undefined || fields.status === "error" || failed;

/**
 * What a write says about how the thread's last run went: `true` it failed, `false` a run started or ended without failing,
 * `undefined` nothing. A chat archived by the same write is closed, not rested.
 */
const lastRunFailed = (fields: Pick<ThreadPatch, "lastReplyAt" | "status">, failed: boolean): boolean | undefined => {
    if (failed || fields.status === "error") {
        return true;
    }

    return fields.lastReplyAt !== undefined || (fields.status !== undefined && fields.status !== "archived") ? false : undefined;
};

/**
 * Moves the thread's run counter up by one and returns it: each run and each edit that starts generating takes the next. A stop by
 * run id compares the run's own number with the thread's, so a newer run or edit, even one purged since, marks it replaced.
 */
export const takeThreadRunSeq = async (db: Database, threadId: Id<"threads">): Promise<number> => {
    const row = await db.get("threads", threadId);
    const runSeq = (row?.runSeq ?? 0) + 1;

    if (row) {
        await patchRow(db, "threads", row, { runSeq });
    }

    return runSeq;
};

/**
 * The one writer of a thread's run state; `agent/threads.ts#updateThread` delegates here. A write that ends a pause or records a
 * reply removes `awaitingInput` (`patchesWithoutAwaitingInput`); a write that pauses for the owner or fails (`failed`: the run
 * failed in place, whatever status the thread goes back to) ends the snooze (`wokenThreadFields`), one that waits for a pull request
 * included. Each removal is in the same write as its cause.
 * A wake also stamps `snoozeChosenAt`, snoozed or not, so a snooze chosen before it and delivered after it changes nothing.
 * The same write records whether the last run failed (`lastRunFailedAt`), since the status itself goes back to `active`.
 * `keepArchived` is for a run's status writes, its end and its pause alike: a chat archived meanwhile keeps its status, and the rest
 * of the write applies.
 */
export const patchThread = async (
    db: Database,
    threadId: Id<"threads">,
    fields: ThreadPatch,
    { failed = false, keepArchived = false }: { failed?: boolean; keepArchived?: boolean } = {},
): Promise<void> => {
    const endsPause = fields.status === "running" || fields.lastReplyAt !== undefined;
    const wakes = fieldsWake(fields, failed);
    const before = keepArchived && fields.status !== undefined ? await db.get("threads", threadId) : null;
    const written = before?.status === "archived" ? { ...fields, status: undefined } : fields;
    const runFailed = lastRunFailed(fields, failed);

    if (endsPause || wakes || runFailed !== undefined) {
        const row = await db.get("threads", threadId);
        const clearsAwaiting = endsPause && patchesWithoutAwaitingInput(row, fields);
        const clearsFailure = runFailed === false && row?.lastRunFailedAt !== undefined;

        if (row && (clearsAwaiting || clearsFailure || wakes)) {
            await patchRow(db, "threads", row, {
                ...withoutUndefined(written),
                ...(clearsAwaiting && { awaitingInput: undefined }),
                ...(clearsFailure && { lastRunFailedAt: undefined }),
                ...(runFailed === true && { lastRunFailedAt: Date.now() }),
                ...(wakes && wokenThreadFields(row, undefined, Date.now())),
            });

            return;
        }
    }

    const patch = withoutUndefined(written);

    // A wake always writes above (it stamps `snoozeChosenAt`), so this is a write that does not wake, or a thread that is gone.
    // Nothing to change writes nothing: the thread list is a live query.
    if (Object.keys(patch).length > 0) {
        await db.patch("threads", threadId, patch);
    }
};

/**
 * Sets the thread's pinned goal, or removes it with `undefined` (`patchRow` removes a column set to `undefined`; a patch
 * would leave it unchanged). The caller checks the thread is its owner's.
 */
export const setThreadPinnedGoal = async (db: Database, threadId: Id<"threads">, pinnedGoal: Doc<"threads">["pinnedGoal"]): Promise<void> => {
    const row = await db.get("threads", threadId);

    if (row) {
        await patchRow(db, "threads", row, { pinnedGoal });
    }
};

/**
 * Removes `awaitingInput` from a thread whose pause can no longer be answered (its approval snapshot expired). With `kind`,
 * only a pause of that kind is cleared: another kind belongs to someone else's turn on the thread.
 */
export const clearAwaitingInput = async (db: Database, threadId: Id<"threads">, kind?: "approval" | "question"): Promise<void> => {
    const row = await db.get("threads", threadId);

    if (row?.awaitingInput !== undefined && (kind === undefined || row.awaitingInput === kind)) {
        await patchRow(db, "threads", row, { awaitingInput: undefined });
    }
};

/**
 * Marks that a background command of the thread waits for its owner, at the latest until `until`, or `undefined` once none does.
 * Marking wakes a snoozed thread, as an approval or a question does (`patchThread`): the owner has to find it to act on it.
 */
export const setInputNeeded = async (db: Database, threadId: Id<"threads">, until: number | undefined): Promise<void> => {
    const row = await db.get("threads", threadId);

    if (!row || row.inputNeededUntil === until) {
        return;
    }

    await patchRow(db, "threads", row, {
        inputNeededUntil: until,
        ...(until !== undefined && wokenThreadFields(row, undefined, Date.now())),
    });
};

/**
 * Records that the OWNER has seen the thread's latest reply, and why its snooze ended (`snoozeWake`). Leaves `updatedAt` alone (the lists
 * sort by it) and writes nothing when there is neither. Returns whether it wrote.
 */
export const markThreadViewedAt = async (db: Database, thread: Doc<"threads">, now: number): Promise<boolean> => {
    if (!hasUnreadReply(thread) && thread.snoozeWake === undefined) {
        return false;
    }

    await patchRow(db, "threads", thread, { lastViewedAt: now, snoozeWake: undefined });

    return true;
};

/**
 * Puts the OWNER's last view just before the thread's latest reply, so the reply counts as unseen again. Leaves `updatedAt` alone and
 * writes nothing when there is no reply, or when it is unseen already. Returns whether it wrote.
 */
export const markThreadUnreadAt = async (db: Database, thread: Doc<"threads">): Promise<boolean> => {
    if (thread.lastReplyAt === undefined || hasUnreadReply(thread)) {
        return false;
    }

    await db.patch("threads", thread._id, { lastViewedAt: thread.lastReplyAt - 1 });

    return true;
};

/**
 * Snoozes the thread until `until`, or `undefined` to bring it back, as the owner chose it at `chosenAt`. Leaves `updatedAt` alone.
 * A choice older than the thread's `snoozeChosenAt` (a newer choice, or a wake) is stale: it writes nothing and returns false.
 * An equal stamp applies, so the later of two same-stamp writes wins; one device never sends two (`nextSnoozeChoiceAt` on the web).
 * `pullRequestSince` is set by a snooze that also ends when a linked pull request changes (`source-control/pr-snooze.ts`, its one caller);
 * any other choice takes that condition away.
 */
export const setThreadSnooze = async (
    db: Database,
    thread: Doc<"threads">,
    until: number | undefined,
    chosenAt: number,
    pullRequestSince?: number,
): Promise<boolean> => {
    if (thread.snoozeChosenAt !== undefined && chosenAt < thread.snoozeChosenAt) {
        return false;
    }

    await patchRow(db, "threads", thread, {
        snoozeChosenAt: chosenAt,
        snoozedUntil: until,
        snoozePullRequestSince: pullRequestSince,
        snoozeWake: undefined,
    });

    return true;
};

/**
 * Ends a snooze that waited for a pull request. `wake` says what ended it, which the list shows until the owner looks; a chat that
 * settled meanwhile comes back to the active list too (`pullRequestEventAt`). Without it the snooze only ends: the chat was put away.
 */
export const wakeSnoozedThread = async (
    db: Database,
    thread: Doc<"threads">,
    wake?: { number: number; reason: SnoozeWakeReason; repository: string },
): Promise<void> => {
    const now = Date.now();

    await patchRow(db, "threads", thread, { ...wokenThreadFields(thread, wake, now), ...(wake !== undefined && { pullRequestEventAt: now }) });
};

/**
 * Files the thread in one of its owner's collections, or takes it out with `undefined` (`patchRow` removes a column set to `undefined`).
 * Leaves `updatedAt` alone: a collection is the owner's filing, not activity, and the lists sort by `updatedAt`. The caller has checked
 * the thread and the collection are the owner's. Writes nothing when the thread is already as asked.
 */
export const setThreadCollection = async (db: Database, thread: Doc<"threads">, collectionId: Id<"threadCollections"> | undefined): Promise<boolean> => {
    if (thread.collectionId === collectionId) {
        return false;
    }

    await patchRow(db, "threads", thread, { collectionId });

    return true;
};

/**
 * Sets the servers the owner turned off for this chat (`chat/thread-servers.ts`), or removes the column with an empty list
 * (`patchRow` removes a column set to `undefined`). Leaves `updatedAt` alone: it is the owner's setting, not activity, and the lists
 * sort by `updatedAt`. The caller has checked the thread is its owner's and the list is within its cap.
 */
export const setThreadOffServers = async (db: Database, thread: Doc<"threads">, entries: ReadonlyArray<string>): Promise<void> => {
    await patchRow(db, "threads", thread, { disabledConnectors: entries.length > 0 ? [...entries] : undefined });
};

/**
 * Sets whether a merged pull request may archive this chat, and who decided (`source-control/merge-keep.ts`), or removes the mark.
 * Leaves `updatedAt` alone, as a pin does: it is a setting, not activity. The caller has checked the thread is its owner's.
 */
export const setThreadKeepAfterMerge = async (db: Database, thread: Doc<"threads">, mark: Doc<"threads">["keepAfterMerge"]): Promise<void> => {
    await patchRow(db, "threads", thread, { keepAfterMerge: mark });
};

/**
 * A message row written straight to the table, NOT through `addMessagesHandler`
 * (no branch parent, no leaf advance, no embedding) — what messenger and the
 * chat import have always done. Prefer `addMessagesHandler` for anything new.
 */
export const insertMessageRow = async (
    db: Database,
    row: Omit<NewRow<"messages">, "status" | "typedText"> & { status?: MessageStatus },
): Promise<Id<"messages">> => {
    const typedText = typedTextColumn(row.message as Message | undefined, row.text);

    return await db.insert("messages", { ...row, createdAt: row.createdAt ?? Date.now(), ...(typedText !== undefined && { typedText }) });
};

/**
 * The row that records an agent switch: a `system` row with no text (`agent-switch-logic.ts`),
 * checked against `vAgentSwitch` before it is written. The only writer of one, so a reader can
 * trust that a row carrying the marker holds a well-formed part.
 *
 * `parentMessageId` is the row the switch follows. Leave it out in a thread that never
 * branched, where the previous row is the parent already.
 */
export const insertAgentSwitchRow = async (
    db: Database,
    row: { order: number; parentMessageId?: string; part: AgentSwitchPart; stepOrder?: number; threadId: Id<"threads">; userId: string },
): Promise<Id<"messages">> => {
    const { message, providerMetadata } = agentSwitchRowContent(row.part);

    return await insertMessageRow(db, {
        message,
        order: row.order,
        parentMessageId: row.parentMessageId,
        providerMetadata,
        status: "success",
        stepOrder: row.stepOrder ?? 0,
        threadId: row.threadId,
        tool: false,
        userId: row.userId,
    });
};

/** The row `/clear` writes: where the model\'s context starts again (`agent/context-reset.ts`). */
export const insertContextResetRow = async (
    db: Database,
    row: { order: number; parentMessageId?: string; threadId: Id<"threads">; userId: string },
): Promise<Id<"messages">> => {
    const { message, providerMetadata } = contextResetRowContent();

    return await insertMessageRow(db, {
        message,
        order: row.order,
        parentMessageId: row.parentMessageId,
        providerMetadata,
        status: "success",
        stepOrder: 0,
        threadId: row.threadId,
        tool: false,
        userId: row.userId,
    });
};

/** Rewrites the part of a divider written by `insertAgentSwitchRow`, checked the same way. */
export const patchAgentSwitchRow = async (db: Database, messageId: Id<"messages">, part: AgentSwitchPart): Promise<void> => {
    await db.patch("messages", messageId, { providerMetadata: agentSwitchRowContent(part).providerMetadata });
};

export const patchMessage = async (db: Database, messageId: Id<"messages">, fields: MessagePatch): Promise<void> => {
    if (fields.message === undefined && fields.text === undefined) {
        await db.patch("messages", messageId, withoutUndefined(fields));

        return;
    }

    // New content or text: the typed words the prompt search indexes follow it, removed when there are none any more.
    const row = await db.get("messages", messageId);

    if (!row) {
        return;
    }

    const changes = withoutUndefined(fields);
    const typedText = typedTextColumn((changes.message ?? row.message) as Message | undefined, "text" in changes ? changes.text : row.text);

    await patchRow(db, "messages", row, typedText !== undefined || row.typedText !== undefined ? { ...changes, typedText } : changes);
};

export const patchTemporaryThread = async (db: Database, rowId: Id<"temporaryThreads">, fields: TemporaryThreadPatch): Promise<void> => {
    await db.patch("temporaryThreads", rowId, withoutUndefined(fields));
};

export const insertThreadRelationship = async (db: Database, row: NewRow<"threadRelationships">): Promise<Id<"threadRelationships">> =>
    await db.insert("threadRelationships", row);

/**
 * Moves the expiry of a thread's marker rows to `expiresAt`. The expiry cron uses
 * this as a lease while it deletes the thread (`deleteExpiredTemporaryChats`), so
 * the marker is not selected again until the lease runs out.
 */
export const leaseTemporaryThreadMarkers = async (db: Database, threadId: Id<"threads">, expiresAt: number): Promise<void> => {
    const markers = await db
        .query("temporaryThreads")
        .withIndex("by_thread", (q) => q.eq("threadId", threadId))
        .collect();

    await Promise.all(markers.map((marker) => db.patch("temporaryThreads", marker._id, { expiresAt })));
};

/** Grant `userId` read access to a stored chat file (a fork handing over the author's files). */
export const insertChatFileAccess = async (db: Database, fileId: Id<"chatFiles">, userId: string): Promise<void> => {
    await db.insert("chatFileAccess", { createdAt: Date.now(), fileId, userId });
};

/**
 * Delete one vector row (`agent/vector`), e.g. a memory's embedding. A caller that already knows the row's
 * table passes it, which skips the probe.
 */
export const deleteVectorRow = async (db: Database, vectorId: Id<VectorTableName>, knownTable?: VectorTableName): Promise<void> => {
    const table = knownTable ?? (await findVectorTable(db, vectorId));

    if (table !== null) {
        await db.delete(table, vectorId);
    }
};

/**
 * Sets the `memory_scope` key of a memory's vector row (`memory/vector-scope.ts`): the write surface the memory module's
 * backfill reaches `embeddings_1024` through. The caller has read the row and checked it is its memory's own vector.
 */
export const setMemoryVectorScope = async (db: Database, vectorId: Id<"embeddings_1024">, memoryScope: string): Promise<void> => {
    await db.patch("embeddings_1024", vectorId, { memory_scope: memoryScope });
};

/**
 * Marks a project changed BEFORE a save writes its rule files (`projects.functions.setProjectRuleFiles`). The rule row and the project are
 * two `.global()` writes, which do not roll back together, so the save marks the project first and again after ({@link markRuleFilesSaved}):
 * a write that fails between the two leaves new rules under a project that already reads as changed, never under the old mark, and what a
 * coding agent was last told is stamped with that mark (`acp/lib/context-stamp.ts`). A failed rule write only costs a recompose.
 */
export const markRuleFilesSaving = async (db: Database, projectId: Id<"projects">, now: number, { byOthers }: { byOthers?: boolean } = {}): Promise<void> => {
    // `byOthers`: the save carries another member's words, marked here, before they are written, so a failed write between the two never
    // leaves their words under a project that reads as the owner's alone.
    await db.patch("projects", projectId, { updatedAt: now, ...(byOthers === true && { ruleFilesByOthersAt: now }) });
};

/**
 * Sets, on a memory's vector row, the fields the memory read-back repairs (`memory/vector-scope-verify.ts`): the owner key
 * `model|table|<owner>` that the memory search filters on (a guest merge re-points only a column equal to the raw guest id, so a
 * merged vector's composite key can still name the guest), and the probe bucket (`agent/vector/memory-bucket.ts`) a vector written
 * before the field lacks. Lunora's vector sync queues the index write of the patched row after the commit, from its `vectorText`:
 * a row without one is given it in the same patch, as a sync of a row with no source would delete the vector from the index. The
 * caller has read the row and checked it is its memory's own vector.
 */
export const patchMemoryVectorKeys = async (
    db: Database,
    row: Pick<Doc<"embeddings_1024">, "_id" | "vector" | "vectorText">,
    fields: { memory_bucket?: string; model_table_userId?: string },
): Promise<void> => {
    await db.patch("embeddings_1024", row._id, { ...withoutUndefined(fields), ...(row.vectorText === undefined && { vectorText: encodeVector(row.vector) }) });
};

/**
 * Marks a project changed by a save of its rule files (`projects.functions.setProjectRuleFiles`), and with
 * `clearContext`, the legacy `context` text the save moved into the list, empties it while it is still that text, in
 * one conditional write (`patchIf`): a `.global()` read and a later write are not one transaction. An empty `context`
 * reads as none everywhere. A `context` written since never reached the list, so it stays, for the next save to carry.
 */
export const markRuleFilesSaved = async (
    db: Database,
    projectId: Id<"projects">,
    now: number,
    { clearContext }: { clearContext?: string } = {},
): Promise<void> => {
    if (clearContext) {
        const { applied, doc } = await db.patchIf("projects", projectId, { patch: { context: "", updatedAt: now }, where: { context: clearContext } });

        if (applied || !doc) {
            return;
        }
    }

    await db.patch("projects", projectId, { updatedAt: now });
};

/**
 * Sets a personal project's worktree option (`acp/lib/worktree-option.ts`). Conditional on the owner and on the project still being
 * personal, as the row was read: a `.global()` read and this write are not one transaction, and an organization project's option is each
 * member's own, never this column. Returns whether it applied; false means the project changed hands or moved in between.
 */
export const setProjectHostWorktrees = async (db: Database, project: Doc<"projects">, enabled: boolean): Promise<boolean> => {
    const { applied } = await db.patchIf("projects", project._id, {
        patch: { hostWorktrees: enabled },
        where: { organizationId: project.organizationId ?? null, userId: project.userId ?? null },
    });

    return applied;
};

/**
 * Stores a workflow's graph, but only while its revision is still the one the caller read (`workflow/write-graph.ts`). `projects` is
 * `.global()`: a read and this write are not one transaction, so the guard is what keeps two saves from both winning. One round only:
 * a miss, at the guard or in the patch itself, is reported and the caller reads again. False means the row moved, or the project is gone.
 * `countedFiles` is the workflow's list of counted files (`workflowCountedFiles`), written in this same write so the list and the graph agree;
 * left out, the list stays as it is (a save that only moves the view keeps the revision, and so keeps the list).
 */
export const patchProjectGraphIf = async (
    db: Database,
    project: Doc<"projects">,
    graph: { content: WorkflowContent; countedFiles?: ReadonlyArray<string>; revision: number; updatedAt: number },
): Promise<boolean> => {
    try {
        const { applied } = await db.patchIf("projects", project._id, {
            maxAttempts: 1,
            // The column's validator takes no `null` handle on a wire, and the content has none (`workflow/graph-patch.ts` leaves them out); only the type says so.
            patch: {
                updatedAt: graph.updatedAt,
                workflowContent: graph.content as Doc<"projects">["workflowContent"],
                ...(graph.countedFiles !== undefined && { workflowCountedFiles: [...graph.countedFiles] }),
                workflowRevision: graph.revision,
            },
            where: { workflowRevision: project.workflowRevision ?? null },
        });

        return applied;
    } catch (error) {
        // A commit between the conditional patch's own read and its write ends in this error, not in `applied: false`.
        if ((error as { kind?: unknown } | null)?.kind === "occ") {
            return false;
        }

        throw error;
    }
};
