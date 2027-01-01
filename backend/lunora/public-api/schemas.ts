/**
 * Request and response shapes of the public v1 API.
 *
 * Request schemas are PARSED (zod) by the router; response schemas are only
 * rendered into the OpenAPI document — handlers build those objects by hand
 * from procedure results, and `openapi.test.ts` keeps route and spec in step.
 */
import z from "zod/v4";

import { ORIGIN_REFUSALS } from "../acp/lib/origin";

/** Ids are opaque strings; this only keeps garbage out of procedure args. */
export const zIdSchema = z.string().regex(/^[\w-]{1,64}$/u, "Invalid id");

export const zPage = <T extends z.ZodType>(item: T) =>
    z.object({
        data: z.array(item),
        nextCursor: z.string().nullable().meta({ description: "Pass as `cursor` to fetch the next page; `null` on the last page." }),
    });

export const zListQuerySchema = z.object({
    cursor: z.string().optional().meta({ description: "Opaque cursor from a previous page's `nextCursor`." }),
    limit: z.string().optional().meta({ description: "Page size, 1-100. Default 20." }),
});

export const zErrorBodySchema = z.object({
    error: z.object({
        code: z.string().meta({ description: "Stable machine-readable code, e.g. `insufficient_scope`." }),
        details: z.record(z.string(), z.unknown()).optional(),
        message: z.string(),
        requestId: z.string().optional(),
    }),
});

// ─── Resources ──────────────────────────────────────────────────────────────

export const zModelSchema = z.object({
    chat: z.boolean().meta({ description: "Usable with POST /chat (text models)." }),
    description: z.string().nullable(),
    id: z.string(),
    mode: z.string(),
    name: z.string(),
    provider: z.string(),
    tier: z.string().nullable(),
});

const zAllowListSchema = z.object({ allowed: z.array(z.string()) });

export const zOrganizationPolicySchema = z.object({
    maxThreadMode: z.enum(["supervised", "auto"]).optional(),
    models: zAllowListSchema.optional(),
    permissionCap: z.enum(["off", "ask", "auto"]).optional(),
    providers: zAllowListSchema.optional(),
    retention: z
        .object({ archivedDays: z.union([z.literal(30), z.literal(90), z.literal(365)]) })
        .optional()
        .meta({ description: "Members' archived chats of the organization are deleted after this many days. Absent: never." }),
    schemaVersion: z.literal(1),
    settings: z.record(z.string(), z.object({ locked: z.boolean(), value: z.boolean() })).optional(),
    telemetry: z.enum(["off", "on"]).optional(),
});

export const zOrganizationPolicyEntrySchema = z.object({
    canEdit: z.boolean().meta({ description: "The key's owner is an owner of the organization, the only role that can change its policy." }),
    organizationId: z.string(),
    organizationName: z.string(),
    organizationSlug: z.string().nullable(),
    policy: zOrganizationPolicySchema.nullable().meta({ description: "`null`: the organization has set no policy (or `unreadable` is true)." }),
    revision: z.number().nullable(),
    role: z.string(),
    unreadable: z.boolean().meta({ description: "A stored policy that no longer parses. Runs treat it as fail-closed." }),
    updatedAt: z.number().nullable(),
});

export const zOrganizationPolicyQuerySchema = zListQuerySchema.extend({
    organization: z.string().optional().meta({ description: "Only this organization (id). Without it, every organization the key's owner belongs to." }),
});

export const zThreadSchema = z.object({
    createdAt: z.number(),
    id: z.string(),
    isPublic: z.boolean(),
    model: z.string().nullable(),
    pinned: z.boolean(),
    projectId: z.string().nullable(),
    status: z.string().nullable(),
    title: z.string().nullable(),
    updatedAt: z.number().nullable(),
});

export const zMessageSchema = z.object({
    createdAt: z.number(),
    id: z.string(),
    model: z.string().nullable(),
    parts: z.array(z.record(z.string(), z.unknown())).meta({ description: "AI SDK UI message parts (text, reasoning, tool calls, files)." }),
    role: z.string(),
    status: z.string().nullable(),
    text: z.string(),
});

