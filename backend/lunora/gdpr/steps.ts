import { LunoraError, v } from "lunorash/server";

import { buildUsageJson, spliceUsageJson, usageObjectKey } from "./usage-export-steps";
import { MAX_COLLECTIONS_PER_USER } from "../chat/collections/logic";
import { viewText } from "../chat/lib/sensitive-terms";
import { readStoredTerms } from "../chat/sensitive-terms-store";
import { collectMcpOAuthClientsForExport } from "../connectors/gdpr";
import { readStoredText } from "../lib/storage-read";
import { capRecordsToFile, isRecordSection, type RecordSection, recordsExportKey, type StoredRecords } from "./records-export";
import { projectNotesExportKey } from "../project-notes/limits";
import { contentProposalsExportKey } from "../content-proposals/gdpr";
import { capWorkflowsToFile, EMPTY_WORKFLOWS_EXPORT, type WorkflowsExport, workflowsExportKey } from "../workflow/export";
import { issueLinksExportKey } from "../source-control/gdpr";
import { learnedSkillsExportKey } from "../skills/gdpr";
import {
    CHAT_FILE_METADATA_CHUNK,
    capChatFiles,
    chatFileMeter,
    chatFileSectionBudget,
    collectAllChatFileMetadata,
    grantRevisionsExportPageKey,
    readAllGrantRevisionPages,
    readChunkMetadata,
    collectAllMessageFileIds,
    textBytes,
    walkIds,
    withChatFiles,
} from "../agent/export-pages";
import { USAGE_EXPORT_BYTES } from "../usage/gdpr";
import { callOnShard } from "../lib/cross-shard";
import type { ClaimRoute } from "./owner-sweep";
import { SWEEP_CALL_BUDGET, SWEEP_ROUTES_PER_ACTION, sweepClaimOwners, sweepRoutePage } from "./owner-sweep";
import { collectOrganizationReplyPages } from "../usage/organization";
import { collectAcpSessionPages } from "../acp/gdpr";
import { BROWSER_EXPORT_BYTES, browserExportPageKey, readAllBrowserPages } from "../browser/export-pages";
import { readAllTaskSuggestionPages, taskSuggestionsExportPageKey, taskSuggestionsSectionBudget } from "../tasks/export-pages";
import { collectAllFeedback } from "../feedback/gdpr";
import { capPluginsToFile, dropLinksOfUnlistedInstalls } from "../plugins/gdpr";
import { collectAllTriggers } from "../triggers/export-pages";
import { attachProjectRuleFiles, collectAllOwnedProjects, collectAllRepositories } from "../projects/export-pages";
import {
    chatFilesReadBudget,
    feedbackReadBudget,
    pluginsReadBudget,
    projectDetailsReadBudget,
    repositoriesReadBudget,
    orgSharesReadBudget,
    shareCardsReadBudget,
    threadFollowsReadBudget,
    triggerReadBudget,
} from "./read-budget";
import { collectAllThreadFollows } from "../chat/follows/export-pages";
import { snapshotBytes } from "../chat/lib/snapshot";
import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import { internalAction, internalQuery } from "../_generated/server";
import { gdprLogger } from "../lib/logger";
import { DEFAULT_EMAIL_LOCALE } from "../email/locale";
import { queueEmail } from "../email/mailer";
import { SITE_URL } from "../env";
import { withDependency } from "../lib/dependency";
/** Owner shards one claim-sweep action reads: each costs at least two calls (an erase batch and its route drop), under the budget. */
const SWEEP_CLAIM_OWNERS_PER_ACTION = 15;

/**
 * The organization ledger the export holds, in bytes. Past it the oldest rows are cut and the file says so (`organizationRepliesCut`), so
 * the rest of the export still succeeds.
 */
const ORGANIZATION_REPLY_EXPORT_BYTES = 4 * 1024 * 1024;

/** The stored usage object's keys and braces around its two arrays: a few dozen bytes, allowed for in the read limit. */
const USAGE_OBJECT_WRAPPER_BYTES = 1024;

const TRAILING_SLASH = /\/$/;

export const collectProfile = internalQuery
    .input({ userId: v.string() })
    .output(
        v.union(
            v.object({
                createdAt: v.number(),
                email: v.string(),
                emailVerified: v.boolean(),
                id: v.string(),
                image: v.string(),
                name: v.string(),
            }),
            v.null(),
        ),
    )
    .query(async ({ args: { userId }, ctx: context }) => {
        // Reads the better-auth user row directly by primary key. The better-auth
        // tables are ordinary `.global()` rows here, so no generated CRUD surface
        // is involved.
        const user = await context.db.user.findFirst({ where: { _id: userId as Id<"user"> } });

        if (!user) {
            return null;
        }

        return {
            createdAt: user._creationTime ?? 0,
            email: user.email ?? "",
            emailVerified: user.emailVerified ?? false,
            id: user._id ?? "",
            image: user.image ?? "",
            name: user.name ?? "",
        };
    });

/** One row per purpose, and only `measurement` exists: far above what one person holds. */
const CONSENT_PURPOSES_MAX = 20;

export const collectSettings = internalQuery
    .input({ userId: v.string() })
    .output(
        v.object({
            aiUserPreferences: v.union(v.any(), v.null()),
            // The person's stored consent choices (`gdpr/consent.ts`), one per purpose; the audit history holds the earlier ones.
            consents: v.array(v.object({ granted: v.boolean(), grantedAt: v.number(), purpose: v.string(), revokedAt: v.optional(v.number()) })),
            // The OAuth clients kept for the person's own MCP servers (`connectors/mcp-oauth-clients.ts`): never the secret.
            mcpOAuthClients: v.array(
                v.object({
                    clientId: v.string(),
                    createdAt: v.number(),
                    hasSecret: v.boolean(),
                    serverName: v.string(),
                    serverUrl: v.string(),
                    updatedAt: v.number(),
                }),
            ),
            userSettings: v.union(v.any(), v.null()),
        }),
    )
    .query(async ({ args: { userId }, ctx: context }) => {
        const consents = await context.db
            .query("gdprConsent")
            .withIndex("by_user_and_purpose", (q) => q.eq("userId", userId))
            .take(CONSENT_PURPOSES_MAX);
        const userSettings = await context.db
            .query("userSettings")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .first();

        const aiPreferences = await context.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .first();

        // The person's own sensitive terms, decrypted, so the export shows what was saved. A list that cannot be read is
        // reported as unreadable, not dropped: the rest of the export still goes out.
        let sensitiveTerms: string[] | null = [];

        if (aiPreferences?.sensitiveTermsEncrypted) {
            try {
                sensitiveTerms = await readStoredTerms(aiPreferences.sensitiveTermsEncrypted);
            } catch {
                sensitiveTerms = null;
            }
        }

        return {
            aiUserPreferences: aiPreferences
                ? {
                      ...aiPreferences,
                      customAIProviders: undefined,
                      generalProviders: undefined,
                      mcpSecretHeaders: undefined,
                      messengerKeys: undefined,
                      providerApiKeys: undefined,
                      sensitiveTerms,
                      sensitiveTermsEncrypted: undefined,
                      sensitiveTermsUnreadable: sensitiveTerms === null,
                  }
                : null,
            consents: consents.map(({ granted, grantedAt, purpose, revokedAt }) => {
                return { granted, grantedAt, purpose, ...(revokedAt !== undefined && { revokedAt }) };
            }),
            mcpOAuthClients: await collectMcpOAuthClientsForExport(context, userId),
            userSettings: userSettings || null,
        };
    });

/** `user` | `assistant` | `system` | `tool`, from the stored UI message; the row itself has no role column. */
const roleOf = (message: unknown): string | undefined => {
    const role = (message as { role?: unknown } | null | undefined)?.role;

    return typeof role === "string" ? role : undefined;
};

/**
 * The message fields the GDPR export publishes. `createdAt` renames
 * `_creationTime`.
 *
 * `Pick`ed to the non-id fields, with `_id` as a plain `string`: these rows
 * arrive over `runQuery` from `listMessagesByThreadIdAdmitted`, whose output validator
 * declares ids as `v.string()`, so no branded `Id<…>` survives the wire. Picking
 * only what the projection reads keeps the field TYPES tied to the schema
 * without inheriting the brands the wire has already erased.
 */
const projectMessage = (
    message: Pick<
        Doc<"messages">,
        "_creationTime" | "createdAt" | "message" | "model" | "order" | "parentMessageId" | "status" | "stepOrder" | "text" | "tool"
    > & { _id: string },
) => {
    return {
        _id: message._id,
        // The display time: an imported message keeps its source time there, and a re-import should keep it too.
        createdAt: message.createdAt ?? message._creationTime,
        model: message.model,
        order: message.order,
        // As stored, so `"root"` (a top-level sibling) stays distinct from an id that is simply missing.
        parentMessageId: message.parentMessageId,
        role: roleOf(message.message),
        status: message.status,
        stepOrder: message.stepOrder,
        text: message.text,
        tool: message.tool,
    };
};

/**
 * The thread fields the GDPR export publishes. `userTags` is `tagIds` resolved
 * to names, and `collection` is the collection's name — the ids alone mean nothing to the data subject.
 */
