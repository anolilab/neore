/**
 * Row-level security policies — defence in depth UNDER each procedure's own
 * authorization check, never instead of it (`docs/security/authz-matrix.md`).
 *
 * Applied by every client-reachable builder in `lib/crpc.ts`
 * (`.use(withRlsScope(...)).use(rls(POLICIES))`). Internal functions, the
 * scheduler, the jobs queue, crons and workflows are built without it: they are
 * system code and see every row.
 *
 * The contract a policy expresses is "is this caller connected to this row at
 * all" — owner, or a thread/page/org the request proved it may reach
 * (`./scope.ts`). WHICH permission a grant carries (read vs. write vs. admin,
 * comment vs. edit) stays the procedure's job; RLS refuses the stranger.
 *
 * Three rules of the middleware shape every entry below:
 *
 * - A table with ANY policy denies every write operation it has no policy for,
 *   so each table declares all four (`read`, `insert`, `update`, `delete`).
 * - `update` is checked against the row before AND after the patch: a patch
 *   cannot move a row to another owner.
 * - Tables not listed are unrestricted (the schema is not `.rls("required")`).
 *   Each one is in {@link UNPOLICED_TABLES} with the reason.
 */
import { definePolicies, definePolicy, rls } from "lunorash/server";
import type { Middleware, Policy } from "lunorash/server";

import type { RlsScope } from "./scope";
import { isOrganizationAdmin, pageLevelAtLeast, threadLevelAtLeast } from "./scope";

interface PolicyCtx {
    rlsScope?: RlsScope;
}

type Row = Record<string, unknown> | undefined;
type Decision = boolean | Record<string, unknown>;

/** No scope means the middleware chain is misassembled — fail closed. */
const scopeFrom = (ctx: PolicyCtx): RlsScope | null => ctx.rlsScope ?? null;

interface TableRules {
    delete: (scope: RlsScope, row: Record<string, unknown>) => boolean;
    insert: (scope: RlsScope, row: Record<string, unknown>) => boolean;
    /** Read predicate for a signed-in caller (`userId` never null here). */
    read: (scope: RlsScope, userId: string) => Decision;
    /** Anonymous read (public share views); deny when omitted. */
    readAnonymous?: (scope: RlsScope) => Decision;
    update: (scope: RlsScope, row: Record<string, unknown>) => boolean;
}

const policiesFor = (table: string, rules: TableRules): Policy<PolicyCtx>[] => {
    const write =
        (check: (scope: RlsScope, row: Record<string, unknown>) => boolean) =>
        ({ ctx, row }: { ctx: PolicyCtx; row?: Row }): boolean => {
            const scope = scopeFrom(ctx);

            if (!scope) {
                return false;
            }

            if (scope.admin) {
                return true;
            }

            return row !== undefined && check(scope, row);
        };

    return [
        definePolicy<PolicyCtx>({
            on: "read",
            table,
            when: ({ ctx }) => {
                const scope = scopeFrom(ctx);

                if (!scope) {
                    return false;
                }

                if (scope.admin) {
                    return true;
                }

                if (scope.userId === null) {
                    return rules.readAnonymous ? rules.readAnonymous(scope) : false;
                }

                return rules.read(scope, scope.userId);
            },
        }),
        definePolicy<PolicyCtx>({ on: "insert", table, when: write(rules.insert) }),
        definePolicy<PolicyCtx>({ on: "update", table, when: write(rules.update) }),
        definePolicy<PolicyCtx>({ on: "delete", table, when: write(rules.delete) }),
    ];
};

const ownsRow = (scope: RlsScope, row: Record<string, unknown>, column = "userId"): boolean => scope.userId !== null && row[column] === scope.userId;

// ─── Rule families ───────────────────────────────────────────────────────────