export const zSkillSchema = z.object({
    category: z.string().nullable(),
    description: z.string(),
    enabled: z.boolean(),
    id: z.string(),
    name: z.string(),
    slug: z.string(),
});

const zTimeZoneModeSchema = z.enum(["fixed", "follow"]);

const zTaskScopeSchema = z
    .object({
        files: z
            .object({
                collectionIds: z.array(z.string()).max(100).default([]),
                fileIds: z.array(z.string()).max(100).default([]),
                ruleFileIds: z.array(z.string()).max(100).default([]).meta({ description: "Ids of the task's project's rule files." }),
            })
            .optional()
            .meta({
                description:
                    "The knowledge files and collections, and the project's rule files, its runs may read. The project's team notes are left out. A collection someone else shares is searched only while the task's project has it attached.",
            }),
        skillIds: z.array(z.string()).max(100).optional().meta({ description: "The skills a sub-agent of the task may run as." }),
        tools: z.array(z.string()).max(100).optional().meta({
            description:
                "Built-in tools by name, a connected app's as `connector=<slug>:<tool>` or `connector=<slug>:*`, an MCP server's as `mcp=<encoded url>:<tool>`. `instruction_read` reads the project rule files a run only lists.",
        }),
    })
    .meta({
        description:
            "Limits on what the task's runs may use. Each list only narrows what a run would get; absent, it limits nothing, and empty, it leaves nothing. Refused for a task a coding agent works.",
    });

const zPrecheckSchema = z
    .object({
        model: z.boolean().optional().meta({ description: "One short background model call may also find that a changed page gives the task nothing to do." }),
        sources: z
            .array(
                z.discriminatedUnion("kind", [
                    z.object({
                        kind: z.literal("page"),
                        selector: z.string().max(200).optional().meta({ description: "One part of the page: a tag, #id, .class, tag.class or tag#id." }),
                        url: z.string().max(2048),
                    }),
                    z.object({ kind: z.literal("thread"), threadId: zIdSchema }),
                ]),
            )
            .min(1)
            .max(3),
    })
    .meta({
        description:
            "Recurring tasks only: look at these pages and chats at each slot and run only when something in them is new. What changed is given to the run as data. Such a task's runs get no shell, file, code execution or coding agent tool. Refused for a task a coding agent works.",
    });

export const zTaskSchema = z.object({
    attemptCount: z.number(),
    computerAgent: z.object({ agent: z.string(), computer: z.string(), folder: z.string() }).nullable().meta({
        description:
            "The coding agent on one of the user's own computers that works the task, by name. Such a task is set up, changed and started in the app alone: the API refuses it.",
    }),
    createdAt: z.number(),
    cronExpression: z.string().nullable(),
    dependsOn: z.array(z.string()),
    goalId: z.string().nullable(),
    id: z.string(),
    instructions: z.string(),
    lastEnd: z
        .object({ by: z.enum(["chat", "cloud", "computer"]), how: z.enum(["done", "failed", "stopped"]) })
        .nullable()
        .meta({
            description:
                "Who worked the last run and how it ended, whoever has the task now. `done` by `computer` was checked by nobody. `stopped` was ended before it was done: the task is `todo` again and nothing about it failed. `null` before the first run, while one is asked for, and after the owner decided on a result.",
        }),
    lastError: z.string().nullable(),
    lastRunThreadId: z.string().nullable(),
    lastSkippedAt: z.number().nullable().meta({ description: "The last slot of a recurring task that passed without a run." }),
    lastSkipReason: z.string().nullable().meta({
        description:
            "still_running | awaiting_review | blocked | paused | nothing_new | nothing_to_do | check_failed | check_edited | account_closed, and for a task an agent on the user's computer works: computer_offline | computer_busy | computer_day_full | computer_late | computer_no_room | computer_switch_off | computer_not_approved | computer_worktrees_off | computer_limited | computer_outdated | computer_removed",
    }),
    model: z.string().nullable(),
    nextRunAt: z.number().nullable().meta({
        description: "When a recurring task starts next. `null` while a run of a task with `waitAfterRunMinutes` is not over: its wait has not begun.",
    }),
    precheck: zPrecheckSchema.nullable(),
    precheckLookedAt: z.number().nullable().meta({ description: "When the task last looked at the sources in `precheck`." }),
    resultSummary: z.string().nullable(),
    schedulePausedReason: z.string().nullable().meta({
        description:
            "Why the schedule is off: the owner paused it, or its runs could not start several times in a row, or never can. The owner turns it back on in the app.",
    }),
    scope: zTaskScopeSchema.nullable(),
    skillId: z.string().nullable(),
    status: z.string(),
    successCriteria: z.string().nullable(),
    timezone: z.string().nullable().meta({ description: "The IANA zone the cron is read in; `null` is UTC." }),
    timezoneMode: zTimeZoneModeSchema.nullable().meta({ description: "`follow` when the zone is the user's own and moves with it; `null` is `fixed`." }),
    title: z.string(),
    updatedAt: z.number(),
    waitAfterRunMinutes: z.number().nullable().meta({ description: "Minutes a recurring task waits after each run ends before the next one starts." }),
});