const projectThread = (
    thread: Pick<
        Doc<"threads">,
        | "_creationTime"
        | "activeLeafMessageId"
        | "archivedAt"
        | "category"
        | "collectionId"
        | "inputNeededUntil"
        | "keepAfterMerge"
        | "lastViewedAt"
        | "model"
        | "orgSharedWith"
        | "snoozeChosenAt"
        | "snoozedUntil"
        | "snoozePullRequestSince"
        | "snoozeWake"
        | "summary"
        | "tagIds"
        | "tags"
        | "title"
        | "updatedAt"
    > & {
        _id: string;
    },
    tagNames: ReadonlyMap<string, string>,
    collectionNames: ReadonlyMap<string, string>,
) => {
    return {
        _id: thread._id,
        // Where the user last pointed the branch switcher. Unset for a thread that never branched. A re-import
        // uses it to keep only the replies the user kept, rather than every alternative (`parsers/neore.ts`).
        activeLeafMessageId: thread.activeLeafMessageId,
        // When the chat was last archived (set by any archive, kept on reopen). Unset for a chat never archived.
        archivedAt: thread.archivedAt,
        category: thread.category,
        // The name of the collection the chat is filed in (`chat/collections/`). Unset for a chat in none.
        collection: thread.collectionId === undefined ? undefined : collectionNames.get(thread.collectionId),
        createdAt: thread._creationTime,
        // Until when a background command of the chat waits for the owner. Unset while none does.
        inputNeededUntil: thread.inputNeededUntil,
        // Whether a merged pull request leaves the chat open, and who decided it: the user or their agent. Unset for a chat with no mark.
        keepAfterMerge: thread.keepAfterMerge,
        lastViewedAt: thread.lastViewedAt,
        model: thread.model,
        // The organization the chat is shared with, read-only (`agent/org-share.ts`). Unset for a chat shared with no organization.
        orgSharedWith: thread.orgSharedWith,
        // When the owner last chose a snooze, or the thread last woke from one.
        snoozeChosenAt: thread.snoozeChosenAt,
        snoozedUntil: thread.snoozedUntil,
        // When the owner snoozed the thread until its pull request changes. Unset for any other snooze.
        snoozePullRequestSince: thread.snoozePullRequestSince,
        // Why such a snooze ended, until the owner looked.
        snoozeWake: thread.snoozeWake,
        summary: thread.summary,
        tags: thread.tags,
        title: thread.title,
        updatedAt: thread.updatedAt,
        userTags: (thread.tagIds ?? []).flatMap((id) => {
            const name = tagNames.get(id);

            return name === undefined ? [] : [name];
        }),
    };
};

/** The user's own thread tags (`threadTags`), exported as a list of their own. */
export const collectThreadTags = internalQuery
    .input({ userId: v.string() })
    .output(v.array(v.object({ _id: v.string(), color: v.string(), createdAt: v.number(), name: v.string(), order: v.number(), updatedAt: v.number() })))
    .query(async ({ args: { userId }, ctx: context }) => {
        const tags = await context.db
            .query("threadTags")
            .withIndex("by_user_and_order", (q) => q.eq("userId", userId))
            .collect();

        return tags.map((tag) => {
            return { _id: tag._id as string, color: tag.color, createdAt: tag.createdAt, name: tag.name, order: tag.order, updatedAt: tag.updatedAt };
        });
    });

/** The user's own thread collections (`threadCollections`): at most `MAX_COLLECTIONS_PER_USER`, exported as a list of their own. */
export const collectThreadCollections = internalQuery
    .input({ userId: v.string() })
    .output(
        v.array(
            v.object({
                _id: v.string(),
                color: v.string(),
                createdAt: v.number(),
                icon: v.optional(v.string()),
                name: v.string(),
                pinnedAt: v.optional(v.number()),
                tinted: v.optional(v.boolean()),
                updatedAt: v.number(),
            }),
        ),
    )
    .query(async ({ args: { userId }, ctx: context }) => {
        const collections = await context.db
            .query("threadCollections")
            .withIndex("by_user_and_createdAt", (q) => q.eq("userId", userId))
            .take(MAX_COLLECTIONS_PER_USER);

        return collections.map((collection) => {
            return {
                _id: collection._id as string,
                color: collection.color,
                createdAt: collection.createdAt,
                ...(collection.icon !== undefined && { icon: collection.icon }),
                name: collection.name,
                ...(collection.pinnedAt !== undefined && { pinnedAt: collection.pinnedAt }),
                ...(collection.tinted !== undefined && { tinted: collection.tinted }),
                updatedAt: collection.updatedAt,
            };
        });
    });

/** Every row of a paged export read: the pages one after another until the last. */
const readAllPages = async <T>(readPage: (cursor: string | null) => Promise<{ continueCursor: string | null; isDone: boolean; page: T[] }>): Promise<T[]> => {
    const rows: T[] = [];
    let cursor: string | null = null;

    for (;;) {
        const result = await readPage(cursor);

        rows.push(...result.page);

        if (result.isDone) {
            return rows;
        }

        cursor = result.continueCursor;
    }
};

/** The most bytes of frozen snapshot messages one export carries (50 links of up to 700 KB would be 35 MB in one workflow step's result). */
const SNAPSHOT_EXPORT_CONTENT_BYTES = 8 * 1024 * 1024;

/**
 * The snapshot links the user made on other people's chats (an admin grantee's): when each was made and lapses, its audience and size,
 * never the token, the frozen messages or the chat's title. The links on their own chats are in `collectConversations`.
 */
export const collectMadeSnapshots = internalAction
    .input({ userId: v.string() })
    .action(
        async ({ args: { userId }, ctx: context }) =>
            await readAllPages(async (cursor) => await context.runQuery(internal.chat.snapshots.listMadeSnapshotsForExport, { cursor, userId })),
    );

/**
 * The places the user holds in their cap of snapshot links (`chatSnapshotSlots`): number, claim and lapse times. A place a create claimed
 * and never used belongs to no link, so no link's row carries it into the export; this does. Never a token or content.
 */
export const collectSnapshotPlaces = internalAction
    .input({ userId: v.string() })
    .action(
        async ({ args: { userId }, ctx: context }) =>
            await readAllPages(async (cursor) => await context.runQuery(internal.chat.snapshots.listSnapshotSlotsForExport, { cursor, userId })),
    );

/**
 * The rows of the sharing history where the user is the actor or the subject: what happened, when, and at which level. The other person
 * is "another member", never a name or an id; no title, address or token is in the history at all (`sharing-history/gdpr.ts`).
 */
export const collectSharingHistory = internalAction.input({ userId: v.string() }).action(async ({ args: { userId }, ctx: context }) => {
    const asActor = await readAllPages(
        async (cursor) => await context.runQuery(internal.sharing_history.gdpr.listSharingEventsForExport, { cursor, role: "actor", userId }),
    );
    const asSubject = await readAllPages(
        async (cursor) => await context.runQuery(internal.sharing_history.gdpr.listSharingEventsForExport, { cursor, role: "subject", userId }),
    );

    return [...asActor, ...asSubject].toSorted((left, right) => left.at - right.at);
});

/**
 * What the audit logs of the user's organizations say about them: what, when, and whether they did it. No other person in it. With the
 * records that name them outside the log: an organization that keeps them out, an identity provider they connected, and what a directory sent.
 */
export const collectOrganizationAuditEvents = internalAction.input({ userId: v.string() }).action(async ({ args: { userId }, ctx: context }) => {
    const pagesOf = async (role: "actor" | "subject") =>
        await readAllPages(
            async (cursor) => await context.runQuery(internal.organization_security.audit_gdpr.listAuditEventsForExport, { cursor, role, userId }),
        );
    const events = [
        ...(await context.runQuery(internal.organization_security.audit_gdpr.listOrganizationRecordsForExport, { userId })),
        ...(await readAllPages(
            async (cursor) => await context.runQuery(internal.organization_security.audit_gdpr.listDirectoryRecordsForExport, { cursor, userId }),
        )),
        ...(await pagesOf("actor")),
        ...(await pagesOf("subject")),
    ];

    return events.toSorted((left, right) => (left.at ?? 0) - (right.at ?? 0));
});

