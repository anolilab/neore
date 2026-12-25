/** Rows for the archived-chat retention tests: an archived, untouched chat and everything that keeps one. */
import type { lunoraTest } from "@lunora/testing";

export type Harness = ReturnType<typeof lunoraTest>;

export const DAY = 24 * 60 * 60 * 1000;
/** The clock every test starts at. */
export const START = Date.UTC(2027, 0, 15);
export const OWNER = "user-owner";
export const OTHER = "user-other";
export const ORG = "org-1";

export const insert = async (harness: Harness, table: string, row: Record<string, unknown>): Promise<string> =>
    await harness.run(async (ctx: any) => (await ctx.db.insert(table, row)) as string);

export const patch = async (harness: Harness, table: string, id: string, fields: Record<string, unknown>): Promise<void> => {
    await harness.run(async (ctx: any) => await ctx.db.patch(table, id, fields));
};

export const getRow = async (harness: Harness, table: string, id: string): Promise<any> => await harness.run(async (ctx: any) => await ctx.db.get(table, id));

/** A chat of the owner, archived `ageDays` before the start and quiet since, with one message. */
export const archivedChat = async (harness: Harness, title: string, ageDays: number, fields: Record<string, unknown> = {}): Promise<string> => {
    const at = START - ageDays * DAY;
    const threadId = await insert(harness, "threads", {
        archivedAt: at,
        createdAt: at,
        model: "m",
        status: "archived",
        title,
        updatedAt: at,
        userId: OWNER,
        ...fields,
    });

    await insert(harness, "messages", {
        message: { content: title, role: "user" },
        order: 0,
        status: "success",
        stepOrder: 0,
        threadId,
        tool: false,
        userId: OWNER,
    });
    // The message triggers count the turn on the chat; its times stay as they were.
    await patch(harness, "threads", threadId, { updatedAt: at });

    return threadId;
};

/** The owner's setting as `setArchivedRetention` stores it. */
export const chooseWindow = async (harness: Harness, days: unknown, changedAt: unknown = START): Promise<string> =>
    await insert(harness, "userSettings", { deleteArchivedAfterDays: days, deleteArchivedChangedAt: changedAt, userId: OWNER });

export const joinOrganization = async (harness: Harness, userId = OWNER, role = "member"): Promise<string> =>
    await insert(harness, "member", { createdAt: 1, organizationId: ORG, role, userId });

/** The organization's stored policy: a document that parses, or any text. */
export const storePolicy = async (harness: Harness, document: unknown, retentionChangedAt: number | undefined = START): Promise<string> =>
    await insert(harness, "organizationPolicies", {
        document: typeof document === "string" ? document : JSON.stringify(document),
        organizationId: ORG,
        revision: 1,
        schemaVersion: 1,
        updatedAt: 1,
        ...(retentionChangedAt !== undefined && { retentionChangedAt }),
    });

const task = (threadId: string, fields: Record<string, unknown>) => {
    return {
        attemptCount: 0,
        createdAt: 1,
        dependsOn: [],
        instructions: "x",
        lastRunThreadId: threadId,
        maxRepairRounds: 0,
        recurring: false,
        status: "done",
        title: "x",
        updatedAt: 1,
        userId: OWNER,
        ...fields,
    };
};

const trigger = (fields: Record<string, unknown>) => {
    return { createdAt: 1, enabled: true, model: "m", name: "x", triggerCount: 0, type: "event", updatedAt: 1, userId: OWNER, ...fields };
};

const pullRequest = (threadId: string, fields: Record<string, unknown>) => {
    return {
        createdAt: 1,
        kind: "linked",
        number: 7,
        repository: "acme/app",
        threadId,
        title: "Fix",
        url: "https://github.com/acme/app/pull/7",
        userId: OWNER,
        ...fields,
    };
};

const hostSession = (threadId: string, status: string) => {
    return {
        agentKey: "a",
        agentLabel: "A",
        createdAt: 1,
        deviceId: "device-1",
        folderId: "f",
        folderLabel: "f",
        hostSessionId: "s",
        status,
        threadId,
        updatedAt: 1,
        userId: OWNER,
    };
};