export const zTaskRunSchema = z.object({
    completedAt: z.number().nullable(),
    computer: z
        .object({
            agent: z.string(),
            computer: z.string(),
            counts: z.object({ changed: z.number(), placesLeft: z.number().optional(), placesTaken: z.number().optional(), runLater: z.number() }).nullable(),
            folder: z.string(),
        })
        .nullable()
        .meta({
            description:
                "Where a run on the user's computer was, and what it left there in numbers: the files their rules let it change, those of them that something runs later, and how many worktrees the folder has and still takes.",
        }),
    error: z.string().nullable(),
    finalAnswer: z.string().nullable(),
    id: z.string(),
    origin: z.string(),
    round: z.number(),
    skipped: z.object({ count: z.number(), lastAt: z.number(), reason: z.string() }).nullable().meta({
        description: "Set for the status `skipped`: how many slots in a row passed without a run for the same reason. See `lastSkipReason` for the reasons.",
    }),
    startedAt: z.number(),
    status: z.string().meta({
        description:
            "running | passed | failed | error | cancelled | finished (an agent on the user's computer is done, and nothing checked the result) | skipped",
    }),
    threadId: z.string().nullable(),
});

export const zKnowledgeFileSchema = z.object({
    chunkCount: z.number().nullable(),
    createdAt: z.number(),
    error: z.string().nullable(),
    id: z.string(),
    mimeType: z.string(),
    name: z.string(),
    size: z.number(),
    status: z.string().meta({ description: "pending | processing | indexed | failed" }),
});

export const zKnowledgeHitSchema = z.object({
    chunkIndex: z.number(),
    content: z.string(),
    fileName: z.string(),
    pageNumber: z.number().optional().meta({ description: "The page the passage starts on (PDF and PPTX only)." }),
    score: z.number().meta({ description: "Reciprocal-rank-fusion score; comparable within one response only." }),
});

export const zMemorySchema = z.object({
    confidence: z.number().nullable(),
    createdAt: z.number(),
    id: z.string(),
    importance: z.number().nullable(),
    memory: z.string(),
    pinned: z.boolean(),
    type: z.string().meta({ description: "identity | preference | context | activity | experience" }),
    updatedAt: z.number().nullable(),
});

const zTriggerFilterOpSchema = z.enum(["equals", "not_equals", "contains", "starts_with", "exists", "not_exists"]);

const zTriggerFilterSchema = z.object({ op: zTriggerFilterOpSchema, path: z.string(), value: z.string().nullable() });

const zTriggerFilterRequestSchema = z.object({
    op: zTriggerFilterOpSchema,
    path: z.string().min(1).max(200),
    value: z.string().max(500).nullable().optional().meta({ description: "Omit or send `null` for `exists` and `not_exists`, as a read returns it." }),
});