export const collectConversations = internalAction.input({ userId: v.string() }).action(async ({ args: { userId }, ctx: context }) => {
    // OPTIMIZED: Use paginated approach to handle large datasets safely
    // Process threads in batches to prevent memory exhaustion and timeouts
    // Written structurally rather than as `ReturnType<typeof projectMessage>`:
    // this type flows into the exported action signature, and codegen inlines
    // such references into `_generated/api.ts` WITHOUT importing the names, so
    // the generated file failed to compile with `Cannot find name
    // 'projectMessage'`. The schema-derivation that
    // matters lives on the projections' PARAMETERS, which is what makes
    // `thread.summaryTYPO` an error; this annotation only has to describe the
    // wire shape.
    const conversations: {
        /** Archived-chat deletion (`chat/archive-retention.ts`): the person kept the chat from it, or was told it would go, and when. */
        archivedRetention?: { noticeAt?: number; state: "announced" | "kept" };
        /** The condensed copies of the thread's older turns made while it sat idle (`agent/thread-summaries.ts`). */
        contextSummaries: { coveredCount: number; coveredUpToMessageId: string; createdAt: number; kind?: "compact"; summary: string }[];
        /** The thread's guest links, with or without notes: when each was made and when it lapses. */
        guestLinks: { createdAt: number; expiresAt: number }[];
        /** The notes strangers left through the thread's guest link, held and sent (`chat/guest-links.ts`). */
        guestNotes: { createdAt: number; status: string; text: string }[];
        messages: {
            _id: string;
            createdAt: number;
            model?: string;
            order?: number;
            parentMessageId?: string;
            role?: string;
            status?: string;
            stepOrder?: number;
            text?: string;
            tool?: boolean;
        }[];
        /** The owner's own pins on the thread: what each pins, the note on it and the text it quotes (`chat/pins/functions.ts`). */
        pins: {
            _id: string;
            createdAt: number;
            documentId?: string;
            documentKind?: string;
            imageIndex?: number;
            imageKey?: string;
            kind?: "document" | "image" | "message";
            messageId?: string;
            messageRole: string;
            note?: string;
            selectedText?: string;
            updatedAt: number;
        }[];
        /**
         * The thread's snapshot links (`chat/snapshots.ts`): when each was made and lapses and the frozen messages they show (text, the
         * placeholders and, when asked for, the redacted tool details; never a token or its hash). `contentOmitted` marks a link whose
         * messages did not fit the export's snapshot budget ({@link SNAPSHOT_EXPORT_CONTENT_BYTES}); its text is among the messages above.
         */
        snapshots: {
            audience: "anyone" | "organization";
            contentOmitted?: boolean;
            createdAt: number;
            expiresAt: number;
            includesToolDetails: boolean;
            messageCount: number;
            messages?: unknown[];
            title?: string;
        }[];
        thread: {
            _id: string;
            activeLeafMessageId?: string;
            category?: string;
            collection?: string;
            createdAt: number;
            model?: string;
            summary?: string;
            tags?: string[];
            title?: string;
            updatedAt?: number;
            userTags: string[];
        };
    }[] = [];

    const retentionRows = await readAllPages(
        async (cursor) => await context.runQuery(internal.chat.archive_retention.listRetentionForExport, { cursor, userId }),
    );
    const retentionByThread = new Map(retentionRows.map(({ threadId, ...retention }) => [threadId, retention]));

    // The user's snapshot links, one `.global()` read per page by owner (not one per chat), grouped by the chat they are on.
    const snapshotsByThread = new Map<string, (typeof conversations)[number]["snapshots"]>();

    const ownedSnapshots = await readAllPages(async (cursor) => await context.runQuery(internal.chat.snapshots.listSnapshotsForExport, { cursor, userId }));

    // Each link's frozen messages, one read a link (a body is up to 700 KB, so never a page of them), until the export's snapshot budget
    // is spent; a link past it says so instead of silently lacking its content.
    let contentBudget = SNAPSHOT_EXPORT_CONTENT_BYTES;

    for (const { bodyId, threadId, ...snapshot } of ownedSnapshots) {
        const frozen = contentBudget > 0 ? await context.runQuery(internal.chat.snapshots.readSnapshotBody, { bodyId }) : null;
        const bytes = frozen === null ? 0 : snapshotBytes(frozen);
        const fits = frozen !== null && bytes <= contentBudget;

        contentBudget -= fits ? bytes : 0;
        snapshotsByThread.set(threadId, [
            ...(snapshotsByThread.get(threadId) ?? []),
            fits ? { ...snapshot, messages: frozen } : { ...snapshot, contentOmitted: true },
        ]);
    }

    const threadTags = await context.runQuery(internal.gdpr.steps.collectThreadTags, { userId });
    const tagNames = new Map(threadTags.map((tag) => [tag._id, tag.name]));
    const threadCollections = await context.runQuery(internal.gdpr.steps.collectThreadCollections, { userId });
    const collectionNames = new Map(threadCollections.map((collection) => [collection._id, collection.name]));

    let threadCursor: string | null = null;
    let hasMoreThreads = true;
    const THREAD_BATCH_SIZE = 100; // Process 100 threads at a time
    const MESSAGE_PAGE_SIZE = 500;

    while (hasMoreThreads) {
        // The INTERNAL twins: this step runs inside a workflow with no user
        // identity, and the public queries answer an identity-less caller with an
        // empty page — which is how exports shipped with no conversations at all.
        const threads: any = await context.runQuery(internal.agent.threads.listThreadsByUserIdInternal, {
            paginationOpts: { cursor: threadCursor, numItems: THREAD_BATCH_SIZE },
            status: undefined,
            userId,
        });

        // Process current batch of threads
        for (const listed of threads.page) {
            let collected: Omit<(typeof conversations)[number], "guestLinks" | "guestNotes" | "pins" | "snapshots"> | undefined;

            try {
                // A locked chat is listed as its stub (no title, no model, no tags). The export
                // is the owner's own data-access right, not a view into the chat, so it reads the
                // full row and every message, without the proof. The list and every client read stay
                // guarded. Decided in the GDPR open questions (plan note, export section).
                const thread = listed.lockedAt
                    ? await context.runQuery(internal.agent.threads.getThreadInternal, { threadId: listed._id as Id<"threads"> })
                    : listed;

                if (!thread) {
                    continue;
                }

                // Every message, page by page: an Art. 15/20 export has no business
                // truncating a long thread.
                const messages: (typeof conversations)[number]["messages"] = [];
                let messageCursor: string | null = null;
                let hasMoreMessages = true;

                while (hasMoreMessages) {
                    // Annotated: the loop feeds `messageCursor` back into the call, which
                    // otherwise makes the inferred type circular. The ADMITTED reader: no lock check,
                    // because the export is the owner's own data (see the comment above).
                    const result: { continueCursor: string | null; isDone: boolean; page: Parameters<typeof projectMessage>[0][] } = await context.runQuery(
                        internal.agent.messages.listMessagesByThreadIdAdmitted,
                        {
                            order: "asc",
                            paginationOpts: { cursor: messageCursor, numItems: MESSAGE_PAGE_SIZE },
                            threadId: thread._id as Id<"threads">,
                            // A shared thread's masked rows: the owner's own come back with their terms put back, another person's with the label.
                            viewer: userId,
                        },
                    );

                    for (const message of result.page) {
                        messages.push(projectMessage(message));
                    }

                    hasMoreMessages = !result.isDone && result.page.length > 0;
                    messageCursor = result.continueCursor;
                }

                const contextSummaries = await context.runQuery(internal.agent.thread_summaries.listThreadSummariesForExport, {
                    threadId: thread._id as Id<"threads">,
                });

                // A summary of a shared thread is kept masked with its author's terms: the owner's are put back, anyone else's read as the label.
                const ownTerms = contextSummaries.some((row) => row.summary.includes("⟦"))
                    ? await context.runQuery(internal.chat.sensitive_terms_store.getSensitiveTermsQuery, { userId })
                    : undefined;

                collected = {
                    contextSummaries: ownTerms
                        ? contextSummaries.map((row) => {
                              return { ...row, summary: viewText(row.summary, ownTerms) };
                          })
                        : contextSummaries,
                    messages,
                    thread: projectThread(thread, tagNames, collectionNames),
                };
            } catch (error) {
                gdprLogger.error(`Failed to collect messages for thread ${listed._id}:`, error);
            }

            // Outside the catch above: a failed guest-link or guest-note read fails this export step (the workflow retries it), instead of
            // shipping an export that silently lacks the notes of a thread it did collect.
            if (collected) {
                const threadId = listed._id as Id<"threads">;
                const guestLinks = await readAllPages(
                    async (cursor) => await context.runQuery(internal.chat.guest_links.listGuestLinksForExport, { cursor, threadId }),
                );
                // A link goes only once its notes have (`deleteGuestLink`), so a thread with no links has no notes to read.
                const guestNotes =
                    guestLinks.length === 0
                        ? []
                        : await readAllPages(async (cursor) => await context.runQuery(internal.chat.guest_links.listGuestNotesForExport, { cursor, threadId }));

                // The owner's pins, read by the owner's id: a pin someone else made on a shared thread is theirs to export.
                const pins = await readAllPages(
                    async (cursor) => await context.runQuery(internal.chat.pins.functions.listPinsForExport, { cursor, threadId, userId }),
                );

                const archivedRetention = retentionByThread.get(threadId);

                conversations.push({
                    ...collected,
                    ...(archivedRetention && { archivedRetention }),
                    guestLinks,
                    guestNotes,
                    pins,
                    snapshots: snapshotsByThread.get(threadId) ?? [],
                });
            }
        }

        // Check if there are more threads to process
        hasMoreThreads = !threads.isDone;
        threadCursor = threads.continueCursor;

        // Optional: Add progress logging for long exports
        if (hasMoreThreads) {
            gdprLogger.info(`GDPR export progress: Processed ${conversations.length} threads so far...`);
        }
    }

    gdprLogger.info(`GDPR export complete: Collected ${conversations.length} total threads`);

    return conversations;
});

/**
 * The pins the caller made on threads other people shared with them. Such a thread and its pins live on its owner's shard, so the
 * pins are read there, page by page, by the caller's own id. A thread's pins that the caller made nothing on are left out.
 */
export const collectSharedPins = internalAction.input({ userId: v.string() }).action(async ({ args: { userId }, ctx: context }) => {
    const routes = await readAllPages(async (cursor) => await context.runQuery(internal.chat.pins.functions.listSharedPinRoutesForExport, { cursor, userId }));
    const shared: { pins: unknown[]; threadId: string; unreadable?: true }[] = [];

    const seen = new Set<string>();

    for (const route of routes) {
        // A thread is read once, even if two routes name it (a replica can miss the first insert).
        if (seen.has(route.threadId)) {
            continue;
        }

        seen.add(route.threadId);

        let pins: unknown[];

        try {
            pins = await readAllPages(
                async (cursor) =>
                    await callOnShard(
                        internal.chat.pins.functions.listPinsForExport,
                        { cursor, threadId: route.threadId as Id<"threads">, userId },
                        { shardKey: route.ownerId },
                    ),
            );
        } catch (error) {
            // One owner's shard that cannot be read (an unreachable shard, a thread removed mid-read) must not fail the whole export:
            // the thread is listed as unreadable, so the file says its pins were not included rather than dropping them silently.
            gdprLogger.error(`Failed to read shared pins for thread ${route.threadId}:`, error);
            shared.push({ pins: [], threadId: route.threadId, unreadable: true });
            continue;
        }

        if (pins.length > 0) {
            shared.push({ pins, threadId: route.threadId });
        }
    }

    return shared;
});

/**
 * The teammate messages still waiting for an owner's say (`chat/teammate-steering.ts`): `received` were proposed into the user's own
 * replies and read as they are shown them, `sent` are the user's, read from each owner's shard with their terms put back. A delivered
 * one is a message of its chat and a closed one keeps no text, so neither is listed here.
 */