/** The caller's own rows, nothing else. */
const owner = (column = "userId"): TableRules => {
    return {
        delete: (scope, row) => ownsRow(scope, row, column),
        insert: (scope, row) => ownsRow(scope, row, column),
        read: (_scope, userId) => {
            return { [column]: userId };
        },
        update: (scope, row) => ownsRow(scope, row, column),
    };
};

/**
 * Rows hung off a thread: the caller's own, or any row of a thread an access
 * helper admitted. `userId` on these tables is whoever started the run — a
 * write grantee's reply sits in the owner's thread with the grantee's id — so
 * the thread, not the column, is what connects a reader to the row.
 */
const threadScoped = (options: { hasUserId: boolean }): TableRules => {
    const connected = (scope: RlsScope, row: Record<string, unknown>) =>
        (options.hasUserId && ownsRow(scope, row)) || threadLevelAtLeast(scope, row.threadId, "write");

    return {
        delete: connected,
        insert: connected,
        read: (scope, userId) => (options.hasUserId ? { OR: [{ userId }, { threadId: { in: scope.threads.any } }] } : { threadId: { in: scope.threads.any } }),
        readAnonymous: (scope) => {
            return { threadId: { in: scope.threads.any } };
        },
        update: connected,
    };
};

/**
 * Rows hung off a page. `userId` is the AUTHOR (comments, versions), the
 * session user (presence) or the user who starred it (favorites); a page member
 * reads everyone's, and the page's owner/admins manage them (`deletePage`,
 * `writeContent` re-anchoring other authors' comments, stale presence).
 */
const pageScoped: TableRules = {
    delete: (scope, row) => ownsRow(scope, row) || pageLevelAtLeast(scope, row.pageId, "read"),
    insert: (scope, row) => ownsRow(scope, row),
    read: (scope, userId) => {
        return { OR: [{ userId }, { pageId: { in: scope.pages.member } }] };
    },
    update: (scope, row) => ownsRow(scope, row) || pageLevelAtLeast(scope, row.pageId, "read"),
};

/** Org-shared rows: the caller's own, or any row of an organization the caller is a proven member of. */
const orgShared = (options: { orgAdminWrites: boolean }): TableRules => {
    const writable = (scope: RlsScope, row: Record<string, unknown>) =>
        ownsRow(scope, row) ||
        (options.orgAdminWrites
            ? isOrganizationAdmin(scope, row.organizationId)
            : typeof row.organizationId === "string" && scope.organizations.includes(row.organizationId));

    return {
        delete: writable,
        insert: (scope, row) => ownsRow(scope, row),
        read: (scope, userId) => {
            return { OR: [{ userId }, { organizationId: { in: scope.organizations } }] };
        },
        update: writable,
    };
};

// ─── Tables ──────────────────────────────────────────────────────────────────