export const zTriggerSchema = z.object({
    botComputer: z.boolean(),
    botId: z.string().nullable(),
    computerAgent: z.object({ agent: z.string(), computer: z.string(), folder: z.string() }).nullable().meta({
        description:
            "The coding agent on one of the user's own computers that works on each delivery, by name. Such a trigger is set up, changed and switched on in the app alone: the API refuses it. It can be deleted here.",
    }),
    createdAt: z.number(),
    cronExpression: z.string().nullable(),
    description: z.string().nullable(),
    enabled: z.boolean(),
    filters: z.array(zTriggerFilterSchema),
    id: z.string(),
    inputTemplate: z.string().nullable(),
    lastError: z.string().nullable(),
    lastTriggeredAt: z.number().nullable(),
    model: z.string(),
    name: z.string(),
    nextTriggerAt: z.number().nullable(),
    quietWhenEmpty: z.boolean(),
    systemPrompt: z.string().nullable(),
    timezone: z.string().nullable(),
    timezoneMode: zTimeZoneModeSchema.nullable(),
    triggerCount: z.number(),
    type: z.string().meta({ description: "schedule | webhook | event. Create and update here handle schedule and webhook triggers." }),
    updatedAt: z.number(),
    webhookSignatureScheme: z.string().nullable().meta({ description: "timestamped | native | gitlab-token, for a webhook trigger." }),
    workflow: z
        .object({ inputs: z.record(z.string(), z.string()), workflowId: z.string() })
        .nullable()
        .meta({ description: "The workflow the trigger starts instead of an agent. Setting it also needs the `workflows:write` scope." }),
});

export const zWorkflowSchema = z.object({
    description: z.string().nullable(),
    id: z.string(),
    inputs: z.record(z.string(), z.unknown()).nullable().meta({ description: "JSON Schema of the inputs a run takes; `null` when it takes none." }),
    results: z
        .array(z.object({ name: z.string(), schema: z.record(z.string(), z.unknown()).nullable() }))
        .meta({ description: "The entries of a finished run's `result`, with their JSON Schema when the workflow declares one." }),
    title: z.string(),
    updatedAt: z.number().nullable(),
});

export const zWorkflowRunSchema = z.object({
    completedAt: z.number().nullable(),
    error: z.string().nullable(),
    id: z.string(),
    origin: z.string().nullable().meta({ description: "manual | api | schedule | webhook | event" }),
    startedAt: z.number().nullable(),
    status: z.string().meta({ description: "pending (waits for a free place) | running | cancelling | completed | failed | cancelled" }),
    workflowId: z.string(),
});

export const zWorkflowRunDetailSchema = zWorkflowRunSchema.extend({
    inputs: z.record(z.string(), z.unknown()).nullable(),
    result: z.record(z.string(), z.unknown()).nullable().meta({ description: "The results by name, once the run has completed." }),
    steps: z.array(
        z.object({
            completedAt: z.number().nullable(),
            error: z.string().nullable(),
            id: z.string(),
            startedAt: z.number().nullable(),
            status: z.string().meta({ description: "pending | ready | running | waiting | completed | failed | skipped | cancelled" }),
            type: z.string(),
        }),
    ),
    waitingForAnswer: z.boolean().meta({ description: "A question waits for the owner, who answers it in the app." }),
});

export const zTriggerExecutionSchema = z.object({
    completedAt: z.number().nullable(),
    error: z.string().nullable(),
    id: z.string(),
    startedAt: z.number(),
    status: z.string().meta({
        description:
            "running | completed | failed | filtered (nothing ran; `error` says why) | stopped (a run on the user's computer was ended before it was done). What an agent on the user's computer completed was checked by nobody.",
    }),
    threadId: z.string().nullable(),
    workflowRunId: z.string().nullable(),
});

// ─── Requests ───────────────────────────────────────────────────────────────