export const collectHeldMessages = internalAction.input({ userId: v.string() }).action(async ({ args: { userId }, ctx: context }) => {
    const received = await readAllPages(async (cursor) => await context.runQuery(internal.chat.teammate_steering.listHeldSteersForExport, { cursor }));
    const routes = await readAllPages(async (cursor) => await context.runQuery(internal.chat.start_claim.listStartClaimRoutesForExport, { cursor, userId }));
    const sent: typeof received = [];
    let unreadableOwners = 0;

    for (const { ownerId, senderId } of routes) {
        try {
            sent.push(
                ...(await readAllPages(
                    async (cursor) =>
                        await callOnShard(internal.chat.teammate_steering.listHeldSteersForExport, { authorId: senderId, cursor }, { shardKey: ownerId }),
                )),
            );
        } catch (error) {
            // As with shared pins: one owner's shard that cannot be read must not fail the whole export, and the file says so.
            gdprLogger.error("Failed to read waiting messages from a chat owner:", error);
            unreadableOwners += 1;
        }
    }

    const ownTerms = sent.some((message) => message.text.includes("⟦"))
        ? await context.runQuery(internal.chat.sensitive_terms_store.getSensitiveTermsQuery, { userId })
        : undefined;

    return {
        received: received.map((message) => {
            return { ...message, text: viewText(message.text) };
        }),
        sent: sent.map((message) => {
            return { ...message, text: viewText(message.text, ownTerms) };
        }),
        ...(unreadableOwners > 0 && { unreadableOwners }),
    };
});

/**
 * Erases the caller's pins on the threads other people own, from each owner's shard, before the routes that find them are removed
 * (`gdpr/workflows/deletion-workflow.ts`). A collaborator's pins are written on the owner's shard, so the caller's own shard holds none.
 *
 * One bounded page of routes per call, within `SWEEP_CALL_BUDGET` shard calls (`gdpr/owner-sweep.ts`). When the budget runs out inside
 * a route, the call returns that route as `resume` with the same page `cursor`, and the next call starts there. A page is only left
 * behind once every route on it is done, so the cursor is always a safe resume point.
 */
export const erasePinsOnOwnerShards = internalAction
    .input({
        cursor: v.union(v.string(), v.null()),
        resume: v.union(v.object({ ownerId: v.string(), threadId: v.string() }), v.null()),
        userId: v.string(),
    })
    .output(
        v.object({
            cursor: v.union(v.string(), v.null()),
            hasMore: v.boolean(),
            owners: v.array(v.string()),
            resume: v.union(v.object({ ownerId: v.string(), threadId: v.string() }), v.null()),
            routes: v.number(),
        }),
    )
    .action(async ({ args: { cursor, resume, userId }, ctx: context }) => {
        const result = await context.runQuery(internal.chat.pins.functions.listSharedPinRoutesForExport, {
            cursor,
            limit: SWEEP_ROUTES_PER_ACTION,
            userId,
        });

        // Resumes at the route it stopped at. A route no longer on the page was removed since (a refused write took it back), so the page
        // is swept from its start: every route on it is idempotent to sweep again.
        const found = resume === null ? -1 : result.page.findIndex((route) => route.threadId === resume.threadId && route.ownerId === resume.ownerId);

        // Each owner shard is fenced before it is swept, and stays fenced until the routes are gone (`releasePinFences`): a pin write of
        // this account on that shard is refused in its own transaction for the whole erasure, so nothing it commits can escape the sweep.
        // The read above is one call of the budget, so the sweep gets the rest.
        const { owners, unfinished } = await sweepRoutePage(
            result.page,
            {
                eraseBatch: async (route) =>
                    await callOnShard(
                        internal.chat.pins.functions.eraseUserPinsOnThread,
                        { threadId: route.threadId as Id<"threads">, userId },
                        { shardKey: route.ownerId },
                    ),
                fence: async (ownerId) => {
                    await callOnShard(internal.lib.account_moves.fencePinsOnShardFor, { userId }, { shardKey: ownerId });
                },
            },
            { budget: SWEEP_CALL_BUDGET - 1, start: Math.max(0, found) },
        );

        if (unfinished !== null) {
            return { cursor, hasMore: true, owners, resume: { ownerId: unfinished.ownerId, threadId: unfinished.threadId }, routes: result.page.length };
        }

        return { cursor: result.continueCursor, hasMore: !result.isDone, owners, resume: null, routes: result.page.length };
    });

/**
 * Erases an account's saved send claims on the shards of the chats it sent into as a collaborator (`chat/start-claim.ts`): a claim sits
 * on the chat owner's shard, tagged with the sender, where only this sweep reaches it. The owners come from the routes the claims' writer
 * recorded; each owner shard is swept and its route dropped, a page of owners per call within `SWEEP_CALL_BUDGET` shard calls.
 */
export const eraseStartClaimsOnOwnerShards = internalAction
    .input({ userId: v.string() })
    .output(v.object({ hasMore: v.boolean() }))
    .action(async ({ args: { userId }, ctx: context }) => {
        // The collaborators' claims on this account's own shard go first, each with its route: a route dropped before its claims would leave
        // the collaborator's later erasure no way to find them. The routes that remain name a shard that is going.
        const owned = await context.runQuery(internal.chat.start_claim.listStartClaimRoutesToOwner, { limit: SWEEP_CLAIM_OWNERS_PER_ACTION, ownerId: userId });
        const calls = {
            dropRoute: async ({ ownerId, senderId }: ClaimRoute) => {
                await context.runMutation(internal.chat.start_claim.dropStartClaimRoute, { ownerId, userId: senderId });
            },
            eraseBatch: async ({ ownerId, senderId }: ClaimRoute) =>
                await callOnShard(internal.chat.start_claim.eraseStartClaimsOfUser, { userId: senderId }, { shardKey: ownerId }),
        };
        const ownedSweep = await sweepClaimOwners(owned, calls, { budget: SWEEP_CALL_BUDGET - 1 });
        const owners = await context.runQuery(internal.chat.start_claim.listStartClaimRoutes, { limit: SWEEP_CLAIM_OWNERS_PER_ACTION, userId });
        const { unfinished } = await sweepClaimOwners(owners, calls, { budget: SWEEP_CALL_BUDGET - 1 - ownedSweep.shardCalls });

        return {
            hasMore:
                ownedSweep.unfinished !== null ||
                owned.length === SWEEP_CLAIM_OWNERS_PER_ACTION ||
                unfinished !== null ||
                owners.length === SWEEP_CLAIM_OWNERS_PER_ACTION,
        };
    });

/**
 * Lifts the erasure's fences on the owner shards (`gdpr/workflows/deletion-workflow.ts`), before the routes are drained: the owners are
 * read from those routes, so a fresh instance could not find them afterwards. A pin write is still refused once lifted, since the erasing
 * marker is live until the erasure ends. The workflow calls it in batches of owners.
 */
export const releasePinFences = internalAction
    .input({ owners: v.array(v.string()), userId: v.string() })
    .output(v.null())
    .action(async ({ args: { owners, userId } }) => {
        for (const ownerId of owners) {
            await callOnShard(internal.lib.account_moves.unfencePinsOnShardFor, { userId }, { shardKey: ownerId });
        }

        return null;
    });

export const collectFiles = internalQuery
    .input({ userId: v.string() })
    .output(
        v.object({
            files: v.array(
                v.object({
                    _id: v.id("files"),
                    createdAt: v.number(),
                    name: v.string(),
                    size: v.number(),
                    tags: v.optional(v.array(v.string())),
                    type: v.string(),
                    updatedAt: v.number(),
                }),
            ),
            folders: v.array(
                v.object({
                    _id: v.id("folders"),
                    createdAt: v.number(),
                    name: v.string(),
                    updatedAt: v.number(),
                }),
            ),
            // Saved site logins (`vault/site-logins.ts`): the site, the username and which teammates may use each; the
            // secret stays out.
            siteLogins: v.array(
                v.object({
                    createdAt: v.number(),
                    label: v.optional(v.string()),
                    signInUrl: v.optional(v.string()),
                    site: v.string(),
                    teammateIds: v.array(v.id("bots")),
                    updatedAt: v.number(),
                    username: v.string(),
                }),
            ),
        }),
    )
    .query(async ({ args: { userId }, ctx: context }) => {
        const files = await context.db
            .query("files")
            .withIndex("by_user_and_folder", (q) => q.eq("userId", userId))
            .collect();

        const folders = await context.db
            .query("folders")
            .withIndex("by_user_and_parent", (q) => q.eq("userId", userId))
            .collect();

        const siteLogins = await context.db
            .query("savedSiteLogins")
            .withIndex("by_userId_origin", (q) => q.eq("userId", userId))
            .collect();

        return {
            files: files.map((f) => {
                return {
                    _id: f._id,
                    createdAt: f.createdAt ?? f._creationTime,
                    name: f.name,
                    size: f.size,
                    tags: f.tags,
                    type: f.type,
                    updatedAt: f.updatedAt ?? f._creationTime,
                };
            }),
            folders: folders.map((f) => {
                return {
                    _id: f._id,
                    createdAt: f.createdAt,
                    name: f.name,
                    updatedAt: f.updatedAt,
                };
            }),
            siteLogins: siteLogins.map((login) => {
                return {
                    createdAt: login.createdAt,
                    label: login.label,
                    signInUrl: login.signInUrl,
                    site: login.origin,
                    teammateIds: login.teammateIds ?? [],
                    updatedAt: login.updatedAt,
                    username: login.username,
                };
            }),
        };
    });

/** Rows of each activity table in the export. Past this the export says so rather than growing without bound. */
const EXPORT_ACTIVITY_CAP = 5000;

/** The export JSON is built whole in memory before it is stored; this is the largest one we will write. */
const MAX_EXPORT_BYTES = 32 * 1024 * 1024;

/** Held back from the file's size limit for the text the suggestion and chat-file splices add after the plugin section is measured. */
const PLUGINS_SPLICE_SLACK_BYTES = 2048;

/** The share of the export trigger run history may take; past it, the oldest runs are left out and marked as cut. */
const TRIGGER_EXPORT_BYTES = 8 * 1024 * 1024;