/** Everything that keeps a chat whatever its age, each as the write that makes it so. */
export const KEEPERS: [string, (harness: Harness, threadId: string) => Promise<unknown>][] = [
    ["is pinned", async (h, id) => await patch(h, "threads", id, { pinnedAt: 1 })],
    [
        "sits in a pinned project",
        async (h, id) => {
            const projectId = await insert(h, "projects", { createdAt: 1, pinnedAt: 1, title: "P", userId: OWNER });

            await patch(h, "threads", id, { projectId });
        },
    ],
    [
        "is the chat a recurring task goes on in",
        async (h, id) => await insert(h, "tasks", task(id, { cronExpression: "0 9 * * *", recurring: true, runDestination: "continue_thread" })),
    ],
    ["is the chat of a task that waits for a review", async (h, id) => await insert(h, "tasks", task(id, { status: "needs_review" }))],
    ["is the chat of a task that is queued", async (h, id) => await insert(h, "tasks", task(id, { status: "queued" }))],
    ["is the chat of a task that is running", async (h, id) => await insert(h, "tasks", task(id, { status: "running" }))],
    ["is the chat of a task that is blocked", async (h, id) => await insert(h, "tasks", task(id, { status: "blocked" }))],
    ["is the chat of a task that failed and can be sent back", async (h, id) => await insert(h, "tasks", task(id, { status: "failed" }))],
    ["is watched by a trigger", async (h, id) => await insert(h, "triggers", trigger({ eventSource: { kind: "thread", threadId: id } }))],
    [
        "is read first by a routine",
        async (h, id) => await insert(h, "triggers", trigger({ precheck: { sources: [{ kind: "thread", threadId: id }] }, type: "schedule" })),
    ],
    [
        "is read first by a recurring task",
        async (h, id) =>
            await insert(h, "tasks", {
                ...task("another-chat", { cronExpression: "0 9 * * *", recurring: true }),
                precheck: { sources: [{ kind: "thread", threadId: id }] },
            }),
    ],
    ["has an open linked pull request", async (h, id) => await insert(h, "pullRequestThreads", pullRequest(id, { state: "open" }))],
    [
        "is being woken by a pull request watch",
        async (h, id) => await insert(h, "pullRequestThreads", pullRequest(id, { state: "merged", watchWakeLeaseUntil: START + 60 * DAY })),
    ],
    ["has a linked pull request whose state was never read", async (h, id) => await insert(h, "pullRequestThreads", pullRequest(id, {}))],
    [
        "has a reply still being written",
        async (h, id) =>
            await insert(h, "persistentStreams", {
                expiresAt: START + DAY,
                messageId: "m-1",
                status: "streaming",
                streamingConfig: { contentType: "text", model: "m" },
                threadId: id,
                userId: OWNER,
            }),
    ],
    ["waits for the person", async (h, id) => await patch(h, "threads", id, { awaitingInput: "approval" })],
    [
        "has a sub-agent still working for it",
        async (h, id) =>
            await insert(h, "subAgentRuns", { createdAt: 1, depth: 1, parentThreadId: id, status: "running", task: "x", updatedAt: 1, userId: OWNER }),
    ],
    [
        "is a sub-agent's own chat, with the chat that started it still there",
        async (h, id) => {
            const parentThreadId = await insert(h, "threads", { status: "active", title: "Lead", userId: OWNER });

            await insert(h, "threadRelationships", { branchPoint: 0, branchType: "subagent", createdAt: 1, parentThreadId, threadId: id, userId: OWNER });
        },
    ],
    [
        "has an approval that waits for the person",
        async (h, id) =>
            await insert(h, "toolApprovalRuns", {
                approvalId: "a-1",
                config: {
                    autoMediaEnrichment: false,
                    mcpServerNames: [],
                    model: "m",
                    researchDepth: "balanced",
                    searchMode: "chat",
                    shouldAutoContinue: false,
                    toolNames: [],
                },
                // Asked late enough to stay open (seven days) through every clock the tests run to.
                createdAt: START + 14 * DAY,
                status: "pending",
                threadId: id,
                userId: OWNER,
            }),
    ],
    [
        "has a goal under way",
        async (h, id) =>
            await insert(h, "threadGoals", {
                config: { model: "m" },
                costMicrodollars: 0,
                createdAt: 1,
                maxCostMicrodollars: 1,
                maxRounds: 5,
                promptMessageId: "p",
                round: 1,
                startMessageId: "p",
                status: "active",
                text: "x",
                threadId: id,
                updatedAt: 1,
                userId: OWNER,
                verdicts: [],
            }),
    ],
    ["has a coding agent at work on a computer", async (h, id) => await insert(h, "acpSessions", hostSession(id, "busy"))],
    ["has a coding agent that is starting on a computer", async (h, id) => await insert(h, "acpSessions", hostSession(id, "starting"))],
    ["has a public link", async (h, id) => await patch(h, "threads", id, { isPublic: true, publicAccessToken: "token" })],
    [
        "has a snapshot link that still works",
        async (h, id) =>
            await insert(h, "chatSnapshots", {
                audience: "anyone",
                bodyId: "body-1",
                createdAt: 1,
                createdBy: OWNER,
                expiresAt: START + 60 * DAY,
                includesToolDetails: false,
                messageCount: 1,
                ownerId: OWNER,
                threadId: id,
                tokenHash: "h",
            }),
    ],
    ["is shared with an organization", async (h, id) => await patch(h, "threads", id, { orgSharedWith: ORG })],
    [
        "is shared with a person",
        async (h, id) => await insert(h, "threadAccess", { grantedAt: 1, grantedBy: OWNER, ownerId: OWNER, permission: "read", threadId: id, userId: OTHER }),
    ],
    [
        "has an invite somebody can still accept",
        async (h, id) =>
            await insert(h, "threadInvites", {
                expiresAt: START + 60 * DAY,
                invitedBy: OWNER,
                invitedEmail: "x@example.com",
                inviteToken: "t",
                ownerId: OWNER,
                permission: "read",
                status: "pending",
                threadId: id,
            }),
    ],
    [
        "has a guest link that is still open",
        async (h, id) => await insert(h, "threadGuestLinks", { createdAt: 1, expiresAt: START + 60 * DAY, linkHash: "h", threadId: id, userId: OWNER }),
    ],
    [
        "holds a note a guest left",
        async (h, id) => await insert(h, "threadGuestMessages", { createdAt: 1, linkId: "link-1", status: "held", text: "x", threadId: id, userId: OWNER }),
    ],
    ["is the chat of a messenger conversation", async (h, id) => await patch(h, "threads", id, { externalThreadId: "telegram:1" })],
    ["is a messenger's chat with no conversation id yet", async (h, id) => await patch(h, "threads", id, { messengerConnectionId: "connection-1" })],
    ["was kept by the person", async (h, id) => await insert(h, "archivedChatRetention", { state: "kept", threadId: id, userId: OWNER })],
];