export const zChatRequestSchema = z.object({
    clientMessageId: z
        .string()
        .min(1)
        .max(128)
        .regex(/^[\w-]+$/u)
        .optional()
        .meta({
            description:
                "Your id for this send (1-128 letters, digits, `_` or `-`), kept for 24 hours. A retry with the same id and the same request saves nothing again: it answers 200 with `duplicate: true` and the first send's ids, 409 `chat_start_in_progress` while the first send is still saving, or 422 `client_message_id_reused` when the id was used for a different request. Independent of the `Idempotency-Key` header.",
        }),
    fresh: z.boolean().optional().meta({
        description:
            "true: clear the thread's model context before this prompt, as `/clear` does in the app. Earlier messages stay in the thread and are not sent to the model. Only the thread's owner may (403 `forbidden`); 409 `conflict`, with nothing saved, while a reply is running or waits on a person, or the conversation is being condensed; 400 `invalid_request` for a group chat. No effect without `threadId`.",
    }),
    model: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .meta({ description: "A model id from GET /models with `chat: true`. Defaults to the first catalogue text model." }),
    prompt: z.string().min(1).max(100_000),
    reasoningEffort: z.int().min(0).max(100).optional().meta({
        description:
            "How much a reasoning model thinks, 0 to 100 (the app's slider offers 0, 25, 50, 75 and 100). Omit to use the thread's setting. A model that does not reason ignores it.",
    }),
    stream: z
        .boolean()
        .optional()
        .meta({ description: "true (default): return immediately with a stream token. false: block until the reply is complete and return its text." }),
    threadId: zIdSchema.optional().meta({ description: "Continue this thread. Omit to start a new one." }),
});

const zComputerPromptSchema = z.string().min(1).max(30_000).meta({
    description:
        "The message for the agent. It is not typed by the person, and marked so. It may not begin with `/`, nor name a skill as `$name` to Codex: that would run a command in the person's name.",
});
const zComputerSendIdSchema = zChatRequestSchema.shape.clientMessageId.meta({
    description:
        "Your id for this request (1-128 letters, digits, `_` or `-`), kept for 24 hours per key. A retry with the same id and the same request starts and sends nothing again: it answers 200 with `duplicate: true` and the first ids, or 422 `client_message_id_reused` for a different request. Independent of the `Idempotency-Key` header.",
});

export const zComputerChatRequestSchema = z.object({
    agentKey: z.string().min(1).max(128).meta({ description: "An agent of the computer, from GET /computers." }),
    clientMessageId: zComputerSendIdSchema,
    computerId: zIdSchema.meta({ description: "A computer from GET /computers." }),
    folderId: z.string().min(1).max(128).meta({ description: "The folder that agent is approved for there, from GET /computers." }),
    model: z.string().min(1).max(256).optional().meta({ description: "One of the agent's `models` from GET /computers. Omit for the agent's own choice." }),
    projectId: zIdSchema.optional().meta({ description: "File the chat under this project. Needed for a computer limited to some projects." }),
    prompt: zComputerPromptSchema,
});

export const zComputerMessageRequestSchema = z.object({ clientMessageId: zComputerSendIdSchema, prompt: zComputerPromptSchema });

export const zComputerSchema = z.object({
    agents: z.array(
        z.object({
            agentKey: z.string(),
            agentLabel: z.string(),
            folderId: z.string(),
            folderLabel: z.string(),
            models: z.array(z.object({ id: z.string(), name: z.string() })),
        }),
    ),
    id: z.string(),
    name: z.string(),
    online: z.boolean(),
    projectIds: z.array(z.string()).nullable().meta({ description: "The only projects the computer may be used in; `null` for any chat." }),
    startsFromKeys: z.boolean().meta({ description: "Its owner lets API keys start agents there, and its app is new enough." }),
});

export const zComputerSentSchema = z.object({
    duplicate: z.literal(true).optional().meta({ description: "A retry with the same `clientMessageId`: these are the first request's ids." }),
    messageId: z.string(),
    streamId: z.string().meta({ description: "The run's id." }),
    threadId: z.string(),
});

/** The refusals of such a message, by whether the agent had it by then (`acp/lib/origin.ts`). */
const codesOf = (reachedAgent: boolean): string =>
    Object.entries(ORIGIN_REFUSALS)
        .filter(([, refusal]) => refusal.reachedAgent === reachedAgent)
        .map(([code]) => `\`${code}\``)
        .join(", ");