/** The share of the export the projects' legacy `context` texts may take; past it, a project's is left out and marked. */
const PROJECT_CONTEXT_EXPORT_BYTES = 8 * 1024 * 1024;

/**
 * Sub-agent delegations (their task text and results) and knowledge
 * collections — user data the export used to leave out. The usage rollup is
 * read a page at a time by the export workflow's usage steps and `prepareUsageForExport`, not here.
 */
export const collectActivityForExport = internalQuery
    .input({ userId: v.string() })
    .output(v.object({ knowledgeCollections: v.array(v.any()), subAgentRuns: v.array(v.any()) }))
    .query(async ({ args: { userId }, ctx: context }) => {
        const [subAgentRuns, { page: collections }] = await Promise.all([
            context.db
                .query("subAgentRuns")
                .withIndex("by_user_and_createdAt", (q) => q.eq("userId", userId))
                .take(EXPORT_ACTIVITY_CAP),
            context.db.knowledgeCollections.findMany({ where: { userId } }),
        ]);

        return {
            knowledgeCollections: collections.map((collection) => {
                return {
                    createdAt: collection.createdAt,
                    description: collection.description,
                    id: collection._id,
                    name: collection.name,
                    sharedWithOrganization: collection.organizationId ?? null,
                    updatedAt: collection.updatedAt,
                };
            }),
            subAgentRuns: subAgentRuns.map((run) => {
                return {
                    childThreadId: run.childThreadId,
                    completedAt: run.completedAt,
                    createdAt: run.createdAt,
                    error: run.error,
                    id: run._id,
                    parentThreadId: run.parentThreadId,
                    result: run.result,
                    role: run.role,
                    skillSlug: run.skillSlug,
                    status: run.status,
                    task: run.task,
                };
            }),
        };
    });

export const collectPrompts = internalQuery.input({ userId: v.string() }).query(async ({ args: { userId }, ctx: context }) => {
    // `prompts` / `promptHistory` are `.global()` (D1): ORM facade, no legacy
    // reader. Unlimited `findMany` returns every matching row. Order mirrors the
    // old `by_user_and_favorite` walk and the old full-table scan.
    const { page: prompts } = await context.db.prompts.findMany({
        orderBy: [{ isFavorite: "asc" }, { _creationTime: "asc" }],
        where: { userId },
    });

    // History of the user's prompts only — filtered in the query rather than by
    // scanning every user's history rows.
    const relevantHistory =
        prompts.length === 0
            ? []
            : await context.db.promptHistory
                  .findMany({ orderBy: [{ _creationTime: "asc" }], where: { promptId: { in: prompts.map((p) => p._id) } } })
                  .then((result) => result.page);

    return {
        promptHistory: relevantHistory.map((h) => {
            return {
                _id: h._id,
                changeType: h.changeType,
                content: h.content,
                createdAt: h.createdAt,
                promptId: h.promptId,
                version: h.version,
            };
        }),
        prompts: prompts.map((p) => {
            return {
                _id: p._id,
                content: p.content,
                createdAt: p._creationTime,
                description: p.description,
                isFavorite: p.isFavorite,
                lastUsedAt: p.lastUsedAt,
                name: p.name,
                tags: p.tags,
                updatedAt: p.updatedAt,
                usageCount: p.usageCount,
            };
        }),
    };
});