/** Every row keyed to one user by `userId`, with no sharing a client procedure uses. */
const OWNER_TABLES = [
    "account",
    "acpCheckpoints",
    "acpGatewayTokens",
    "acpHandoffWork",
    "acpSessions",
    "agentSignIns",
    "agentUsageDaily",
    "aiUserPreferences",
    "archivedChatRetention",
    "bots",
    "browserExtensions",
    "browserHumanChecks",
    "browserSessions",
    "chatImportJobs",
    "codingAgentRuns",
    "composerDrafts",
    "dailyBriefState",
    "deviceCalls",
    "deviceCode",
    "heldTriggerRuns",
    "mcpEventWatermarks",
    "mcpEvents",
    "devicePairingRevocations",
    "devices",
    "deviceUsageAnswers",
    "documentVersions",
    "embeddings_1024",
    "embeddings_128",
    "embeddings_1408",
    "embeddings_1536",
    "embeddings_256",
    "embeddings_512",
    "embeddings_768",
    "evalCases",
    "evalDatasets",
    "evalResults",
    "evalRuns",
    "eventWebhookHosts",
    "eventWebhookRevocations",
    "eventWebhookDeliveries",
    "eventWebhookSubscriptions",
    "eventWebhookVerifications",
    "feedback",
    "folders",
    "gatewayNotifications",
    "gatewayUsageDeductions",
    "gdprAuditLog",
    "gdprConsent",
    "gdprRequests",
    "goals",
    "knowledgeChunks",
    "knowledgeCollectionLinks",
    "knowledgeUploadReservations",
    "learnedSkills",
    "mcpOAuthClients",
    "mcpServerGrants",
    "memories",
    "memoryCleanups",
    "memoryDigests",
    "memoryImportBatches",
    "memoryImportJobs",
    "memoryReflectionState",
    "messengerClearings",
    "messengerConnections",
    "notifications",
    "oauthStates",
    "outcomeEmails",
    "passkey",
    "pluginInstallSlots",
    "pluginInstalls",
    "pluginItems",
    "presentations",
    "pushDevices",
    "pullRequestFindings",
    "pullRequestGuides",
    "pullRequestThreads",
    "requestedSecrets",
    "reviewDrafts",
    "reviewQueueSkips",
    "runWebhooks",
    "sandboxSessions",
    "savedSiteLogins",
    "sentSecrets",
    "session",
    "skillInvocations",
    "sourceControlConnections",
    "subAgentRuns",
    "systemPromptPresets",
    "taskRuns",
    "taskSuggestions",
    "tasks",
    "temporaryThreads",
    "threadCollections",
    "threadFollows",
    "threadGoals",
    "teammateConnectorAccess",
    "threadGuestLinks",
    "threadGuestMessages",
    "threadIssueLinks",
    "threadPasscodes",
    "threadPins",
    "threadRelationships",
    "threadTags",
    "threadVariables",
    "toolApprovalRuns",
    "triggers",
    "twoFactor",
    "usageBackfill",
    "usageDaily",
    "usageExportPieces",
    "usageExportProjects",
    "usageExportRuns",
    "usageOrganizationReplies",
    "usageReplies",
    "userConnectors",
    "userSettings",
    "userSkills",
    "viewedFileMarks",
    "watchedRepositories",
    "workflowExecutions",
    "workflowPools",
    "workflowPresence",
    "workflowVersions",
] as const;