const zComputerRunStatusSchema = z.enum(["accepted", "running", "waiting_on_person", "done", "stopped", "error"]);

export const zComputerRunSchema = z.object({
    error: z
        .object({
            code: z.string().meta({
                description: `The agent never got the message, so it can be sent again: \`not_sent\`, or a refusal (${codesOf(false)}). It had the message and may have changed files: ${codesOf(true)} (stopped, because it left the mode in which it asks), \`refusal\` (it declined), \`max_tokens\` and \`max_turn_requests\` (cut at a limit), \`lost\` (its answer did not arrive), \`usage_limit\`, \`interrupted\`, \`timeout\`, \`revoked\` or \`failed\` (also when the computer took the message and never said what came of it).`,
            }),
            message: z.string().meta({ description: "A fixed sentence for the code. What the computer itself said is in the chat, for the person." }),
        })
        .nullable(),
    status: zComputerRunStatusSchema,
    streamId: z.string(),
    text: z.string().nullable().meta({ description: "The reply, once the run is over; `null` before." }),
    threadId: z.string(),
});

export const zComputerStopSchema = z.object({
    delivered: z.boolean().meta({ description: "The computer was told, or had nothing to be told." }),
    status: zComputerRunStatusSchema,
    stopped: z.boolean(),
    streamId: z.string(),
});

export const zSkillRunRequestSchema = z.object({
    input: z.string().max(100_000).optional().meta({ description: "Text passed to the skill, as if typed after `/<slug>`." }),
    model: zChatRequestSchema.shape.model,
    stream: zChatRequestSchema.shape.stream,
    threadId: zChatRequestSchema.shape.threadId,
});

/** On a retry of a send with a `clientMessageId`: the ids are the first send's, and nothing was saved again. */
const zDuplicateFlagSchema = z
    .literal(true)
    .optional()
    .meta({ description: "A retry of a send with the same `clientMessageId`: these are the first send's ids, and nothing was saved again." });

export const zChatStartedSchema = z.object({
    duplicate: zDuplicateFlagSchema,
    messageId: z.string(),
    streamId: z.string(),
    streamToken: z.string().meta({ description: "Pass to POST /chat/stream. Valid for 30 minutes." }),
    threadId: z.string(),
});

export const zPendingRequestSchema = z.object({
    question: z.string().optional().meta({ description: "An `askUser` call's question." }),
    toolCallId: z.string(),
    toolName: z.string().nullable(),
});

export const zChatCompletedSchema = z.object({
    duplicate: zDuplicateFlagSchema,
    messageId: z.string(),
    pendingRequest: zPendingRequestSchema.optional().meta({
        description:
            "With `status: waiting_on_person`: what the run is waiting on. Only a person can answer it, in the app; read the reply from the thread's messages afterwards.",
    }),
    reasoning: z.string(),
    status: z.string().meta({
        description:
            "`done` on success; `waiting_on_person` when the run paused for an approval or a question (see `pendingRequest`); `interrupted` when the reply could not be followed to its end; otherwise why the generation stopped. For `interrupted`, and for a run that paused and was answered before this read ended, read the full reply from the thread's messages.",
    }),
    streamId: z.string().optional().meta({
        description:
            "The run's id: pass it to POST /threads/{threadId}/runs/{streamId}/stop to stop a run that is still going. Absent on a retry whose run's stream was already purged.",
    }),
    text: z.string(),
    threadId: z.string(),
});

export const zStreamRequestSchema = z.object({
    lastChunkIndex: z.int().min(0).optional().meta({ description: "Continue after this many chunks — the `lastChunkIndex` of a `resume` event." }),
    resumable: z.boolean().optional().meta({ description: "End a long stream with a `resume` event instead of a `relay_budget` error." }),
    streamToken: z.string().min(1).max(1000),
});

const zTimeZoneFields = {
    timezone: z.string().max(200).optional().meta({ description: "The IANA zone the cron is read in, such as `Europe/Berlin`. Defaults to UTC." }),
    timezoneMode: zTimeZoneModeSchema.optional().meta({
        description:
            "`follow` reads the cron in the user's own time zone (Settings, Account) and moves the schedule when that zone changes; send no `timezone` with it.",
    }),
};