export const generateExportFile = internalAction
    .input({
        // Coding-agent sessions on paired devices (`acp/gdpr.ts`). Read here, a page at a
        // time, unless a workflow already in flight passes them.
        acpSessions: v.optional(v.any()),
        // Sub-agent runs and knowledge collections (`collectActivityForExport`).
        // Optional for the same in-flight-replay reason as `threadTags`.
        activity: v.optional(v.any()),
        // Bots, their persona and computer settings (`bots/gdpr.ts`). Optional for
        // the same in-flight-replay reason as `threadTags`.
        bots: v.optional(v.any()),
        // The workflow stopped at `BROWSER_EXPORT_PAGES` with history left: the section is marked as cut.
        browserCut: v.optional(v.boolean()),
        // How many browser pages the workflow stored under `browserPrefix` (`browser/export-pages.ts`), read here. Optional for
        // the same in-flight-replay reason as `threadTags`.
        browserPages: v.optional(v.number()),
        browserPrefix: v.optional(v.string()),
        // Coding-agent runs (`coding-agents/gdpr.ts`). Optional for the same
        // in-flight-replay reason as `threadTags`.
        codingAgentRuns: v.optional(v.any()),
        // The workflow stored the suggestions the user wrote under `browserPrefix` (`content-proposals/gdpr.ts`): read here.
        contentProposalsStored: v.optional(v.boolean()),
        conversations: v.any(),
        // Paired devices and their call audit (`devices/gdpr.ts`). Optional for
        // the same in-flight-replay reason as `threadTags`.
        devices: v.optional(v.any()),
        // Eval datasets, cases, runs and results (`evals/gdpr.ts`). Optional for
        // the same in-flight-replay reason as `threadTags`.
        evals: v.optional(v.any()),
        // The owner's Events webhook hosts, subscriptions, deliveries and verifications, without their secrets (`public-api/gdpr.ts`).
        // Optional for the same reason.
        eventWebhooks: v.optional(v.any()),
        files: v.any(),
        // How many grant-revision pages the workflow stored under `browserPrefix` (`agent/export-pages.ts`), every one of them,
        // read here. Optional for the same in-flight-replay reason as `threadTags`: absent is no page.
        grantRevisionPages: v.optional(v.number()),
        // Teammate messages still waiting for an owner (`collectHeldMessages`). Optional for the same in-flight-replay reason.
        heldMessages: v.optional(v.any()),
        // The workflow stored the learned procedures under `browserPrefix` (`skills/gdpr.ts#storeLearnedSkillsExport`): read here.
        learnedSkillsStored: v.optional(v.boolean()),
        // The snapshot links the user made on other people's chats (`collectMadeSnapshots`). Optional for the same in-flight-replay reason.
        madeSnapshots: v.optional(v.any()),
        // The owner's Events log: their run and approval events (`public-api/gdpr.ts`). Optional for the same reason.
        mcpEvents: v.optional(v.any()),
        // Memories (superseded history included) and reflection digests
        // (`memory/gdpr.ts`). Optional for the same in-flight-replay reason as `threadTags`.
        memories: v.optional(v.any()),
        // Notifications and push subscriptions (`notifications/gdpr.ts`). Optional
        // for the same in-flight-replay reason as `threadTags`.
        notifications: v.optional(v.any()),
        // The audit logs of the user's organizations (`collectOrganizationAuditEvents`). Optional for the same in-flight-replay reason.
        organizationAuditEvents: v.optional(v.any()),
        // Pages, their comments and grants (`pages/gdpr.ts`). Optional for the
        // same in-flight-replay reason as `threadTags`.
        pages: v.optional(v.any()),
        profile: v.any(),
        // The sharing history the user is part of (`collectSharingHistory`). Optional for the same in-flight-replay reason.
        // The workflow stored the team notes the user wrote under `browserPrefix` (`project-notes/export.ts#storeProjectNotesExport`): read here.
        projectNotesStored: v.optional(v.boolean()),
        prompts: v.any(),
        // The findings of the user's review guides and the pull requests they put back in the queue (`source-control/gdpr.ts`). Optional for the same in-flight-replay reason.
        pullRequestFindings: v.optional(v.any()),
        // AI guides of pull requests (`source-control/gdpr.ts`). Optional for the same in-flight-replay reason.
        pullRequestGuides: v.optional(v.any()),
        // The links between threads and pull requests (`source-control/gdpr.ts`). Optional for the same reason.
        pullRequestThreads: v.optional(v.any()),
        // The sections of the person's own small tables the workflow stored under `browserPrefix` (`gdpr/records-export.ts`), read here.
        // Optional so a step queued with an earlier signature still validates: absent is no section.
        recordSections: v.optional(v.array(v.string())),
        // `requestId` is new. Lunora's `storage.store` takes the object key, and
        // keying the export by its request id makes the blob traceable back to the
        // row that produced it — otherwise a stray object in the bucket is
        // unattributable, which is a poor property for a GDPR artefact.
        requestId: v.id("gdprRequests"),
        // Review drafts on pull requests (`source-control/gdpr.ts`). Optional for
        // the same in-flight-replay reason as `threadTags`.
        reviewDrafts: v.optional(v.any()),
        reviewQueueSkips: v.optional(v.any()),
        // The outbound run webhook's URL and switch, never its secret (`run-webhooks/gdpr.ts`). Optional for the same reason.
        runWebhooks: v.optional(v.any()),
        settings: v.any(),
        // The pins the caller made on threads shared with them, read from each owner's shard (`collectSharedPins`). Optional for
        // the same in-flight-replay reason as `threadTags`.
        sharedThreadPins: v.optional(v.any()),
        sharingHistory: v.optional(v.any()),
        // The places the user holds in their cap of snapshot links (`collectSnapshotPlaces`). Optional for the same reason.
        snapshotPlaces: v.optional(v.any()),
        // The user's connected Git servers (`source-control/gdpr.ts`). Optional for the same in-flight-replay reason.
        sourceControlConnections: v.optional(v.any()),
        // Goals and tasks with their run history (`tasks/gdpr.ts`). Optional for
        // the same in-flight-replay reason as `threadTags`.
        tasks: v.optional(v.any()),
        // How many suggestion pages the workflow stored under `browserPrefix` (`tasks/export-pages.ts`), read here, and whether the
        // history went on past its page cap. Optional so a step queued with an earlier signature still validates: absent is no page.
        taskSuggestionPages: v.optional(v.number()),
        taskSuggestionsCut: v.optional(v.boolean()),
        // The person's collections (`chat/collections/`). Optional for the same in-flight-replay reason as `threadTags`.
        threadCollections: v.optional(v.any()),
        // The workflow stored the issues pasted into the user's chats under `browserPrefix` (`source-control/gdpr.ts`): read here.
        threadIssueLinksStored: v.optional(v.boolean()),
        // Optional so an export workflow already in flight when this shipped
        // still replays against the new signature.
        threadTags: v.optional(v.any()),
        // The usage JSON `prepareUsageForExport` stored (its object key). Absent for an export that started before the usage
        // pieces existed, whose usage came in `activity`.
        usageKey: v.optional(v.string()),
        userEmail: v.string(),
        userId: v.string(),
        // The files marked viewed where the host keeps no marks (`source-control/gdpr.ts`). Optional for the same in-flight-replay reason.
        viewedFileMarks: v.optional(v.any()),
        // The user's watched repositories (`source-control/gdpr.ts`). Optional for the same in-flight-replay reason.
        watchedRepositories: v.optional(v.any()),
        // The workflow stored the runs of the user's workflows under `browserPrefix` (`workflow/export.ts`): read here.
        workflowsStored: v.optional(v.boolean()),
    })
    .action(async ({ args, ctx: context }) => {
        const activity = args.activity as { knowledgeCollections?: unknown[]; subAgentRuns?: unknown[]; usageDaily?: unknown[] } | undefined;
        // The usage JSON, already read and checked by `prepareUsageForExport` in its own action: the usage rows and the organization ledger.
        // It is spliced into the file as text, so this action does not read it against its own budget.
        const usageJson =
            args.usageKey === undefined
                ? undefined
                : await readStoredText(context.storage, args.usageKey, {
                      maxBytes: USAGE_EXPORT_BYTES + ORGANIZATION_REPLY_EXPORT_BYTES + USAGE_OBJECT_WRAPPER_BYTES,
                  });
        // Read here, a page per query, so no workflow step result or action argument carries the history.
        const acpSessions =
            args.acpSessions ??
            (await collectAcpSessionPages(
                async (cursor) => await context.runQuery(internal.acp.gdpr.collectAcpSessionsForExport, { cursor, userId: args.userId }),
                MAX_EXPORT_BYTES,
            ));
        // The gateway token ledger of host sessions (`acp/gdpr.ts`), read once beside them and counted against the same read budget.
        const acpGatewayTokens = await context.runQuery(internal.acp.gdpr.collectGatewayTokensForExport, { userId: args.userId });
        const readBytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).byteLength;

        // The plugin installs and links (`plugins/gdpr.ts`), read here a page per query so no workflow step result carries them, within
        // what the ACP sessions left of the read budget; past it the section is marked as cut, as the neighbours' are.
        let plugins: { installs: unknown[]; items: unknown[]; slots: unknown[]; truncated: boolean } = {
            installs: [],
            items: [],
            slots: [],
            truncated: false,
        };
        const pluginsBudget = pluginsReadBudget(readBytes(acpSessions) + readBytes(acpGatewayTokens));
        let pluginReadBytes = 0;

        for (let cursor: string | undefined; ;) {
            if (pluginReadBytes >= pluginsBudget) {
                // Cut only when a row is left: a budget used up exactly (or none at all) over an end that was reached is not a cut.
                const left: { hasMore?: boolean } = await context.runQuery(internal.plugins.gdpr.collectPluginsForExport, {
                    cursor,
                    peek: true,
                    userId: args.userId,
                });

                plugins.truncated = left.hasMore === true;
                break;
            }

            const page: { continueCursor?: string; installs: unknown[]; items: unknown[]; readBytes: number; slots: unknown[] } = await context.runQuery(
                internal.plugins.gdpr.collectPluginsForExport,
                { cursor, userId: args.userId },
            );

            plugins.installs.push(...page.installs);
            plugins.items.push(...page.items);
            plugins.slots.push(...page.slots);
            pluginReadBytes += page.readBytes;

            if (page.continueCursor === undefined) {
                break;
            }

            cursor = page.continueCursor;
        }

        // A link whose install was not listed (a merge moved it between the reads) is not exported.
        plugins = dropLinksOfUnlistedInstalls(plugins);

        // The project repositories share the action's read budget with the ACP sessions and the plugin rows. Their rows cannot be cut
        // short, so a set too large for what is left fails with PAYLOAD_TOO_LARGE (a floor keeps a small set exportable even past
        // the ACP sessions); their projects' details past the budget are marked as left out. The trigger history, which
        // is cut oldest first, reads only from what is left after both.
        const earlierReadBytes = readBytes(acpSessions) + readBytes(acpGatewayTokens) + pluginReadBytes;
        // The user's repository rows with their projects' details (`projects/gdpr.ts`), read here a page per query.
        const repositories = await collectAllRepositories(
            async (cursor) => await context.runQuery(internal.projects.gdpr.collectProjectRepositoriesForExport, { cursor, userId: args.userId }),
            async (projectIds) =>
                await context.runQuery(internal.projects.gdpr.collectProjectDetailsForExport, {
                    projectIds: projectIds as Id<"projects">[],
                    userId: args.userId,
                }),
            repositoriesReadBudget(earlierReadBytes),
            // The rows have a floor, the details none: past what the ACP sessions left they are marked as left out.
            projectDetailsReadBudget(earlierReadBytes),
        );
        const projectRepositories = { projectRepositories: repositories.projectRepositories };
        // What the user sent through "Send feedback", read here a page per query within what the sections above left.
        const feedback = await collectAllFeedback(
            async (cursor) => await context.runQuery(internal.feedback.gdpr.collectFeedbackForExport, { cursor, userId: args.userId }),
            feedbackReadBudget(earlierReadBytes + repositories.readBytes),
        );
        // Every project the user owns, the ones without a repository too: an owner's computer and folder are their data.
        // It shares the read budget left after the repositories and the feedback; no floor, so past it a project loses its details (marked) and is never left out.
        const ownedProjects = await collectAllOwnedProjects(
            async (cursor) => await context.runQuery(internal.projects.gdpr.collectOwnedProjectsForExport, { cursor, userId: args.userId }),
            projectDetailsReadBudget(earlierReadBytes + repositories.readBytes + feedback.readBytes),
        );
        // The user's follow states, a page per query within what the sections above left; past it marked as cut.
        const threadFollows = await collectAllThreadFollows(
            async (cursor) => await context.runQuery(internal.chat.follows.functions.collectThreadFollowsForExport, { cursor, userId: args.userId }),
            threadFollowsReadBudget(earlierReadBytes + repositories.readBytes + feedback.readBytes + ownedProjects.readBytes),
        );
        // The chats the user shared with an organization, as the follows: a page per query, marked as cut past the budget.
        const orgSharesBudget = orgSharesReadBudget(
            earlierReadBytes + repositories.readBytes + feedback.readBytes + ownedProjects.readBytes + threadFollows.readBytes,
        );
        let orgSharesRead = 0;
        const orgShares = await collectAllThreadFollows(async (cursor) => {
            // Each page is told what is left of the section's budget and stops at it, so one page never reads more than the section may.
            const page = await context.runQuery(internal.agent.gdpr.collectOrgSharesForExport, {
                cursor,
                maxBytes: Math.max(0, orgSharesBudget - orgSharesRead),
                userId: args.userId,
            });

            orgSharesRead += page.readBytes;

            return { continueCursor: page.continueCursor, follows: page.shares, readBytes: page.readBytes };
        }, orgSharesBudget);
        // The cards kept for the lists of those shared chats (`agent/share-card.ts`), the same way, within what is left.
        const shareCards = await collectAllThreadFollows(
            async (cursor) => {
                const page = await context.runQuery(internal.agent.gdpr.collectShareCardsForExport, { cursor, userId: args.userId });

                return { continueCursor: page.continueCursor, follows: page.cards, readBytes: page.readBytes };
            },
            shareCardsReadBudget(
                earlierReadBytes + repositories.readBytes + feedback.readBytes + ownedProjects.readBytes + threadFollows.readBytes + orgShares.readBytes,
            ),
        );
        const followAndShareReadBytes = threadFollows.readBytes + orgShares.readBytes + shareCards.readBytes;
        // The projects read for their details count too: a row is read whole, however little of it is exported.
        const triggerReadBytes = triggerReadBudget(
            earlierReadBytes + repositories.readBytes + feedback.readBytes + ownedProjects.readBytes + followAndShareReadBytes,
        );
        // Triggers with their settings and their newest runs, read here within a byte budget (`triggers/gdpr.ts`).
        const triggers = await collectAllTriggers(
            async (cursor) => await context.runQuery(internal.triggers.gdpr.collectTriggersForExport, { cursor, userId: args.userId }),
            async (triggerId, cursor) =>
                await context.runQuery(internal.triggers.gdpr.collectTriggerRunsForExport, {
                    cursor,
                    triggerId: triggerId as Id<"triggers">,
                    userId: args.userId,
                }),
            TRIGGER_EXPORT_BYTES,
            triggerReadBytes,
        );
        // The projects' rule files, read last within what everything above leaves, counting what the triggers actually read.
        const ownedWithRules = await attachProjectRuleFiles(
            // Each is an object `collectOwnedProjectsForExport` returned.
            ownedProjects.projects as object[],
            ownedProjects.contexts,
            async (projectIds) =>
                await context.runQuery(internal.projects.gdpr.collectProjectRuleFilesForExport, {
                    // The ids of the owned projects' pages; the query re-checks each is still this user's before reading its rules.
                    projectIds: projectIds as Id<"projects">[],
                    userId: args.userId,
                }),
            projectDetailsReadBudget(
                earlierReadBytes + repositories.readBytes + feedback.readBytes + ownedProjects.readBytes + followAndShareReadBytes + triggers.readBytes,
            ),
            PROJECT_CONTEXT_EXPORT_BYTES,
        );
        // The browser pages, read from their objects, so neither this action's arguments nor its read budget carry them.
        // Held to its share of the file: past it the section is cut and says so, and the rest of the export is written.
        const { browserCut, browserPages, browserPrefix } = args;
        const grantRevisionPages = args.grantRevisionPages ?? 0;

        // The revisions of the grants the user held, every page the workflow stored under the run's prefix (`agent/export-pages.ts`),
        // read from their objects: none is cut, and neither this action's arguments nor its read budget carry them.
        // A count of pages with nowhere to read them from fails the export rather than writing it without them.
        if (browserPrefix === undefined && grantRevisionPages > 0) {
            throw new Error("The grant revisions' pages were stored without a prefix to read them from");
        }

        const grantRevisions =
            browserPrefix === undefined
                ? { revisions: [] }
                : await readAllGrantRevisionPages(
                      async (page) => await readStoredText(context.storage, grantRevisionsExportPageKey(browserPrefix, page), { maxBytes: MAX_EXPORT_BYTES }),
                      grantRevisionPages,
                  );

        // The learned procedures, from the object the workflow stored (`skills/gdpr.ts`), never through this action's arguments.
        if (args.learnedSkillsStored === true && browserPrefix === undefined) {
            throw new Error("The learned procedures were stored without a prefix to read them from");
        }

        if (args.contentProposalsStored === true && browserPrefix === undefined) {
            throw new Error("The suggestions were stored without a prefix to read them from");
        }

        const contentSuggestions =
            args.contentProposalsStored === true && browserPrefix !== undefined
                ? (JSON.parse(await readStoredText(context.storage, contentProposalsExportKey(browserPrefix), { maxBytes: MAX_EXPORT_BYTES })) as unknown[])
                : [];

        const learnedSkills =
            args.learnedSkillsStored === true && browserPrefix !== undefined
                ? (JSON.parse(await readStoredText(context.storage, learnedSkillsExportKey(browserPrefix), { maxBytes: MAX_EXPORT_BYTES })) as unknown[])
                : [];

        // The team notes the user wrote, from the object the workflow stored, never through this action's arguments.
        if (args.projectNotesStored === true && browserPrefix === undefined) {
            throw new Error("The team notes were stored without a prefix to read them from");
        }

        const projectNotes =
            args.projectNotesStored === true && browserPrefix !== undefined
                ? (JSON.parse(await readStoredText(context.storage, projectNotesExportKey(browserPrefix), { maxBytes: MAX_EXPORT_BYTES })) as unknown[])
                : [];

        // The runs of the user's workflows, from the object the export stored.
        if (args.workflowsStored === true && browserPrefix === undefined) {
            throw new Error("The workflow runs were stored without a prefix to read them from");
        }

        const workflows =
            args.workflowsStored === true && browserPrefix !== undefined
                ? (JSON.parse(await readStoredText(context.storage, workflowsExportKey(browserPrefix), { maxBytes: MAX_EXPORT_BYTES })) as WorkflowsExport)
                : EMPTY_WORKFLOWS_EXPORT;

        // The issues pasted into the user's chats, from the object the workflow stored, never through this action's arguments.
        if (args.threadIssueLinksStored === true && browserPrefix === undefined) {
            throw new Error("The issue links were stored without a prefix to read them from");
        }

        const threadIssueLinks =
            args.threadIssueLinksStored === true && browserPrefix !== undefined
                ? (JSON.parse(await readStoredText(context.storage, issueLinksExportKey(browserPrefix), { maxBytes: MAX_EXPORT_BYTES })) as unknown[])
                : [];

        // The person's own small tables, each from the object the workflow stored, never through this action's arguments. A name this
        // build does not know is an export from another one: it is left out, not guessed at.
        const recordSections = (args.recordSections ?? []).filter((name): name is RecordSection => isRecordSection(name));

        if (recordSections.length > 0 && browserPrefix === undefined) {
            throw new Error("The records were stored without a prefix to read them from");
        }

        const recordsRead: Partial<Record<RecordSection, StoredRecords>> = {};

        for (const section of recordSections) {
            if (browserPrefix !== undefined) {
                recordsRead[section] = JSON.parse(
                    await readStoredText(context.storage, recordsExportKey(browserPrefix, section), { maxBytes: MAX_EXPORT_BYTES }),
                ) as StoredRecords;
            }
        }

        const taskSuggestionPages = args.taskSuggestionPages ?? 0;

        // The task suggestions, every page the workflow stored under the run's prefix (`tasks/export-pages.ts`), read from their objects.
        // A count of pages with nowhere to read them from fails the export rather than writing it without them.
        if (browserPrefix === undefined && taskSuggestionPages > 0) {
            throw new Error("The task suggestions' pages were stored without a prefix to read them from");
        }

        const browser =
            browserPrefix === undefined || browserPages === undefined
                ? { actions: [], extensions: [], humanChecks: [], sessions: [] }
                : await readAllBrowserPages(
                      async (page) => await readStoredText(context.storage, browserExportPageKey(browserPrefix, page), { maxBytes: MAX_EXPORT_BYTES }),
                      browserPages,
                      BROWSER_EXPORT_BYTES,
                      browserCut === true,
                  );
        // The user's chat files (uploads and generated images), metadata only: the files behind their grants and the files their messages
        // name (`agent/export-pages.ts`), read here a page per query, as the sections above are. The walks and the metadata reads share
        // one budget of bytes and queries, what every section above left of the action's read budget (`read-budget.ts`); past it the
        // section is cut and flagged. The grants' metadata is read before the message walk, so a long history cannot leave them out.
        const chatFileRead = await collectAllChatFileMetadata(
            async (meter) =>
                await walkIds(
                    async (cursor) => await context.runQuery(internal.agent.gdpr.collectGrantedChatFileIdsForExport, { cursor, userId: args.userId }),
                    meter,
                ),
            async (meter) =>
                await collectAllMessageFileIds(
                    async (cursor) => await context.runQuery(internal.agent.gdpr.collectThreadIdsForExport, { cursor, userId: args.userId }),
                    async (threadId, cursor) =>
                        await context.runQuery(internal.agent.gdpr.collectMessageFileIdsForExport, { cursor, threadId: threadId as Id<"threads"> }),
                    meter,
                ),
            // A file with no metadata row (stored before it was written) is repaired here, from its file row (`agent/gdpr.ts`).
            async (fileIds, bytesLeft, queriesLeft) =>
                await readChunkMetadata(
                    fileIds,
                    bytesLeft,
                    queriesLeft,
                    async (ids) => await context.runQuery(internal.agent.gdpr.chatFileMetadataForExport, { fileIds: ids as Id<"chatFiles">[] }),
                    // One file per repair mutation (`readChunkMetadata`): each reads its file row whole.
                    async (id) => await context.runMutation(internal.agent.gdpr.repairChatFileMetadataForExport, { fileIds: [id as Id<"chatFiles">] }),
                ),
            CHAT_FILE_METADATA_CHUNK,
            chatFileMeter(
                chatFilesReadBudget(
                    earlierReadBytes +
                        repositories.readBytes +
                        feedback.readBytes +
                        ownedProjects.readBytes +
                        followAndShareReadBytes +
                        triggers.readBytes +
                        ownedWithRules.readBytes,
                ),
            ),
        );
        const exportData = {
            acpGatewayTokens,
            acpSessions,
            bots: args.bots ?? { bots: [] },
            browser,
            codingAgentRuns: args.codingAgentRuns ?? [],
            contentSuggestions,
            conversations: args.conversations,
            dataSubject: {
                email: args.userEmail,
                id: args.userId,
            },
            devices: args.devices ?? { calls: [], devices: [] },
            evals: args.evals ?? { datasets: [] },
            eventWebhooks: args.eventWebhooks ?? {
                deliveries: [],
                deliveriesTruncated: false,
                hosts: [],
                subscriptions: [],
                verifications: [],
                verificationsTruncated: false,
            },
            exportDate: new Date().toISOString(),
            exportVersion: "1.0",
            feedback: feedback.section,
            files: args.files,
            grantRevisions,
            heldMessages: args.heldMessages ?? { received: [], sent: [] },
            knowledgeCollections: activity?.knowledgeCollections ?? [],
            learnedSkills,
            madeSnapshots: args.madeSnapshots ?? [],
            mcpEvents: args.mcpEvents ?? { events: [] },
            memories: args.memories ?? { digests: [], memories: [] },
            notifications: args.notifications ?? { notifications: [], pushSubscriptions: [] },
            organizationAuditEvents: args.organizationAuditEvents ?? [],
            orgShares: { shares: orgShares.section.follows, truncated: orgShares.section.truncated },
            pages: args.pages ?? { comments: [], favorites: [], grants: [], pages: [] },
            plugins,
            profile: args.profile,
            projectNotes,
            projectRepositories,
            projects: ownedWithRules.projects,
            prompts: args.prompts,
            pullRequestGuides: args.pullRequestGuides ?? { guides: [] },
            pullRequestThreads: args.pullRequestThreads ?? { links: [] },
            // The person's own small tables, held to what the rest of the file leaves just below.
            records: {} as Partial<Record<RecordSection, StoredRecords>>,
            reviewDrafts: args.reviewDrafts ?? { drafts: [] },
            runWebhooks: args.runWebhooks ?? { runWebhooks: [] },
            settings: args.settings,
            shareCards: { cards: shareCards.section.follows, truncated: shareCards.section.truncated },
            sharedThreadPins: args.sharedThreadPins ?? [],
            sharingHistory: args.sharingHistory ?? [],
            snapshotPlaces: args.snapshotPlaces ?? [],
            sourceControlConnections: args.sourceControlConnections ?? { connections: [] },
            subAgentRuns: activity?.subAgentRuns ?? [],
            // The suggestion history is added below, once what the rest of the file leaves for it is known.
            tasks: args.tasks ?? { goals: [], tasks: [] },
            threadCollections: args.threadCollections ?? [],
            threadFollows: threadFollows.section,
            threadIssueLinks,
            threadTags: args.threadTags ?? [],
            triggers: { triggers: triggers.triggers },
            // An export from before the usage pieces existed carries its rows in `activity`, and no ledger; otherwise the usage JSON is spliced
            // in below, with the ledger.
            ...(usageJson === undefined && { organizationReplies: [], organizationRepliesCut: false, usageDaily: activity?.usageDaily ?? [] }),
            // A usage JSON stored before the ledger was in it holds the rows alone: the ledger is then empty, and nothing was cut.
            ...(usageJson?.startsWith("[") && { organizationReplies: [], organizationRepliesCut: false }),
            pullRequestFindings: args.pullRequestFindings ?? { pullRequests: [] },
            reviewQueueSkips: args.reviewQueueSkips ?? { skips: [] },
            viewedFileMarks: args.viewedFileMarks ?? { pullRequests: [] },
            watchedRepositories: args.watchedRepositories ?? { watched: [] },
            workflows: EMPTY_WORKFLOWS_EXPORT,
        };

        const usageBytes = usageJson === undefined ? 0 : textBytes(usageJson);

        // The records take their share first, before the workflow runs, the plugin rows and the suggestions: each section is cut at its own
        // bytes and says so, and all of them stay under what the rest of the file leaves.
        exportData.records = capRecordsToFile(
            recordsRead,
            MAX_EXPORT_BYTES - textBytes(JSON.stringify(exportData, null, 2)) - usageBytes - PLUGINS_SPLICE_SLACK_BYTES,
        );

        // The workflow runs take what the other sections leave, the plugin rows' own included: a long history is cut, never the export.
        exportData.workflows = capWorkflowsToFile(
            workflows,
            MAX_EXPORT_BYTES - textBytes(JSON.stringify(exportData, null, 2)) - usageBytes - PLUGINS_SPLICE_SLACK_BYTES,
        );

        // The plugin rows take what the other sections leave under the file's size limit (usage JSON included), before the suggestions and the
        // chat files do: past it they are cut and the section says so, so the file is still written.
        const withoutPlugins =
            textBytes(JSON.stringify({ ...exportData, plugins: { installs: [], items: [], slots: [], truncated: true } }, null, 2)) + usageBytes;

        exportData.plugins = capPluginsToFile(plugins, MAX_EXPORT_BYTES - withoutPlugins - PLUGINS_SPLICE_SLACK_BYTES);
        // The task suggestions, every page the workflow stored under the run's prefix (`tasks/export-pages.ts`), read from their objects.
        // They take what every section above leaves under the file's size limit (usage JSON included), up to their own share: past it the
        // history is cut and flagged (`taskSuggestionsCut`: the rows after the last page kept, accepted ones first, are left out) and the export is
        // still written. The chat-file section below takes what is left after them.
        const suggestions =
            browserPrefix === undefined
                ? { cut: false, taskSuggestions: [] }
                : await readAllTaskSuggestionPages(
                      async (page) => await readStoredText(context.storage, taskSuggestionsExportPageKey(browserPrefix, page), { maxBytes: MAX_EXPORT_BYTES }),
                      taskSuggestionPages,
                      taskSuggestionsSectionBudget(textBytes(JSON.stringify(exportData, null, 2)) + usageBytes, MAX_EXPORT_BYTES),
                      args.taskSuggestionsCut === true,
                  );

        // The rest of the export, serialized without the chat-file section. The section takes what the rest leaves under the file's size
        // limit (usage JSON included, as it is spliced in), so the file is never written past it: a large history is cut and flagged.
        const rest = JSON.stringify(
            { ...exportData, tasks: { ...exportData.tasks, taskSuggestions: suggestions.taskSuggestions, taskSuggestionsCut: suggestions.cut } },
            null,
            2,
        );
        const restBytes = textBytes(rest) + usageBytes;
        const chatFileCapped = capChatFiles(chatFileRead.rows, chatFileSectionBudget(restBytes, MAX_EXPORT_BYTES));
        // Cut by the byte cap, by the file's size limit or by the read budget: each way the section says so.
        const chatFiles = { files: chatFileCapped.files, truncated: chatFileCapped.truncated || chatFileRead.truncated };
        const head = withChatFiles(rest, chatFiles);
        // The usage JSON is written as the file's last keys rather than parsed and serialized again.
        const jsonString = usageJson === undefined ? head : spliceUsageJson(head, usageJson);
        const blob = new Blob([jsonString], { type: "application/json" });

        // Lunora's `store(key, body, options?)` takes the key; a store that mints
        // its own key would leave the object unattributable. Keyed by request id, which is unique per export and makes the
        // object traceable back to the row that produced it — a stray blob in the
        // bucket is otherwise unattributable.
        const key = `gdpr-exports/${args.requestId}.json`;

        // The export is built in memory, so cap it: a user with an extreme history
        // fails here with a clear error instead of exhausting the Worker's memory.
        await withDependency("file storage", () =>
            context.storage.store(key, blob, {
                allowedContentTypes: ["application/json"],
                contentType: "application/json",
                maxSize: MAX_EXPORT_BYTES,
            }),
        );

        return key;
    });