const RULES: Record<string, TableRules> = {
    ...Object.fromEntries(OWNER_TABLES.map((table) => [table, owner()])),

    // Grants on content-addressed `chatFiles`. Reading one says only "user U may
    // attach file F"; ownership checks read other users' grants (the author of a
    // shared message), so reads stay open. Writes are the caller's own grants.
    chatFileAccess: {
        delete: (scope, row) => ownsRow(scope, row),
        insert: (scope, row) => ownsRow(scope, row),
        read: () => true,
        update: (scope, row) => ownsRow(scope, row),
    },
    documents: threadScoped({ hasUserId: true }),
    // ── Files ──
    // A vault file is its uploader's; a full grant on its chat reads it too.
    files: {
        delete: (scope, row) => ownsRow(scope, row),
        insert: (scope, row) => ownsRow(scope, row),
        read: (scope, userId) => {
            return { OR: [{ userId }, { chatId: { in: scope.threads.full } }] };
        },
        update: (scope, row) => ownsRow(scope, row),
    },
    followupSuggestions: threadScoped({ hasUserId: false }),
    // ── Knowledge ──
    // Owner, or a member of the organization it is shared with (`organizationId`
    // is set only while shared); only the owner writes.
    knowledgeCollections: {
        delete: (scope, row) => ownsRow(scope, row),
        insert: (scope, row) => ownsRow(scope, row),
        read: (scope, userId) => {
            return { OR: [{ userId }, { organizationId: { in: scope.organizations } }] };
        },
        update: (scope, row) => ownsRow(scope, row),
    },
    knowledgeFiles: {
        delete: (scope, row) => ownsRow(scope, row),
        insert: (scope, row) => ownsRow(scope, row),
        read: (scope, userId) => {
            return { OR: [{ userId }, { _id: { in: scope.knowledgeFiles } }] };
        },
        update: (scope, row) => ownsRow(scope, row),
    },
    messages: threadScoped({ hasUserId: true }),
    // `userId` is the GRANTEE, `ownerId` the page owner.
    pageAccess: {
        delete: (scope, row) => ownsRow(scope, row) || pageLevelAtLeast(scope, row.pageId, "admin"),
        insert: (scope, row) => ownsRow(scope, row) || pageLevelAtLeast(scope, row.pageId, "admin"),
        read: (scope, userId) => {
            return { OR: [{ userId }, { pageId: { in: scope.pages.admin } }] };
        },
        update: (scope, row) => pageLevelAtLeast(scope, row.pageId, "admin"),
    },
    pageComments: pageScoped,

    pageFavorites: pageScoped,
    // `userId` is the INVITER. The bearer of a token reaches its invite through `admitPageInvite`.
    pageInvites: {
        delete: (scope, row) => pageLevelAtLeast(scope, row.pageId, "admin"),
        insert: (scope, row) => ownsRow(scope, row) && pageLevelAtLeast(scope, row.pageId, "admin"),
        read: (scope) => {
            return { OR: [{ pageId: { in: scope.pages.admin } }, { _id: { in: scope.pages.invites } }] };
        },
        update: (scope, row) => pageLevelAtLeast(scope, row.pageId, "admin") || (typeof row._id === "string" && scope.pages.invites.includes(row._id)),
    },
    pagePresence: pageScoped,
    // ── Pages ──
    pages: {
        delete: (scope, row) => ownsRow(scope, row),
        insert: (scope, row) => ownsRow(scope, row),
        read: (scope, userId) => {
            return { OR: [{ userId }, { _id: { in: scope.pages.any } }] };
        },
        readAnonymous: (scope) => {
            return { _id: { in: scope.pages.any } };
        },
        // A commenter writes too: adding an anchor mark goes through `writeContent`.
        update: (scope, row) => ownsRow(scope, row) || pageLevelAtLeast(scope, row._id, "comment"),
    },
    pageVersions: pageScoped,
    persistentStreams: threadScoped({ hasUserId: true }),
    // A project's team notes (`project-notes/`): a person reads the rows they wrote, and the project's owner all of them. Which MEMBER may read
    // which note is `noteAccessOf`'s decision (`project-notes/access.ts`), made on the primary at each use, never these rows' own `ownerId`,
    // `authorId` or `organizationId` copies; a procedure reads the others' rows past this policy only after it. Every write is a
    // `systemDb` write after that decision, so no client write passes.
    projectNoteGrants: {
        delete: () => false,
        insert: () => false,
        read: (_scope, userId) => {
            return { OR: [{ ownerId: userId }, { userId }] };
        },
        update: () => false,
    },

    projectNotes: {
        delete: () => false,
        insert: () => false,
        read: (_scope, userId) => {
            return { OR: [{ authorId: userId }, { ownerId: userId }] };
        },
        update: () => false,
    },
    projectNoteState: {
        delete: () => false,
        insert: () => false,
        read: (_scope, userId) => {
            return { ownerId: userId };
        },
        update: () => false,
    },

    // Owner, org member, or the public gallery (`isPublic`, served as a projection).
    projects: {
        delete: (scope, row) => ownsRow(scope, row),
        insert: (scope, row) => ownsRow(scope, row),
        read: (scope, userId) => {
            return { OR: [{ userId }, { isPublic: true }, { organizationId: { in: scope.organizations } }] };
        },
        readAnonymous: () => {
            return { isPublic: true };
        },
        update: (scope, row) => ownsRow(scope, row),
    },
    // ── Organization-shared ──
    prompts: orgShared({ orgAdminWrites: false }),
    // The sharing history (`sharing-history/`): a person reads the rows they are part of, as actor, subject or owner. The views of an
    // organization's owner and of a project's owner are not a read filter (a role is no row predicate), so their procedures prove the
    // role and read past this policy. Nothing is written or changed through a client: rows are inserted by `recordSharingEvent`, which
    // runs as the actor (or `system`, past RLS), and are never updated or deleted but by the erase step and the retention sweep.
    sharingEvents: {
        delete: () => false,
        insert: (scope, row) => ownsRow(scope, row, "actorId"),
        read: (_scope, userId) => {
            return { OR: [{ actorId: userId }, { subjectId: userId }, { ownerId: userId }] };
        },
        update: () => false,
    },

    // Owner, public, or shared with the caller's organization (`canReadSkill`);
    // org admins manage org-shared skills, and members edit those at level `edit` (`canWriteSkill`).
    skills: {
        delete: (scope, row) => ownsRow(scope, row) || (row.visibility === "organization" && isOrganizationAdmin(scope, row.organizationId)),
        insert: (scope, row) => ownsRow(scope, row),
        read: (scope, userId) => {
            return {
                OR: [
                    { userId },
                    { visibility: "public" },
                    { AND: [{ visibility: "organization" }, { organizationId: { in: scope.organizations } }] },
                    { _id: { in: scope.skills } },
                ],
            };
        },
        update: (scope, row) =>
            ownsRow(scope, row) ||
            (row.visibility === "organization" &&
                (isOrganizationAdmin(scope, row.organizationId) ||
                    (row.orgAccess === "edit" && typeof row.organizationId === "string" && scope.organizations.includes(row.organizationId)))),
    },

    streamingMessages: threadScoped({ hasUserId: true }),
    // `userId` is the GRANTEE. Every member of a thread sees who else it is
    // shared with (`getThreadAccess` hides the e-mails from non-admins); the
    // owner and admin grantees manage the grants.
    threadAccess: {
        delete: (scope, row) => ownsRow(scope, row) || threadLevelAtLeast(scope, row.threadId, "admin"),
        insert: (scope, row) => threadLevelAtLeast(scope, row.threadId, "admin"),
        read: (scope, userId) => {
            return { OR: [{ userId }, { threadId: { in: scope.threads.full } }] };
        },
        update: (scope, row) => threadLevelAtLeast(scope, row.threadId, "admin"),
    },
    // A grantee's own grant revisions; written only by the internal grant mutations.
    threadAccessRevisions: {
        delete: () => false,
        insert: () => false,
        read: (_scope, userId) => {
            return { userId };
        },
        update: () => false,
    },
    // A condensed copy of the thread's content: readable by whoever reads the thread. Written only by internal functions.
    threadContextSummaries: threadScoped({ hasUserId: true }),
    // No `userId`: the pending tokens are the owner's and admin grantees' alone.
    threadInvites: {
        delete: (scope, row) => threadLevelAtLeast(scope, row.threadId, "admin"),
        insert: (scope, row) => threadLevelAtLeast(scope, row.threadId, "admin"),
        read: (scope) => {
            return { threadId: { in: scope.threads.admin } };
        },
        update: (scope, row) => threadLevelAtLeast(scope, row.threadId, "admin"),
    },
    // ── Threads ──
    threads: {
        delete: (scope, row) => ownsRow(scope, row) || threadLevelAtLeast(scope, row._id, "admin"),
        insert: (scope, row) => ownsRow(scope, row),
        read: (scope, userId) => {
            return { OR: [{ userId }, { _id: { in: scope.threads.any } }] };
        },
        readAnonymous: (scope) => {
            return { _id: { in: scope.threads.any } };
        },
        update: (scope, row) => ownsRow(scope, row) || threadLevelAtLeast(scope, row._id, "write"),
    },
    // A chat's share card (`agent/share-card.ts`): the owner's alone for now. The lists that show a card to its readers decide
    // admission on the grant or the share row and read the card by `systemDb`, so no reader's scope widens this.
    threadShareCards: {
        delete: (scope, row) => ownsRow(scope, row, "ownerId"),
        insert: (scope, row) => ownsRow(scope, row, "ownerId"),
        read: (_scope, userId) => {
            return { ownerId: userId };
        },
        update: (scope, row) => ownsRow(scope, row, "ownerId"),
    },
    // A chat shared with an organization (`agent/org-share.ts`): its owner, the organization's members and anyone admitted to
    // the thread read it; only the owner writes, and the revocation jobs are internal. Which chat a member may OPEN is the
    // procedure's decision (`resolveThreadReadAccess` checks membership again), never this row's.
    threadShares: {
        delete: (scope, row) => ownsRow(scope, row, "ownerId"),
        insert: (scope, row) => ownsRow(scope, row, "ownerId"),
        read: (scope, userId) => {
            return { OR: [{ ownerId: userId }, { organizationId: { in: scope.organizations } }, { threadId: { in: scope.threads.full } }] };
        },
        update: (scope, row) => ownsRow(scope, row, "ownerId"),
    },
    // ── Auth ──
    // The owner of a `user` row is its `_id` (the `userId` column is unused).
    // Names and e-mails of collaborators are read across users (share lists,
    // org members), so reads stay open; writes are self or platform admin.
    user: {
        delete: () => false,
        insert: () => false,
        read: () => true,
        update: (scope, row) => ownsRow(scope, row, "_id"),
    },

    userVariableDefaults: orgShared({ orgAdminWrites: true }),
};