export const zTaskCreateRequestSchema = z.object({
    // Read only to be refused in words (`tasks/worker.ts#requireMayStart`): left out here, it would be dropped and the chat agent would work the task.
    computerAgent: z
        .object({ agentKey: z.string().max(128), deviceId: z.string().max(128), folderId: z.string().max(128) })
        .optional()
        .meta({
            description: "Always refused: a task for an agent on the user's computer is set up in the app alone.",
        }),
    cronExpression: z.string().max(200).optional().meta({ description: "Five-field cron expression for a recurring task, read in `timezone`." }),
    dependsOn: z.array(zIdSchema).max(50).optional(),
    goalId: zIdSchema.optional(),
    instructions: z.string().min(1).max(20_000),
    maxRepairRounds: z.int().min(0).max(10).optional(),
    model: z.string().max(200).optional(),
    precheck: zPrecheckSchema.optional(),
    scope: zTaskScopeSchema.optional(),
    skillId: zIdSchema.optional(),
    successCriteria: z.string().max(5000).optional(),
    ...zTimeZoneFields,
    title: z.string().min(1).max(200),
    waitAfterRunMinutes: z.int().min(15).max(525_600).optional().meta({
        description:
            "Repeats this many minutes after each run ends, in place of `cronExpression`; send no `timezone` with it. The first run starts after one wait.",
    }),
});

const zTriggerFields = {
    botComputer: z
        .boolean()
        .optional()
        .meta({ description: "Scheduled triggers with a bot only: lets the bot use its computer. Takes effect once the trigger is enabled in the app." }),
    cronExpression: z
        .string()
        .max(200)
        .optional()
        .meta({ description: "Five-field cron expression, read in `timezone`, that runs at most hourly. Required for a schedule." }),
    filters: z
        .array(zTriggerFilterRequestSchema)
        .max(10)
        .optional()
        .meta({ description: "Webhook triggers only. Replaces the stored set; an empty array clears it." }),
    inputTemplate: z.string().max(100_000).optional().meta({
        description:
            "A schedule trigger: the message each run starts with. A webhook trigger: the prompt each delivery runs with, where {{payload}} is the whole body, {{body.path}} a JSON field, {{header.name}} a header and {{query.name}} a query parameter. Headers and the query are not signed, and a credential-looking name is never read. For a webhook, the prompt with every value at its longest (10,000 characters for the body, 2,000 for a field) must fit in 20,000 characters.",
    }),
    quietWhenEmpty: z.boolean().optional().meta({ description: "Scheduled triggers with a bot only: skip a run that has nothing to report." }),
    systemPrompt: z.string().max(100_000).optional(),
    ...zTimeZoneFields,
};

const zTriggerWorkflowRequestSchema = z.object({
    inputs: z
        .record(z.string().max(64), z.string().max(4000))
        .optional()
        .meta({ description: "The workflow's inputs as texts, read as their types. A webhook's may hold {{payload.path}}, a field of the JSON body." }),
    workflowId: zIdSchema,
});

const zWebhookPresetSchema = z.discriminatedUnion("provider", [
    z.object({
        event: z.enum(["pull_request_opened", "pull_request_merged", "pull_request_review_requested", "issue_assigned"]),
        provider: z.literal("github"),
    }),
    z.object({ event: z.enum(["merge_request_opened", "merge_request_merged"]), provider: z.literal("gitlab") }),
]);

export const zTriggerCreateRequestSchema = z.object({
    ...zTriggerFields,
    botId: zIdSchema.optional(),
    description: z.string().max(10_000).optional(),
    model: z.string().min(1).max(200),
    name: z.string().min(1).max(200),
    type: z.enum(["schedule", "webhook"]),
    webhookPreset: zWebhookPresetSchema
        .optional()
        .meta({ description: "Webhook triggers only. A provider and one of its events; sets the filters and the signature scheme, so send no `filters`." }),
    webhookSignatureScheme: z
        .enum(["timestamped", "native", "gitlab-token"])
        .optional()
        .meta({ description: "Webhook triggers only; fixed at creation. Defaults to `timestamped`; a `webhookPreset` fixes it to the provider's." }),
    workflow: zTriggerWorkflowRequestSchema.optional().meta({ description: "Starts this workflow instead of an agent. Not with a bot." }),
});