/**
 * The user's usage history for the export, read from the run's pieces and stored as a JSON array (`usage-export-steps.ts`).
 * It has its own action so that its reads use their own read budget, apart from the coding-agent sessions' read. A membership
 * revoked since a title was read is checked here, from the primary, before the title is named.
 */
export const prepareUsageForExport = internalAction
    .input({ pass: v.number(), requestId: v.string(), userId: v.string() })
    // `null` when the usage is larger than its share of the file. The size check runs here, where the error is raised, and
    // the result crosses the action boundary as a value, not as a thrown error that loses its class.
    .output(v.union(v.string(), v.null()))
    .action(async ({ args: { pass, requestId, userId }, ctx: context }) => {
        const text = await buildUsageJson(
            async (kind, cursor) =>
                (await context.runQuery(internal.usage.gdpr.readUsageExportPieces, { cursor, kind, pass, requestId, userId })) as {
                    cursor: string | null;
                    payloads: string[];
                },
            async (organizationIds) => (await context.runQuery(internal.usage.activity.stillMemberOf, { organizationIds, userId })) as string[],
        );

        if (text === null) {
            return null;
        }

        // The organization ledger, read here in this action's own read budget, a page at a time on the member's shard: its newest rows that fit
        // the budget (`organizationRepliesCut` says whether older ones were left out). It is stored in the usage object, so its record, its
        // confirmation and its purge are the usage object's.
        const ledger = await collectOrganizationReplyPages(
            async (cursor) => await callOnShard(internal.usage.organization.collectOrganizationRepliesForExport, { cursor, userId }, { shardKey: userId }),
            ORGANIZATION_REPLY_EXPORT_BYTES,
        );

        const key = usageObjectKey(requestId);
        const blob = new Blob([`{"usageDaily":${text},"organizationReplies":${JSON.stringify(ledger.rows)},"organizationRepliesCut":${String(ledger.cut)}}`], {
            type: "application/json",
        });

        // Recorded before the object is written, so a run that dies after this is found by the sweep (`usage/gdpr.ts`).
        await context.runMutation(internal.usage.gdpr.recordUsageFile, { key, requestId, userId });

        await withDependency("file storage", () =>
            context.storage.store(key, blob, {
                allowedContentTypes: ["application/json"],
                contentType: "application/json",
                maxSize: MAX_EXPORT_BYTES,
            }),
        );

        // Confirmed after the write: if the record was purged, or a deletion has begun, the object is removed here, so nothing
        // the erasure has already passed over is left behind.
        const kept = await context.runQuery(internal.usage.gdpr.confirmUsageFile, { key, requestId, userId });

        if (!kept) {
            // The record was released, or a deletion began, after the object was written. The record names the object again until
            // its removal is confirmed, so a failed delete leaves the sweep something to find (`usage/gdpr.ts`).
            const runId = await context.runMutation(internal.usage.gdpr.keepUsageFileRecord, { key, requestId, userId });

            await context.storage.delete(key);
            await context.runMutation(internal.usage.gdpr.releaseUsageKey, { runId });
            throw new LunoraError("CONFLICT", "Account deletion is underway; the usage export stops");
        }

        return key;
    });