/**
 * Tables deliberately left WITHOUT a policy, and why. `rls.guard.test.ts`
 * fails when a schema table is in neither this list nor {@link POLICIES}.
 */
export const UNPOLICED_TABLES: Record<string, string> = {
    accountMoves:
        "the erasure and guest-merge markers: written by those workflows before an account's pins move, read by pin writers through the primary; no client reads them",
    actionCache: "server-side cache of computed values; no user column",
    apikey: "better-auth's own table, reached through its adapter and `verifyApiKey`",
    auditLog: "admin-only audit trail (`admin*` procedures)",
    billingErasures: "erased billing references; written by the deletion step and read by the webhook, system only",
    botOwners:
        "bot creator record, global: written by `createBot`, erased with its owner; read by the memory list (`listUserMemories` through `memory/bot-owner.ts`), which returns only whether a bot is someone else's and whether it was deleted, never the owner id",
    contractDeclarations: "cancellations and withdrawals sent from the public forms; written and read by system code only (`billing/declarations.ts`)",
    browserActions: "no owner column; read only after the parent browser session's owner check",
    changelogCache: "public changelog cache",
    chatFileMetadata:
        "the export view of a shared `chatFiles` row (name, type, hash, stored-at), written and erased with that row; read only by the GDPR export, which reads it for files the user holds a grant for or names in a message",
    chatFileObjectDeletes: "a chat-file storage object no row names, to be deleted; no user column, written and read only by the file store and its deletes",
    chatFiles: "content-addressed and SHARED (same bytes, one row) — no owner; access is the `chatFileAccess` grant",
    chatFileThreads:
        "derived index of which of the owner's chats hold a chat file; read only as a yes/no by the lock gate, never returned, written by `changeMessageFiles` and the chat-file backfill (`agent/file-link-backfill.ts`), and deleted directly by `deleteChatFileLinksForThread` (permanent thread delete) and `eraseChatFileThreadsForUser` (account erasure)",
    chatSnapshotBodies:
        "the frozen messages of a snapshot link, read by id after `chatSnapshots` passed expiry and audience (`chat/snapshots.ts`); no client reads it",
    chatSnapshots:
        "snapshot links: read and written through `systemDb` by the procedures of `chat/snapshots.ts`, which decide on the owner, the maker and the token; the anonymous read finds a row only by the SHA-256 of its token",
    chatSnapshotSlots:
        "a maker's places among their live snapshot links, with no content; claimed and freed by the procedures of `chat/snapshots.ts` and the removals of `chat/lib/snapshot-store.ts`, through `systemDb`; no client reads it",
    cleanupConfigs: "admin-only configuration",
    cleanupLogs: "admin-only logs",
    connectorDefinitions: "global connector catalog",
    contentProposalBodies: "the text of a suggestion; read only by procedures that first decide the viewer from the item's access or the proposer",
    contentProposals:
        "every access is a procedure that decides the viewer from the item's access (`canWriteSkill`, `mayEditProject`, the proposer); the approver set (the owner, organization admins, members at level edit) is not expressible as a read filter",
    cronRuns: "cron slot claims; system only",
    documentHistory: "audit trail written by triggers; no client read",
    groupChatSkillIndex:
        "per-owner state of the group-chat skill index (`chat/group/skill-index-backfill.ts`); written by the owner's shard sweep, erased with the account (`chat/gdpr.ts`); no client reads it",
    groupChatSkills:
        "rows of the group-chat skill index, kept by the `threads` triggers (`chat/group/skill-index.ts`); read only by plugin update and uninstall on the owner's shard, erased with the account (`chat/gdpr.ts`); no client reads it",
    idempotencyClaims: "internal claims; no client access",
    invitation: "better-auth organization invitations; org-scoped, checked by org role",
    jwks: "better-auth signing keys",
    member: "organization membership; org-scoped, read to PROVE membership",
    memberCredits: "org billing rows managed by org and platform admins",
    nodeExecutions: "no owner column; internal only",
    organization: "better-auth organizations; org-scoped",
    organizationAuditEvents:
        "an organization's audit log; written past RLS by `organization-security/audit-record.ts`, read only by the procedures of `audit-log.ts`, which prove the owner role",
    organizationDomains:
        "the domains an organization proved; read and written only by the procedures of `organization-security/domains.ts`, which prove the owner role, and by better-auth's adapter",
    organizationExclusions:
        "whom an owner removed; written by better-auth's member routes, read only to decide whether the caller may join by their address, and never answered to anyone",
    organizationPolicies: "an organization's policy document; the owner writes and any member reads, both decided by the caller's active-organization role",
    organizationPolicyCreations:
        "the exclusive admission for an organization's first policy row; internal to `setOrganizationPolicy`, no client reads or writes it",
    organizationSecurity:
        "an organization's sign-in rules; read and written only by the procedures of `organization-security/`, which prove the role, and raw by the Worker's access reader",
    payment_customers:
        "`@lunora/payment` store (Creem customers); read through `ctx.payments`, written only through the store and `billing/customers.ts` `seedCustomer`, on `__root__`",
    payment_events: "`@lunora/payment` webhook claim log; system only",
    payment_referenceRevisions: "`@lunora/payment` per-reference grant counter; unused (`singleSubscriptionPerReference` is off), system only",
    payment_sessions: "`@lunora/payment` store (Creem checkouts); system only",
    payment_subscriptions: "`@lunora/payment` store (Creem subscriptions); system only — the tier lands on `user` / `organization`",
    payment_usageEvents: "`@lunora/payment` usage metering; unused (Creem has none), system only",
    pendingPinRestores:
        "a refused pin write's owed route restore: written by the pin writer on the owner's shard, read by the restore, its cron and the erasure (internal); no client reads it",
    persistentChunks: "no owner column; read through HTTP actions keyed by a verified stream token",
    pinWriteLeases:
        "the in-flight pin-write lease of an account: renewed by pin writers before their move check, read by the move that waits for them; no client reads it",
    playgroundApiKeys: "internal only",
    presentationSlides: "no owner column; every access follows the parent presentation's owner check",
    projectKnowledge: "link rows with no owner column; every access follows the project's owner check",
    projectRepositories:
        "access is decided by the row's project, never its own `userId`/`organizationId` copies: `readableProject`/`editableProject` in `projects/functions.ts` (read: the owner or a current member of the project's organization; change: the owner, or any current member when the project has no owner)",
    projectRuleFiles:
        "one row per project; its `userId` copies the project's owner (re-stamped on account merge) for erasure only (`eraseProjectRuleFilesForUser`), and every access follows the project's check (`readableProject`, `projectWithEditableSettings` in `projects/functions.ts`)",
    promptHistory: "`userId` is the EDITOR of an org-shared prompt; read under the prompt's rule",
    pullRequestStateScans:
        "the housekeeping sweep's scan position over the owner's pull-request links; written and read only by `dispatchLinkedPullRequestChecks` on the owner's shard, erased with the links (`source-control/gdpr.ts`); no client reads it",
    rateLimit: "better-auth rate limiter",
    rateLimits: "rate-limit counters written by every procedure's rate-limit middleware",
    sandboxActions: "no owner column; internal only",
    scimTokens: "the hash of an organization's provisioning token; read by hash on `/scim/v2`, written by owner-only actions, and never answered",
    scimUsers:
        "the people an organization's directory sent; written by `/scim/v2` under the organization's own token, and read for a count by its owner and to decide about the caller's own account",
    shardActivity: "per-shard housekeeping bookkeeping; system only",
    shardPinFences:
        "an erasure's fence on one owner shard: read by the pin write in its own transaction and written only by the erasure's sweep; no client reads it",
    shardRoutes: "key → owner-shard lookup (a share token, a webhook id), read before any identity; holds no user content",
    sharedPinRoutes:
        "a collaborator's pin routes: written by the pin writers on the owner's shard, read only by the owner-side export (internal); no client reads it",
    signUpBootstrap: "the first-sign-up claim of the invite-only plugin; the plugin alone writes it, and this app leaves it unused",
    signUpInvitation: "invite-only registration; admin and seed route only",
    skillFiles: "internal only",
    skillHistory: "`userId` is the EDITOR (an org admin edits another member's skill); read under the skill's rule",
    skillRatings: "public ratings of public skills, aggregated across users",
    skillStats: "per-skill counters with no owner, bumped by any user of a public skill",
    ssoProvider: "better-auth's own table: an organization's identity provider, its configuration encrypted; reached through its adapter by owner-only routes",
    startClaimRoutes:
        "the owner shards that hold an erased collaborator's saved send claims: written by the claim's writer, read only by the erasure sweep (internal); no client reads it",
    streamDeltas: "no owner column; read by `streamId` only after the parent `streamingMessages` row passed its policy",
    team: "better-auth teams; org-scoped",
    teamMember: "better-auth team membership; org-scoped",
    teamSettings: "org-scoped settings, checked by org role",
    threadKnowledge: "link rows with no owner column; every access follows a thread access check",
    threadPurgeMarks:
        "a chat deleted for good, with no user column: written by its grant purge and read through the primary by the internal grant writers (`agent/grant-revision.ts#markThreadPurged`); no client reads it",
    triggerExecutions: "no owner column; every access follows the parent trigger's owner check",
    usageOrganizationCohortSlots:
        "global booking slots per organization; written by the contributor booking and read by the organization usage view, both through systemDb",
    usageOrganizationContributors:
        "global list of the organization view's contributors; read only by the admin-checked organization query (through systemDb), written by the contributor's own reply and erased with the account",
    verification: "better-auth verification tokens",
};

export const POLICIES = definePolicies<PolicyCtx>(Object.entries(RULES).flatMap(([table, rules]) => policiesFor(table, rules)));

/** Tables {@link POLICIES} governs. */
export const POLICY_TABLES: ReadonlyArray<string> = Object.keys(RULES).toSorted((a, b) => a.localeCompare(b));

/**
 * The RLS middleware every client-reachable builder applies. One instance, so
 * the policy set is built once at module load.
 */
const rowLevelSecurityMiddleware = rls<PolicyCtx & { db: never }>(POLICIES as never);

export const rowLevelSecurity = <C>(): Middleware<C, C> => rowLevelSecurityMiddleware as unknown as Middleware<C, C>;