export const zTriggerUpdateRequestSchema = z.object({
    ...zTriggerFields,
    botId: zIdSchema.nullable().optional().meta({ description: "`null` clears the bot." }),
    description: z.string().max(10_000).nullable().optional().meta({ description: "`null` clears the description." }),
    model: z.string().min(1).max(200).optional(),
    name: z.string().min(1).max(200).optional(),
    workflow: zTriggerWorkflowRequestSchema.nullable().optional().meta({ description: "`null` turns the trigger back to its agent." }),
});

export const zWorkflowRunRequestSchema = z.object({
    inputs: z
        .record(z.string().max(64), z.unknown())
        .optional()
        .meta({ description: "The inputs the workflow declares (`GET /workflows/{workflowId}`). A text is read as its field's type." }),
});

export const zKnowledgeFileCreateRequestSchema = z.object({
    name: z.string().min(1).max(255),
    uploadId: z.string().min(1).max(200).meta({ description: "The id of a finished upload to /api/v1/uploads: the last segment of its `Location`." }),
});

export const zSearchQuerySchema = z.object({
    q: z.string().meta({ description: "Search text, 1-2000 characters." }),
});

export const zMemorySearchQuerySchema = zSearchQuerySchema.extend({
    limit: z.string().optional().meta({ description: "Most memories to return, 1-10 (default 10)." }),
});

export const zUsageQuerySchema = z.object({
    by: z
        .enum(["model", "project", "skill"])
        .optional()
        .meta({ description: "Also break the period down by model, project or skill. `model` covers at most 90 days." }),
    days: z.string().optional().meta({ description: "Length of the period in days, 1-365, today included. Default 30." }),
});

const zUsageTotals = {
    costMicrodollars: z.number().meta({ description: "Cost in millionths of a US dollar." }),
    replies: z.number(),
    tokens: z.number(),
};

const zUsageBreakdownCounts = {
    costMicrodollars: zUsageTotals.costMicrodollars,
    replies: z.number().optional(),
    requests: z.number().optional(),
    tokens: z.number(),
};

export const zUsageSchema = z.object({
    breakdown: z
        .object({
            by: z.enum(["model", "project", "skill"]),
            items: z.array(z.object({ ...zUsageBreakdownCounts, id: z.string().nullable(), name: z.string().nullable() })).meta({
                description:
                    "Costliest first. By model, an item has `requests` instead of `replies`: every model call the gateway served in the last `days` times 24 hours, titles and tool steps included, so it does not add up to `total`. An item with no `id` is what no project or skill accounts for, or the projects past the 100 costliest. A project the account can no longer open has no `name`.",
            }),
            truncated: z.boolean().meta({ description: "The period held more rows than one read takes: the oldest days are left out." }),
        })
        .nullable(),
    days: z.array(z.object({ ...zUsageTotals, date: z.string() })).meta({ description: "Days with at least one reply, oldest first." }),
    from: z.string(),
    limits: z
        .array(z.object({ kind: z.enum(["messages", "images", "videos", "audio"]), limit: z.number(), remaining: z.number(), resetsAt: z.number().nullable() }))
        .nullable()
        .meta({
            description:
                "What is left of today's limits, as a message sent with an API key is charged: by the account's own plan. The app charges a chat in a paid organization to that organization's higher limits, which are not listed. `resetsAt` is null for a limit not touched yet. `null` for an account with no daily limits.",
        }),
    to: z.string().meta({ description: "Today in the account's own time zone (its setting), which decides the day a reply counts on." }),
    total: z.object(zUsageTotals),
    trackingSince: z.string().nullable().meta({ description: "The first day usage was recorded for the account." }),
});

export const zMeSchema = z.object({
    apiKeyId: z.string(),
    scopes: z.array(z.string()),
    userId: z.string(),
});