/**
 * Removes a run's usage JSON object. A missing object is not an error, so the export can call this on every terminal path,
 * including one whose usage step never wrote the object. A failed delete throws: the workflow's step is then retried, and
 * the record that names the object stays until it is gone.
 */
export const deleteUsageJson = internalAction
    .input({ key: v.string() })
    .output(v.null())
    .action(async ({ args: { key }, ctx: context }) => {
        if (await context.storage.getMetadata(key)) {
            await context.storage.delete(key);
        }

        return null;
    });

export const sendExportReadyEmail = internalAction
    .input({
        requestId: v.id("gdprRequests"),
        userEmail: v.string(),
    })
    .output(v.null())
    .action(async ({ args: { requestId, userEmail }, ctx: context }) => {
        const request = await context.runQuery(internal.gdpr.functions.getRequestById, { requestId });

        if (!request || !request.storageId) {
            throw new LunoraError("NOT_FOUND", "Export request not found or storage ID missing");
        }

        // Link to the app, never to storage: the privacy page's Download button signs a fresh short-lived URL.
        const downloadUrl = `${SITE_URL.replace(TRAILING_SLASH, "")}/dashboard/settings/privacy`;

        const { default: DataExportReadyEmail, subject } = await import("../email/templates/data-export-ready");
        // The person's stored language, read on their own shard (the action runs on it).
        const locale = (await context.runQuery(internal.email.language.appLanguageOf, { userId: request.userId })) ?? DEFAULT_EMAIL_LOCALE;

        await withDependency("mail", () =>
            queueEmail({
                react: DataExportReadyEmail({ downloadUrl, expiresAt: request.expiresAt || undefined, locale }),
                subject: subject(locale),
                to: userEmail,
            }),
        );

        // Declared `.output(v.null())`; return it rather than falling off the
        // end, which yields `undefined` and does not match the contract.
        return null;
    });
