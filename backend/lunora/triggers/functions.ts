import { vTaskComputerAgent, vTaskComputerAgentInput, vTaskComputerRun } from "../tasks/validators";
import { deliveryStanding, endUnsent, nextComputerFrom, SWITCHED_OFF_DELIVERY } from "./computer";
import { checkedComputerAgent, requireMayUse } from "./computer-target";
import { MODEL_LOOKUP, parseCustomModelId } from "@neore/ai/models";
import { stripHiddenText } from "@neore/ai/utils";
import type { Infer } from "lunorash/server";

/**
 * Trigger CRUD functions.
 *
 * Exposed via cRPC for the frontend trigger settings page. Handles creating,
 * listing, updating, enabling/disabling, and deleting triggers.
 *
 * Internal functions are used by the schedule provider and webhook handler.
 */
import { LunoraError } from "lunorash/server";
import { v } from "lunorash/server";

import { api } from "../_generated/api";
import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import type { AgentOrigin } from "../chat/lib/follow-up-input";
import { throwPaused } from "../chat/lib/pause-scope";
import { rateLimitGuard } from "../lib/rate-limiter";
import { runAfterWithRetry } from "../lib/shard-scheduler";
import { CLEANUP_RETRY } from "../agent/thread-search-triggers";
import { heldInstallForShardWrite } from "../plugins/held-install";
import { refuseWhileErasing } from "../plugins/owner-shard";
import { isThreadLocked } from "../lib/thread-lock";
import { authAction, authMutation, authQuery, rateLimit } from "../lib/crpc";
import {
    CLAIM_PREFIX_BATCH,
    claimOnce,
    claimRow,
    hasClaim,
    holdClaim,
    holdTtlFrom,
    JOB_CLAIM_TTL_MS,
    recordClaimResult,
    releaseClaim,
    releaseClaimsWithPrefix,
    TRIGGER_CLAIM_TTL_MS,
    TRIGGER_DELIVERY_CLAIM_TTL_MS,
    TRIGGER_DELIVERY_SCOPE,
    TRIGGER_RUN_CLAIM_TTL_MS,
} from "../lib/claim-once";
import { encryptKey } from "../lib/encryption";
import { patchRow, withoutUndefined } from "../lib/patch";
import { deleteHeldTriggerRuns } from "./held-runs";
import type { PayloadFilter } from "./filters";
import { assertValidFilters, evaluateFilters, MAX_FILTER_VALUE_LENGTH, MAX_FILTERS, MAX_PATH_LENGTH, MAX_WEBHOOK_BODY_BYTES } from "./filters";
import type { WebhookPreset } from "./presets";
import { compileWebhookPreset } from "./presets";
import { webhookTemplateProblem } from "./webhook-template";
import { canBeQuiet } from "./quiet";
import type { TimeZoneMode } from "../lib/schedule-zone";
import { inPersonZone, resolveScheduleZone, vTimeZoneMode } from "../lib/schedule-zone";
import { resolveTimeZone } from "../lib/zoned-time";
import { findNextCronTime, isHourlyOrSlowerCronExpression, TRIGGER_BATCH_SIZE } from "./schedule";
import { deleteShardRoute, setShardRoute } from "../lib/shard-routes";
import { noteShardActivity, noteShardDue } from "../lib/shard-housekeeping";
import { queueMessengerDelivery } from "../notifications/messenger-delivery";
import { notifyQuietly } from "../notifications/notify";
import { MAX_LENGTH } from "../lib/validators";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { requireLiveSignIn } from "../auth/lib/live-sign-in";
import { LEFT_ORGANIZATION_MESSAGE } from "../auth/lib/organization-policy";
import { readApiKeyIdentity } from "../public-api/identity";
import { admitAccount, ANONYMOUS_TASKS_MESSAGE, chargeRound, DAILY_LIMIT_MESSAGE, dailyLimitEndsAt } from "../tasks/account";
import { isTaskModelAllowed } from "../tasks/logic";
import { advanceStreak, modelUnavailableMessage, pausedNoticeBody, runOutcome } from "./failure-streak";
import type { RunOutcome } from "./failure-streak";
import { assertAgentFollowUpPlace as assertFollowUpPlace } from "../chat/follow-up-cap";
import {
    armEventTrigger,
    assertConnectionWatchable,
    assertNewThreadsWatchable,
    assertThreadWatchable,
    assertWatcherCapacity,
    eventStateSwitchedOff,
    settleConnectorHold,
} from "./events";
import { normalizeEventSource, sameEventSource, watchesSomethingElse } from "./event-sources";
import { assertWorkflowRoutine, checkedWorkflowTarget } from "./workflow-target";
import { invalidatedState, normalizePrecheck, prunedUnreadable, samePrecheck, sourceKey, standingPrecheckReason, UNREADABLE_SOURCE_REASON } from "./precheck";
import type { EventSourceConfig, PrecheckConfig, WebhookSignatureScheme } from "./validators";
import { vEventSource, vPrecheck, vPrecheckInput, vTriggerWorkflow, vWebhookSignatureScheme } from "./validators";

// "event" stays in the union because existing rows carry it; removing a member is a breaking schema change.
export const triggerTypeSchema = v.union(v.literal("schedule"), v.literal("webhook"), v.literal("event"));

/**
 * A provider and one of its events: one object per provider, so a mismatched pair cannot be sent.
 * Written out because codegen reads the literals, not a table; the check below fails to compile when
 * this and `WEBHOOK_PRESETS` (`presets.ts`) drift apart.
 */
const vWebhookPreset = v.union(
    v.object({
        event: v.union(
            v.literal("pull_request_opened"),
            v.literal("pull_request_merged"),
            v.literal("pull_request_review_requested"),
            v.literal("issue_assigned"),
        ),
        provider: v.literal("github"),
    }),
    v.object({
        event: v.union(v.literal("merge_request_opened"), v.literal("merge_request_merged")),
        provider: v.literal("gitlab"),
    }),
);

type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

const presetValidatorMatchesTable: Equal<Infer<typeof vWebhookPreset>, WebhookPreset> = true;

// eslint-disable-next-line sonarjs/void-use -- type-level assertion; `void` only marks the binding as used.
void presetValidatorMatchesTable;

/** What an event trigger watches, as a client sends it. Written out because every string input is capped inline. */
const vEventSourceInput = v.union(
    v.object({
        contains: v.optional(v.string().max(MAX_LENGTH.short)),
        cooldownMinutes: v.optional(v.number()),
        intervalMinutes: v.optional(v.number()),
        kind: v.literal("page"),
        selector: v.optional(v.string().max(MAX_LENGTH.short)),
        url: v.string().max(MAX_LENGTH.url),
    }),
    v.object({ at: v.number(), kind: v.literal("time") }),
    v.object({
        cooldownMinutes: v.optional(v.number()),
        intervalMinutes: v.optional(v.number()),
        kind: v.literal("thread"),
        threadId: v.string().max(MAX_LENGTH.id),
    }),
    v.object({
        connectionId: v.string().max(MAX_LENGTH.id),
        cooldownMinutes: v.optional(v.number()),
        filter: v.optional(v.string().max(MAX_LENGTH.short)),
        intervalMinutes: v.optional(v.number()),
        kind: v.literal("connector"),
        provider: v.literal("gmail"),
    }),
);

type EventSourceInputMatchesTable = Equal<Infer<typeof vEventSourceInput>, Infer<typeof vEventSource>>;

const eventSourceInputMatchesTable: EventSourceInputMatchesTable = true;

// eslint-disable-next-line sonarjs/void-use -- type-level assertion; `void` only marks the binding as used.
void eventSourceInputMatchesTable;

type PrecheckInputMatchesTable = Equal<Infer<typeof vPrecheckInput>, PrecheckConfig>;

const precheckInputMatchesTable: PrecheckInputMatchesTable = true;

// eslint-disable-next-line sonarjs/void-use -- type-level assertion; `void` only marks the binding as used.
void precheckInputMatchesTable;

/**
 * The option as it is stored: normalized, and every thread new to it (`stored` is what the routine has) one the caller may read.
 */
const checkedPrecheck = async (
    context: Pick<MutationCtx, "db">,
    config: PrecheckConfig,
    type: Doc<"triggers">["type"],
    userId: string,
    stored?: PrecheckConfig,
): Promise<PrecheckConfig> => {
    const normalized = normalizePrecheck(config, type);

    await assertNewThreadsWatchable(context, normalized.sources, stored?.sources, userId);

    return normalized;
};

/** The columns that say a routine checks first: the option, and the marker the cap on switched-on watchers counts by index. Written together, always. */
const precheckColumns = (precheck: PrecheckConfig | undefined): { checksFirst: true | undefined; precheck: PrecheckConfig | undefined } => {
    return { checksFirst: precheck === undefined ? undefined : true, precheck };
};

/** A `custom:<provider>/<model>` names one of the caller's own endpoints; a missing, disabled or browser-only one would fail every run. */
export const assertCustomModelRunnable = async (context: Pick<MutationCtx, "runQuery">, model: string, userId: string): Promise<void> => {
    const custom = parseCustomModelId(model);

    if (custom && !(await context.runQuery(internal.chat.custom_providers.isCustomProviderRunnable, { providerId: custom.providerId, userId }))) {
        throw new LunoraError("BAD_REQUEST", "That custom endpoint is missing, disabled or only reachable from your browser.");
    }
};

/**
 * The event condition a trigger is saved with. Only an event trigger has one, and it must: the shape is checked
 * and normalised (`normalizeEventSource`), and a thread must be one the caller may read.
 */
export const checkedEventSource = async (
    context: Pick<MutationCtx, "db">,
    source: EventSourceConfig | undefined,
    type: Doc<"triggers">["type"],
    userId: string,
    now: number,
): Promise<EventSourceConfig | undefined> => {
    if (type !== "event") {
        if (source !== undefined) {
            throw new LunoraError("BAD_REQUEST", "Only an event trigger has an event source.");
        }

        return undefined;
    }

    if (source === undefined) {
        throw new LunoraError("BAD_REQUEST", "An event trigger needs something to watch: a page, a time, a thread or a connected account.");
    }

    const normalized = normalizeEventSource(source, now);

    if (normalized.kind === "thread") {
        await assertThreadWatchable(context, normalized.threadId, userId);
    } else if (normalized.kind === "connector") {
        await assertConnectionWatchable(context, normalized.connectionId, userId, now);
    }

    return normalized;
};

/**
 * A schedule must be a 5-field cron that fires at most hourly. An unchecked
 * expression fires every minute (`getNextCronTime` reads garbage as a wildcard),
 * and each run is a paid agent turn.
 */
export const assertCronExpression = (cronExpression: string): void => {
    if (!isHourlyOrSlowerCronExpression(cronExpression)) {
        throw new LunoraError(
            "BAD_REQUEST",
            'Schedule must be a 5-field cron expression (read in the trigger time zone, UTC by default) that runs at most hourly, e.g. "0 9 * * 1"',
        );
    }
};

/** Only a schedule is read in a zone, so nothing else can follow one. */
const assertModeFits = (mode: TimeZoneMode | undefined, type: Doc<"triggers">["type"]): void => {
    if (mode === "follow" && type !== "schedule") {
        throw new LunoraError("BAD_REQUEST", "Only a scheduled trigger can follow your time zone.");
    }
};

/**
 * The next run to arm when a schedule trigger is enabled. Nothing else sets `nextTriggerAt` before the
 * first run, and the due query only matches a set value, so an enabled trigger without one never fired.
 * A stored time already in the past is stale on the way from disabled to enabled: a disabled trigger keeps
 * whatever time it had, and enabling must not run it at once. An enabled trigger's due time is still live
 * (the tick has not run it yet), so it is kept. `undefined` when there is no such run: it is never stored as a due time.
 */
const firstRunOf = (trigger: Doc<"triggers">, now: number): number | undefined =>
    trigger.type === "schedule" && trigger.cronExpression && (trigger.nextTriggerAt === undefined || (trigger.enabled !== true && trigger.nextTriggerAt < now))
        ? findNextCronTime(trigger.cronExpression, now, trigger.timezone)
        : undefined;

/**
 * The filters to store: validated, webhook triggers only, and `undefined` for
 * none (an empty set is stored as no field, so the row stays as it was).
 */
const checkedFilters = (filters: PayloadFilter[] | undefined, type: Doc<"triggers">["type"]): PayloadFilter[] | undefined => {
    if (!filters || filters.length === 0) {
        return undefined;
    }

    if (type !== "webhook") {
        throw new LunoraError("BAD_REQUEST", "Only a webhook trigger has payload filters.");
    }

    assertValidFilters(filters);

    return filters;
};

/**
 * The filters and signature scheme a new trigger is stored with, after every check
 * that belongs to the webhook-only arguments. A provider preset supplies both, so it
 * may not come with `filters`, and an explicit scheme must be the provider's: a
 * mismatch would verify the sender with the wrong credential. A webhook without a
 * preset is "timestamped" unless it names a scheme; other types store neither.
 */
export const webhookSetup = (
    args: { filters?: PayloadFilter[]; webhookPreset?: WebhookPreset; webhookSignatureScheme?: WebhookSignatureScheme },
    type: Doc<"triggers">["type"],
): { filters: PayloadFilter[] | undefined; webhookSignatureScheme: WebhookSignatureScheme | undefined } => {
    if (type !== "webhook") {
        if (args.webhookSignatureScheme !== undefined) {
            throw new LunoraError("BAD_REQUEST", "Only a webhook trigger has a signature scheme.");
        }

        if (args.webhookPreset) {
            throw new LunoraError("BAD_REQUEST", "Only a webhook trigger has a provider preset.");
        }

        return { filters: checkedFilters(args.filters, type), webhookSignatureScheme: undefined };
    }

    if (!args.webhookPreset) {
        return { filters: checkedFilters(args.filters, type), webhookSignatureScheme: args.webhookSignatureScheme ?? "timestamped" };
    }

    if (args.filters && args.filters.length > 0) {
        throw new LunoraError("BAD_REQUEST", "A provider preset sets its own filters. Leave the filters out.");
    }

    const compiled = compileWebhookPreset(args.webhookPreset);

    if (args.webhookSignatureScheme !== undefined && args.webhookSignatureScheme !== compiled.scheme) {
        throw new LunoraError("BAD_REQUEST", "The signature scheme does not match the provider.");
    }

    return { filters: compiled.filters, webhookSignatureScheme: compiled.scheme };
};

/**
 * The options only a scheduled bot routine can have, checked on the state the
 * routine ends up in: its computer, and posting only when there is something to
 * report. A webhook payload is untrusted input, so it never drives a shell and
 * is never skipped. Both flags share one eligibility rule (`canBeQuiet`).
 */
export const assertBotRoutineOptions = (routine: {
    botComputer: boolean;
    /**
     * The routine's bot has its computer on, so the flag can do something. A flag the bot can no longer use is not a conflict with check first:
     * the owner cannot see or turn off the switch of a computer the bot does not have. Defaults to `botComputer`.
     */
    botComputerUsable?: boolean;
    botId: string | undefined;
    /** The routine checks sources first (`triggers/precheck.ts`). */
    precheck?: boolean;
    quietWhenEmpty: boolean;
    type: Doc<"triggers">["type"];
}): void => {
    for (const [requested, ability] of [
        [routine.botComputer, "use the bot's computer"],
        [routine.quietWhenEmpty, "be quiet when it has nothing to report"],
    ] as const) {
        if (requested && !canBeQuiet(routine)) {
            throw new LunoraError("BAD_REQUEST", routine.botId ? `Only a scheduled routine can ${ability}.` : `Only a routine with a bot can ${ability}.`);
        }
    }

    // What a check reads from a page, or from a thread another person wrote in, reaches the run as data. A run with the bot's computer has
    // shell and file tools and no one to approve them, so that text must never reach it: a webhook payload never drives a shell for the same reason.
    // A quiet routine skips a slot when the workspace was quiet, whatever its sources did: a change in one would wait for a busy day.
    if (routine.quietWhenEmpty && routine.precheck === true) {
        throw new LunoraError(
            "BAD_REQUEST",
            "A routine that checks first cannot be quiet when it has nothing to report: its sources already decide when it runs. Turn one of them off.",
        );
    }

    if ((routine.botComputerUsable ?? routine.botComputer) && routine.precheck === true) {
        throw new LunoraError(
            "BAD_REQUEST",
            "A routine that checks first cannot use the bot's computer: text from a page or a shared thread must never drive a shell. Turn one of them off.",
        );
    }
};

// ============================================================================
// cRPC-exposed queries/mutations (authenticated)
// ============================================================================

/** List all triggers for the current user */
const vGetTriggersOutput = v.array(
    v.object({
        _creationTime: v.number(),
        _id: v.string(),
        botComputer: v.boolean(),
        botId: v.union(v.string(), v.null()),
        // The agent on one of the person's own computers that works on each delivery, by the names of when it was chosen.
        computerAgent: v.union(vTaskComputerAgent, v.null()),
        createdAt: v.number(),
        createdBy: v.union(v.literal("agent"), v.null()),
        cronExpression: v.union(v.string(), v.null()),
        deliverTo: v.union(v.id("messengerConnections"), v.null()),
        description: v.union(v.string(), v.null()),
        enabled: v.boolean(),
        eventSource: v.union(vEventSource, v.null()),
        // How the watcher is doing, for the list: when it last looked, when it last fired, how many checks in a row failed.
        eventStatus: v.union(
            v.object({ checkedAt: v.union(v.number(), v.null()), checkFailures: v.number(), firedAt: v.union(v.number(), v.null()) }),
            v.null(),
        ),
        filters: v.array(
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
                value: v.union(v.string(), v.null()),
            }),
        ),
        inputTemplate: v.union(v.string(), v.null()),
        lastError: v.union(v.string(), v.null()),
        lastTriggeredAt: v.union(v.number(), v.null()),
        model: v.string(),
        name: v.string(),
        nextTriggerAt: v.union(v.number(), v.null()),
        // "Check first" (`triggers/precheck.ts`): the sources and the model gate. The cursors (`precheckState`) are never returned.
        precheck: v.union(vPrecheck, v.null()),
        quietWhenEmpty: v.boolean(),
        searchMode: v.union(v.string(), v.null()),
        sourceThreadId: v.union(v.string(), v.null()),
        systemPrompt: v.union(v.string(), v.null()),
        timezone: v.union(v.string(), v.null()),
        timezoneMode: v.union(vTimeZoneMode, v.null()),
        triggerCount: v.number(),
        type: v.string(),
        updatedAt: v.number(),
        // While a rotation's overlap lasts: when the previous secret stops working. Never the secret itself.
        webhookPreviousSecretExpiresAt: v.union(v.number(), v.null()),
        webhookSignatureScheme: v.union(vWebhookSignatureScheme, v.null()),
        workflow: v.union(vTriggerWorkflow, v.null()),
    }),
);

export const getTriggers = authQuery.output(v.from(vGetTriggersOutput)).query(async ({ ctx: context }): Promise<Infer<typeof vGetTriggersOutput>> => {
    const { userId } = context.user;
    const { now } = context;

    const userTriggers = await context.db
        .query("triggers")
        .withIndex("by_userId_organizationId", (q) => q.eq("userId", userId))
        .collect();

    return userTriggers.map((t) => {
        return {
            _creationTime: t._creationTime,
            _id: t._id as string,
            botComputer: t.botComputer === true,
            botId: t.botId ?? null,
            computerAgent: t.computerAgent ?? null,
            createdAt: t.createdAt,
            createdBy: t.createdBy ?? null,
            cronExpression: t.cronExpression ?? null,
            deliverTo: t.deliverTo ?? null,
            description: t.description ?? null,
            enabled: t.enabled === true,
            eventSource: t.eventSource ?? null,
            eventStatus:
                t.type === "event"
                    ? { checkedAt: t.eventState?.checkedAt ?? null, checkFailures: t.eventState?.checkFailures ?? 0, firedAt: t.eventState?.firedAt ?? null }
                    : null,
            filters: (t.filters ?? []).map((filter) => {
                return { op: filter.op, path: filter.path, value: filter.value ?? null };
            }),
            inputTemplate: t.inputTemplate ?? null,
            lastError: t.lastError ?? null,
            lastTriggeredAt: t.lastTriggeredAt ?? null,
            model: t.model,
            name: t.name,
            nextTriggerAt: t.nextTriggerAt ?? null,
            precheck: t.precheck ?? null,
            quietWhenEmpty: t.quietWhenEmpty === true,
            searchMode: t.searchMode ?? null,
            sourceThreadId: t.sourceThreadId ?? null,
            systemPrompt: t.systemPrompt ?? null,
            timezone: t.timezone ?? null,
            timezoneMode: t.timezoneMode ?? null,
            triggerCount: t.triggerCount ?? 0,
            type: t.type,
            updatedAt: t.updatedAt,
            webhookPreviousSecretExpiresAt:
                t.webhookPreviousSecret !== undefined && (t.webhookPreviousSecretExpiresAt ?? 0) > now ? (t.webhookPreviousSecretExpiresAt ?? null) : null,
            webhookSignatureScheme: t.type === "webhook" ? (t.webhookSignatureScheme ?? "timestamped") : null,
            workflow: t.workflow ?? null,
        };
    });
});

/** A prompt field without hidden characters; one that was only those is refused rather than stored empty. */
export const cleanPromptField = <T extends string | undefined>(value: T, label: string): T => {
    if (value === undefined) {
        return value;
    }

    const { removed, text } = stripHiddenText(value);

    if (removed > 0 && text.trim() === "") {
        throw new LunoraError("BAD_REQUEST", `${label} is empty after removing hidden characters`);
    }

    return text as T;
};

/**
 * A webhook's Input Template is its prompt. A template that could render past the prompt limit with long values would
 * refuse those deliveries, so it is refused when it is saved (`longestWebhookPrompt` in `webhook-template.ts`).
 */
export const assertWebhookTemplateFits = (type: string, template: string | undefined): void => {
    const problem = type === "webhook" && template !== undefined ? webhookTemplateProblem(template) : undefined;

    if (problem !== undefined) {
        throw new LunoraError("BAD_REQUEST", problem);
    }
};

export const triggerCreateFields = {
    botComputer: v.optional(v.boolean()),
    botId: v.optional(v.string().max(MAX_LENGTH.id)),
    cronExpression: v.optional(v.string().max(MAX_LENGTH.short)),
    description: v.optional(v.string().max(MAX_LENGTH.long)),
    // Event triggers only: what to watch (a page, a moment, a thread). Required for an event trigger.
    eventSource: v.optional(vEventSourceInput),
    // Webhook triggers only. The whole set replaces the stored one; an empty array clears it.
    // At most MAX_FILTERS entries; `assertValidFilters` checks the rest of the grammar.
    filters: v.optional(
        v
            .array(
                v.object({
                    op: v.union(
                        v.literal("equals"),
                        v.literal("not_equals"),
                        v.literal("contains"),
                        v.literal("starts_with"),
                        v.literal("exists"),
                        v.literal("not_exists"),
                    ),
                    path: v.string().max(MAX_PATH_LENGTH),
                    value: v.optional(v.string().max(MAX_FILTER_VALUE_LENGTH)),
                }),
            )
            .check((value) => value.length <= MAX_FILTERS, { message: `at most ${String(MAX_FILTERS)} payload filters` }),
    ),
    inputTemplate: v.optional(v.string().max(MAX_LENGTH.document)),
    model: v.string().max(MAX_LENGTH.short),
    name: v.string().max(MAX_LENGTH.short),
    // Scheduled routines only. Looks at these sources first and runs the agent only when one changed (`triggers/precheck.ts`); unset means off.
    precheck: v.optional(vPrecheckInput),
    // Bot routines only. Skips a run that has nothing to report (`triggers/quiet.ts`); unset means off.
    quietWhenEmpty: v.optional(v.boolean()),
    searchMode: v.optional(v.string().max(MAX_LENGTH.short)),
    systemPrompt: v.optional(v.string().max(MAX_LENGTH.document)),
    timezone: v.optional(v.string().max(MAX_LENGTH.short)),
    // Scheduled triggers only. `follow` reads the cron in the caller's own time zone and moves with it; it takes no `timezone`.
    timezoneMode: v.optional(vTimeZoneMode),
    type: v.from(triggerTypeSchema),
    // Webhook triggers only. Compiles to the event's filters and the provider's scheme; takes no `filters`.
    webhookPreset: v.optional(vWebhookPreset),
    // Webhook triggers only; unset means "timestamped". Fixed at creation, with the secret.
    webhookSignatureScheme: v.optional(vWebhookSignatureScheme),
    // Starts this workflow of the caller's instead of an agent (`triggers/workflow-target.ts`).
    workflow: v.optional(vTriggerWorkflow),
};

/** The plugin link a trigger carries when an install created it. */
export interface TriggerPluginLink {
    pluginInstallId: string;
    pluginMarker: string;
}

/** What a trigger is created from: the fields `createTrigger` takes, with the type already read. */
export interface TriggerDefinitionInput {
    botComputer?: boolean;
    botId?: string;
    /** Only ever passed for the person's own sign-in (`computer-target.ts#requireMayUse`). */
    computerAgent?: { agentKey: string; deviceId: string; folderId: string };
    cronExpression?: string;
    description?: string;
    eventSource?: EventSourceConfig;
    filters?: PayloadFilter[];
    inputTemplate?: string;
    model: string;
    name: string;
    precheck?: PrecheckConfig;
    quietWhenEmpty?: boolean;
    searchMode?: string;
    systemPrompt?: string;
    timezone?: string;
    timezoneMode?: TimeZoneMode;
    type: Doc<"triggers">["type"];
    webhookPreset?: WebhookPreset;
    webhookSignatureScheme?: WebhookSignatureScheme;
    workflow?: { inputs?: Record<string, string>; projectId: string };
}

/**
 * Switches on an event trigger `insertTrigger` just made, as `setTriggerEnabled` does for a person: the capacity check, a fresh
 * baseline, the first look, and the shard's wake-up. Without it a reminder would sit disabled and never fire.
 */
const switchOnNewEventTrigger = async (context: MutationCtx, triggerId: Id<"triggers">, userId: string, now: number): Promise<void> => {
    const trigger = await context.db.get("triggers", triggerId);

    if (!trigger || trigger.userId !== userId || trigger.type !== "event") {
        throw new LunoraError("NOT_FOUND", "Trigger not found");
    }

    await assertWatcherCapacity(context, userId);

    const eventArm = armEventTrigger(trigger, now);

    await context.db.patch("triggers", triggerId, { enabled: true, enabledAt: now, failureStreak: 0, updatedAt: now, ...eventArm });
    await noteShardDue(context, eventArm.nextTriggerAt, userId);
};

/** Switching a reminder the assistant made back on takes one of the person's places for its follow-ups, as creating one does. */
const assertAgentFollowUpPlace = async (context: Pick<MutationCtx, "db">, trigger: Doc<"triggers">): Promise<void> => {
    if (trigger.createdBy === "agent") {
        await assertFollowUpPlace(context, trigger.userId);
    }
};

/**
 * The one way a trigger is created: `createTrigger` and an agent's approved reminder (`chat/follow-ups.ts`) both come here, so
 * the model, schedule, event source, prompt and bot rules cannot differ between them. The row starts DISABLED; `armed` (an event
 * trigger only) switches it on in the same write. An install of a plugin passes `plugin`, which links the row to it.
 */
export const insertTrigger = async (
    context: MutationCtx,
    {
        agentOrigin,
        armed,
        byKey,
        now,
        organizationId,
        userId,
    }: { agentOrigin?: AgentOrigin; armed?: boolean; byKey?: boolean; now: number; organizationId?: string; userId: string },
    args: TriggerDefinitionInput,
    plugin?: TriggerPluginLink,
    // The route is a `.global()` write the shard transaction cannot take back. A caller that may still throw after this call hands it to a
    // job (`writeTriggerRoute`) that commits with the shard. Only for a row that is created disabled, which answers nothing until then.
    options: { routeInJob?: boolean } = {},
): Promise<{ plaintextSecret: string | undefined; triggerId: Id<"triggers"> }> => {
    const triggerType = args.type;

    await assertCustomModelRunnable(context, args.model, userId);

    assertModeFits(args.timezoneMode, triggerType);

    const { timezone, timezoneMode } = await resolveScheduleZone(context, userId, args);

    if (args.cronExpression !== undefined || triggerType === "schedule") {
        assertCronExpression(args.cronExpression ?? "");
    }

    // Generate webhook secret for webhook triggers
    const plaintextSecret = triggerType === "webhook" ? crypto.randomUUID() : undefined;
    // Encrypt the secret before storing — only the encrypted form is persisted
    const webhookSecret = plaintextSecret ? await encryptKey(plaintextSecret, "tool-keys") : undefined;

    // A routine can only name a bot the caller owns; a foreign id is a refusal, not a silent plain routine.
    const createBot = args.botId ? await context.runQuery(internal.bots.functions.getBotForRun, { botId: args.botId, userId }) : null;

    if (args.botId && !createBot) {
        throw new LunoraError("NOT_FOUND", "Bot not found");
    }

    // The bot's model is the one the run uses, so it is checked like the trigger's own.
    if (createBot) await assertCustomModelRunnable(context, createBot.model, userId);

    assertBotRoutineOptions({
        botComputer: args.botComputer === true,
        botComputerUsable: args.botComputer === true && createBot?.computerEnabled === true,
        botId: args.botId,
        precheck: args.precheck !== undefined,
        quietWhenEmpty: args.quietWhenEmpty === true,
        type: triggerType,
    });

    const { filters, webhookSignatureScheme } = webhookSetup(args, triggerType);
    const eventSource = await checkedEventSource(context, args.eventSource, triggerType, userId, now);
    const precheck = args.precheck === undefined ? undefined : await checkedPrecheck(context, args.precheck, triggerType, userId);

    const workflow = await checkedWorkflowTarget(context, args.workflow, {
        botId: args.botId,
        precheck: precheck !== undefined,
        quietWhenEmpty: args.quietWhenEmpty === true,
        readsMail: eventSource?.kind === "connector",
        userId,
    });

    // Checked as stored: removing hidden characters can join a placeholder (`{{pay\u{200B}load}}`) that was not one before.
    const inputTemplate = cleanPromptField(args.inputTemplate, "The input");

    assertWebhookTemplateFits(triggerType, inputTemplate);

    if (args.computerAgent !== undefined && (agentOrigin !== undefined || plugin !== undefined)) {
        throw new LunoraError("BAD_REQUEST", "Only you yourself can have a webhook start an agent on your computer.");
    }

    const computerAgent = await checkedComputerAgent(context, userId, args.computerAgent, {
        instructions: inputTemplate,
        routine: {
            botId: args.botId,
            precheck: precheck !== undefined,
            quietWhenEmpty: args.quietWhenEmpty === true,
            type: triggerType,
            workflow: workflow !== undefined,
        },
    });

    const inserted = await context.db.insert("triggers", {
        // A routine that checks first never keeps the flag: if the bot can use its computer the two are refused above, and if it cannot the flag is stale.
        botComputer: args.botComputer === true && precheck === undefined ? true : undefined,
        botId: args.botId as Id<"bots"> | undefined,
        computerAgent,
        createdAt: now,
        cronExpression: args.cronExpression,
        description: args.description,
        // A person's trigger starts disabled and is switched on by `setTriggerEnabled`; an approved reminder asks for `armed` below.
        enabled: false,
        eventSource,
        filters,
        inputTemplate,
        model: args.model,
        name: args.name,
        // The creator's verified active organization caps the runs' tools. Triggers created before this column was written have
        // none and run in the personal space.
        organizationId,
        pluginInstallId: plugin?.pluginInstallId,
        pluginMarker: plugin?.pluginMarker,
        ...precheckColumns(precheck),
        quietWhenEmpty: args.quietWhenEmpty === true ? true : undefined,
        searchMode: args.searchMode,
        systemPrompt: cleanPromptField(args.systemPrompt, "The system prompt"),
        timezone,
        timezoneMode,
        triggerCount: 0,
        type: triggerType,
        updatedAt: now,
        userId,
        webhookSecret,
        webhookSignatureScheme,
        workflow,
        // The chat agent proposed it and the person approved it (`chat/follow-ups.ts`); the label and the source chat are all this marks.
        ...(agentOrigin && { createdBy: "agent" as const, sourceThreadId: agentOrigin.sourceThreadId, sourceToolCallId: agentOrigin.sourceToolCallId }),
        ...(agentOrigin?.fromComputer && { fromComputer: true as const }),
        ...(byKey === true && { byKey }),
    });

    // `db.insert` returns the branded id STRING, not a row and not an array. The
    // `Array.isArray(...)` narrowing produced an `any` branch, which is the only
    // reason `.id` compiled — at runtime it read `.id` off a string, so
    // `createTrigger` returned `{ triggerId: undefined }`. Fourth site with this
    // shape (see also workflow/presence, system-prompts, messenger).
    const triggerId = inserted;

    // An approved reminder is switched on in the same transaction, as `setTriggerEnabled` does for a person. Its checks (the
    // watcher capacity, the arming) can refuse, so they run BEFORE the route below.
    if (armed === true) {
        await switchOnNewEventTrigger(context, triggerId, userId, now);
    }

    // A webhook names only the trigger; this is how it finds the shard. The route is a GLOBAL write that no shard transaction can
    // take back, so it is the last write and nothing that can refuse follows it.
    if (options.routeInJob === true) {
        await runAfterWithRetry(context.scheduler, 0, internal.triggers.functions.writeTriggerRoute, { triggerId }, CLEANUP_RETRY);
    } else {
        await setShardRoute(context, "trigger", inserted as string, userId);
    }

    return { plaintextSecret, triggerId };
};

/**
 * Writes the shard route of a trigger `insertTrigger` made with `routeInJob`, after that write committed. A trigger that is gone
 * (the mutation rolled back, or it was deleted since) gets none. Writing the route again changes nothing.
 */
export const writeTriggerRoute = internalMutation
    .input({ triggerId: v.string().max(200) })
    .output(v.null())
    .mutation(async ({ args: { triggerId }, ctx }) => {
        const trigger = await ctx.db.get("triggers", triggerId as Id<"triggers">);

        if (trigger !== null) {
            await setShardRoute(ctx, "trigger", triggerId, trigger.userId, { primary: true });
        }

        return null;
    });

/** Whether an API key makes this request (`triggers.byKey`). */
const isAskedByKey = async (ctx: Pick<MutationCtx, "auth"> & { user: { userId: string } }): Promise<boolean> =>
    readApiKeyIdentity(await ctx.auth.getIdentity(), ctx.user.userId) !== null;

/** Create a new trigger */
export const createTrigger = authMutation
    .use(rateLimit("triggers/create"))
    .input({
        ...triggerCreateFields,
        // Webhook triggers only: an agent on one of the caller's own computers works on each delivery (`triggers/computer-target.ts`). No plugin and no agent can say this.
        computerAgent: v.optional(vTaskComputerAgentInput),
    })
    .output(v.object({ triggerId: v.string(), webhookSecret: v.optional(v.string()) }))
    .mutation(async ({ args, ctx: context }) => {
        const { userId } = context.user;

        await requireMayUse(context, args);

        // `v.from(zodSchema)` surfaces the field as `unknown` on the args type, so
        // re-parse here to recover the `"schedule" | "webhook" | "event"` union the
        // `triggers` table declares.
        const triggerType = triggerTypeSchema.parse(args.type);

        if (triggerType === "webhook") {
            // The secret outlives the sign-in. Before the insert, whose route is a write no refusal takes back.
            await requireLiveSignIn(context, { apiKey: "allowed" });
        }

        const { plaintextSecret, triggerId } = await insertTrigger(
            context,
            { byKey: await isAskedByKey(context), now: context.now, organizationId: context.user.activeOrganization?.id, userId },
            { ...args, type: triggerType },
        );

        // Return the plaintext secret once so the user can configure their webhook sender.
        // It is never returned again — only the encrypted form is stored.
        context.log.event("triggers.create_trigger", { hasWebhookSecret: plaintextSecret !== undefined, type: triggerType });

        return {
            triggerId: triggerId as string,
            ...(plaintextSecret && { webhookSecret: plaintextSecret }),
        };
    });

/**
 * Creates a trigger for a plugin install. Called from an action. A trigger with the same marker is returned as it is, so a
 * retried install makes no second copy and spends no rate-limit budget on the re-find. A webhook secret is returned once, when the
 * trigger is created; a re-found trigger returns none, so the install must say the secret was already issued.
 */
export const createPluginTrigger = internalMutation
    .input({
        ...triggerCreateFields,
        // The install generation the caller started under: a create under an older one is refused.
        generation: v.optional(v.number()),
        plan: v.optional(v.string().max(MAX_LENGTH.short)),
        pluginInstallId: v.string().max(MAX_LENGTH.id),
        pluginMarker: v.string().max(MAX_LENGTH.short),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.object({ triggerId: v.string(), webhookSecret: v.optional(v.string()) }))
    .mutation(async ({ args: { generation, plan, pluginInstallId, pluginMarker, userId, ...fields }, ctx }) => {
        const existing = await ctx.db
            .query("triggers")
            .withIndex("by_plugin_marker", (q) => q.eq("pluginMarker", pluginMarker))
            .first();

        if (existing) {
            if (existing.userId !== userId) {
                throw new LunoraError("FORBIDDEN", "That plugin trigger belongs to another account");
            }

            return { triggerId: existing._id as string };
        }

        await refuseWhileErasing(ctx, userId);

        // A stale action (its lease taken over) must not start a new child: the one it made would be lost to the new holder.
        if (generation !== undefined) {
            await heldInstallForShardWrite(ctx, pluginInstallId as Id<"pluginInstalls">, generation);
        }

        await rateLimitGuard({ ...ctx, rateLimitKey: "triggers/create", user: { plan, userId } } as never);

        const type = triggerTypeSchema.parse(fields.type);

        if (type === "webhook") {
            await requireLiveSignIn(ctx);
        }

        const { plaintextSecret, triggerId } = await insertTrigger(ctx, { now: ctx.now, userId }, { ...fields, type }, { pluginInstallId, pluginMarker });

        ctx.log.event("triggers.create_trigger", { hasWebhookSecret: plaintextSecret !== undefined, type });

        return { triggerId: triggerId as string, ...(plaintextSecret && { webhookSecret: plaintextSecret }) };
    });

/** Update an existing trigger */
export const updateTrigger = authMutation
    .use(rateLimit("triggers/update"))
    .input({
        botComputer: v.optional(v.boolean()),
        // `null` clears the bot; `undefined` leaves it as it is.
        botId: v.optional(v.union(v.string().max(MAX_LENGTH.id), v.null())),
        // `null` turns the trigger back to an agent of ours; `undefined` leaves it as it is, so a client that does not know the field keeps it.
        computerAgent: v.optional(v.union(vTaskComputerAgentInput, v.null())),
        cronExpression: v.optional(v.string().max(MAX_LENGTH.short)),
        // `null` clears the description; `undefined` leaves it as it is.
        description: v.optional(v.union(v.string().max(MAX_LENGTH.long), v.null())),
        // Event triggers only. Watching something else starts over: the next check records a new baseline.
        eventSource: v.optional(vEventSourceInput),
        // Webhook triggers only. The whole set replaces the stored one; an empty array clears it.
        // At most MAX_FILTERS entries; `assertValidFilters` checks the rest of the grammar.
        filters: v.optional(
            v
                .array(
                    v.object({
                        op: v.union(
                            v.literal("equals"),
                            v.literal("not_equals"),
                            v.literal("contains"),
                            v.literal("starts_with"),
                            v.literal("exists"),
                            v.literal("not_exists"),
                        ),
                        path: v.string().max(MAX_PATH_LENGTH),
                        value: v.optional(v.string().max(MAX_FILTER_VALUE_LENGTH)),
                    }),
                )
                .check((value) => value.length <= MAX_FILTERS, { message: `at most ${String(MAX_FILTERS)} payload filters` }),
        ),
        inputTemplate: v.optional(v.string().max(MAX_LENGTH.document)),
        model: v.optional(v.string().max(MAX_LENGTH.short)),
        name: v.optional(v.string().max(MAX_LENGTH.short)),
        precheck: v.optional(v.union(vPrecheckInput, v.null())),
        quietWhenEmpty: v.optional(v.boolean()),
        // Set by callers that must not edit a live trigger (the public API): refused inside this transaction when the row is enabled.
        requireDisabled: v.optional(v.boolean()),
        searchMode: v.optional(v.string().max(MAX_LENGTH.short)),
        systemPrompt: v.optional(v.string().max(MAX_LENGTH.document)),
        timezone: v.optional(v.string().max(MAX_LENGTH.short)),
        timezoneMode: v.optional(vTimeZoneMode),
        triggerId: v.id("triggers"),
        // Scheduled routines only. `null` turns the check off and forgets where it last looked; `undefined` leaves it as it is.
        // `null` turns the trigger back to its agent; `undefined` leaves it as it is.
        workflow: v.optional(v.union(vTriggerWorkflow, v.null())),
    })
    .mutation(async ({ args, ctx: context }) => {
        const { userId } = context.user;
        const trigger = await context.db.get("triggers", args.triggerId as Id<"triggers">);

        if (!trigger || trigger.userId !== userId) {
            throw new LunoraError("NOT_FOUND", "Trigger not found");
        }

        await requireMayUse(context, trigger, args);

        if (args.requireDisabled === true && trigger.enabled === true) {
            throw new LunoraError("CONFLICT", "The trigger is enabled. Disable it in the app before changing it.");
        }

        if (args.model !== undefined && args.model !== trigger.model) {
            await assertCustomModelRunnable(context, args.model, userId);
        }

        const patch: {
            byKey?: true;
            cronExpression?: string;
            description?: string;
            inputTemplate?: string;
            model?: string;
            name?: string;
            searchMode?: string;
            systemPrompt?: string;
            timezone?: string;
            updatedAt: number;
        } = { updatedAt: context.now, ...((await isAskedByKey(context)) && { byKey: true as const }) };

        if (args.name !== undefined) patch.name = args.name;

        if (args.description !== undefined && args.description !== null) patch.description = args.description;

        if (args.model !== undefined) patch.model = args.model;

        if (args.systemPrompt !== undefined) patch.systemPrompt = cleanPromptField(args.systemPrompt, "The system prompt");

        if (args.searchMode !== undefined) patch.searchMode = args.searchMode;

        // Only a schedule has a next run. A new schedule, or a new time zone, moves it; the old time would fire once more on the old schedule.
        // A disabled schedule may store one too: enabling replaces it if it has passed (`firstRunOf`).
        // Re-saving the same expression and zone keeps a pending due time, so a run the tick has not taken yet still fires.
        // Zones are compared as the scheduler reads them (`resolveTimeZone`).
        // An absent or empty zone is no change.
        const isSchedule = trigger.type === "schedule";

        assertModeFits(args.timezoneMode, trigger.type);

        const cronChanged = args.cronExpression !== undefined && args.cronExpression !== trigger.cronExpression;
        const zone = await resolveScheduleZone(context, userId, args, trigger, cronChanged);
        const zoneChanged = resolveTimeZone(zone.timezone) !== resolveTimeZone(trigger.timezone);
        const nextZone = zone.timezone;
        const nextCron = args.cronExpression ?? trigger.cronExpression;
        let nextTriggerAt: number | undefined;

        if (isSchedule) {
            const touched = args.cronExpression !== undefined || zoneChanged;
            const kept = trigger.nextTriggerAt !== undefined && !cronChanged && !zoneChanged;
            const recomputed = touched && nextCron !== undefined ? findNextCronTime(nextCron, context.now, nextZone) : undefined;

            // A zone-only edit of a row whose stored expression no longer parses keeps its due time:
            // the tick switches such a schedule off with a reason, which dropping the time would hide.
            nextTriggerAt = !touched || kept || (!cronChanged && recomputed === undefined) ? trigger.nextTriggerAt : recomputed;
        }

        // An event trigger's next check is its own: editing the condition re-arms a switched-on watcher, anything else leaves it.
        const isEvent = trigger.type === "event";
        // A condition sent back unchanged is kept as stored, not checked again: a moment that has passed since (a completed
        // time watcher) must not block renaming it.
        let eventSource: EventSourceConfig | undefined;

        if (isEvent && args.eventSource !== undefined) {
            const unchanged = trigger.eventSource !== undefined && sameEventSource(trigger.eventSource, args.eventSource);

            eventSource = unchanged ? trigger.eventSource : await checkedEventSource(context, args.eventSource, trigger.type, userId, context.now);
        }

        if (!isEvent && args.eventSource !== undefined) {
            throw new LunoraError("BAD_REQUEST", "Only an event trigger has an event source.");
        }

        const sourceChanged = isEvent && eventSource !== undefined && watchesSomethingElse(trigger.eventSource, eventSource);
        const eventRearm = sourceChanged && trigger.enabled === true ? armEventTrigger({ ...trigger, eventSource }, context.now) : undefined;

        if (args.cronExpression !== undefined) {
            assertCronExpression(args.cronExpression);
            patch.cronExpression = args.cronExpression;

            if (trigger.enabled === true && isSchedule && nextTriggerAt === undefined) {
                throw new LunoraError("BAD_REQUEST", "This schedule never fires within the next 28 years. Check its day and month.");
            }
        }

        if (zoneChanged) {
            patch.timezone = zone.timezone;
        }

        if (args.inputTemplate !== undefined) {
            patch.inputTemplate = cleanPromptField(args.inputTemplate, "The input");

            // The settings form sends the stored template back with every edit: one saved before the fit check is
            // judged only once it is changed, so the trigger can still be renamed or otherwise edited.
            if (patch.inputTemplate !== trigger.inputTemplate) {
                assertWebhookTemplateFits(trigger.type, patch.inputTemplate);
            }
        }

        // Clearing the bot clears its computer and quiet flags too: a routine without a bot has neither.
        const botCleared = args.botId === null;
        const nextBotId = args.botId === undefined ? trigger.botId : (args.botId ?? undefined);
        // A different bot starts without the computer permission the previous bot had: the owner grants it again.
        const botChanged = args.botId !== undefined && args.botId !== trigger.botId;
        // A routine that cannot have the flags (a webhook, or no bot) drops ones it still stores from before the rule, so an update that does not ask for them is never refused over them.
        // Only a request for `true` is refused (`assertBotRoutineOptions`); `false` always clears.
        const cannotHaveFlags = !canBeQuiet({ botId: nextBotId, type: trigger.type });
        const keptComputer = botChanged || cannotHaveFlags ? undefined : trigger.botComputer;
        const keptQuiet = cannotHaveFlags ? undefined : trigger.quietWhenEmpty;
        const nextComputer = botCleared ? undefined : (args.botComputer ?? keptComputer);
        const nextQuiet = botCleared ? undefined : (args.quietWhenEmpty ?? keptQuiet);

        // An unchanged bot is not re-checked, so a routine whose bot was deleted stays editable.
        const newBot =
            args.botId && args.botId !== trigger.botId ? await context.runQuery(internal.bots.functions.getBotForRun, { botId: args.botId, userId }) : null;

        if (args.botId && args.botId !== trigger.botId && !newBot) {
            throw new LunoraError("NOT_FOUND", "Bot not found");
        }

        if (newBot) await assertCustomModelRunnable(context, newBot.model, userId);

        // `null` turns the check off; an edit that leaves it out keeps what is stored.
        const nextPrecheck = args.precheck === null ? undefined : (args.precheck ?? trigger.precheck);
        // Whether the flag can do anything: it is a conflict with check first only while the bot has its computer on. Read the bot only when it matters.
        const botForComputer =
            nextPrecheck !== undefined && nextComputer === true && nextBotId
                ? (newBot ?? (await context.runQuery(internal.bots.functions.getBotForRun, { botId: nextBotId, userId })))
                : null;
        const computerUsable = nextComputer === true && (nextPrecheck === undefined || botForComputer?.computerEnabled === true);
        // A routine that checks first keeps no flag the bot cannot use: turning the computer back on later must not give the routine one.
        const staleComputer = nextPrecheck !== undefined && nextComputer === true && !computerUsable;

        assertBotRoutineOptions({
            botComputer: nextComputer === true,
            botComputerUsable: computerUsable,
            botId: nextBotId,
            precheck: nextPrecheck !== undefined,
            quietWhenEmpty: nextQuiet === true,
            type: trigger.type,
        });

        // `null` turns the trigger back to its agent. The options an agent's run has are checked against whichever of the two it ends up with.
        const workflowRoutine = {
            botId: nextBotId,
            precheck: nextPrecheck !== undefined,
            quietWhenEmpty: nextQuiet === true,
            readsMail: (args.eventSource ?? trigger.eventSource)?.kind === "connector",
        };
        const nextWorkflow = await checkedWorkflowTarget(context, args.workflow ?? undefined, { ...workflowRoutine, userId });

        // A stored workflow is not looked up again: it may be gone, and the trigger must still be editable.
        if (args.workflow === undefined && trigger.workflow) {
            assertWorkflowRoutine(workflowRoutine);
        }

        const computerAgent = await checkedComputerAgent(
            context,
            userId,
            args.computerAgent === undefined ? trigger.computerAgent : (args.computerAgent ?? undefined),
            {
                instructions: args.inputTemplate === undefined ? trigger.inputTemplate : patch.inputTemplate,
                kept: trigger.computerAgent,
                routine: {
                    botId: nextBotId,
                    precheck: nextPrecheck !== undefined,
                    quietWhenEmpty: nextQuiet === true,
                    type: trigger.type,
                    workflow: (args.workflow === undefined ? trigger.workflow : nextWorkflow) !== undefined,
                },
            },
        );
        // What waits was sent for the computer it named: it does not go to another one, nor to an agent of ours.
        const hasMoved = JSON.stringify(computerAgent) !== JSON.stringify(trigger.computerAgent);

        const filters = checkedFilters(args.filters, trigger.type);
        const precheck =
            args.precheck === undefined || args.precheck === null
                ? undefined
                : await checkedPrecheck(context, args.precheck, trigger.type, userId, trigger.precheck);

        // Adding the check to a routine that is already switched on takes a place under the cap, as switching one on does.
        if (trigger.enabled === true && precheck !== undefined && trigger.precheck === undefined) {
            await assertWatcherCapacity(context, userId);
        }

        // What the model gate judged was judged against this routine's text and these sources: once either changes, it is judged afresh.
        // The bot's instructions are part of that text (`executeTrigger` hands them to the gate), so a different bot is a different routine.
        const routineChanged =
            nextBotId !== trigger.botId ||
            (patch.model !== undefined && patch.model !== trigger.model) ||
            (patch.systemPrompt !== undefined && (patch.systemPrompt || undefined) !== (trigger.systemPrompt || undefined)) ||
            (patch.inputTemplate !== undefined && (patch.inputTemplate || undefined) !== (trigger.inputTemplate || undefined)) ||
            (precheck !== undefined && !samePrecheck(precheck, trigger.precheck));

        // A routine that checks first and has not been checked yet has no state: the edit makes one, so a run that read it before is refused.
        // The cursors of sources the routine no longer has go with it.
        const nextKeys = precheck?.sources.map((source) => sourceKey(source));
        const editedState =
            routineChanged && args.precheck !== null && (trigger.precheck !== undefined || precheck !== undefined)
                ? invalidatedState(trigger.precheckState, nextKeys)
                : undefined;
        // So do the counts of unreadable sources, and the reason they stood for: an edit that drops the source, or the check, ends it.
        const editedUnreadable = nextKeys === undefined ? trigger.precheckUnreadable : prunedUnreadable(trigger.precheckUnreadable, nextKeys);
        const editedSeen = nextKeys === undefined ? trigger.precheckSeen : prunedUnreadable(trigger.precheckSeen, nextKeys);
        const standingAfter =
            args.precheck === null ? undefined : standingPrecheckReason({ precheck: precheck ?? trigger.precheck, precheckUnreadable: editedUnreadable });
        const reasonGone = trigger.lastError === UNREADABLE_SOURCE_REASON && standingAfter === undefined && args.precheck !== undefined;

        // `patchRow` removes a field set to `undefined`, which a plain patch cannot do.
        await patchRow(context.db, "triggers", trigger, {
            ...withoutUndefined(patch),
            ...(zone.timezoneMode !== trigger.timezoneMode && { timezoneMode: zone.timezoneMode }),
            // `null` removes the description.
            ...(args.description === null && { description: undefined }),
            // An empty template removes the stored one; `undefined` leaves it as it is.
            ...(args.inputTemplate !== undefined && args.inputTemplate.trim() === "" && { inputTemplate: undefined }),
            // `undefined` removes a stale time; enabling recomputes it (`firstRunOf`).
            // Also clears a time a non-schedule trigger stored before this check existed.
            // An event trigger's next check is its own and is never touched here.
            ...((((args.cronExpression !== undefined || zoneChanged) && isSchedule) || (!isSchedule && !isEvent)) && { nextTriggerAt }),
            ...(eventSource !== undefined && { eventSource }),
            // A new condition forgets the baseline of the old one; a switched-on watcher looks again at once.
            ...(sourceChanged && { eventState: eventRearm?.eventState ?? {} }),
            ...(eventRearm && { nextTriggerAt: eventRearm.nextTriggerAt }),
            ...(args.botId !== undefined && { botId: nextBotId }),
            // An empty array removes the filters; leaving the argument out leaves them as they are.
            ...(args.filters !== undefined && { filters }),
            ...(args.workflow !== undefined && { workflow: nextWorkflow }),
            // Its run is told by a notice alone (`delivery.ts`).
            ...(args.computerAgent !== undefined && { computerAgent, ...(computerAgent && { deliverTo: undefined }) }),
            ...(hasMoved && { computerFrom: nextComputerFrom(trigger, context.now) }),
            // `null` removes the option and the cursors with it; a new set of sources keeps the cursors of the ones that stay (keyed by source).
            ...(args.precheck !== undefined && precheckColumns(precheck)),
            ...(args.precheck === null && { precheckSeen: undefined, precheckUnreadable: undefined }),
            // Clearing the check keeps the revision and moves it: a re-add then starts past every claim taken before the clear.
            ...(args.precheck === null && trigger.precheck !== undefined && { precheckState: invalidatedState(trigger.precheckState, []) }),
            ...(args.precheck !== undefined && args.precheck !== null && { precheckSeen: editedSeen, precheckUnreadable: editedUnreadable }),
            ...(editedState && { precheckState: editedState }),
            // The reason a source was unreadable goes when the source does (or the check does); a different error is never touched.
            ...(reasonGone && { lastError: undefined }),
            // One writer of the flag: a flag the bot cannot use on a routine that checks first is dropped whatever the request carried (the form sends the
            // bot and the flag with every save), so nothing later restores it, and removing the check or turning the computer on does not give one.
            ...((args.botId !== undefined || args.botComputer !== undefined || cannotHaveFlags || staleComputer) && {
                botComputer: nextComputer === true && !staleComputer ? true : undefined,
            }),
            ...((args.botId !== undefined || args.quietWhenEmpty !== undefined || cannotHaveFlags) && {
                quietWhenEmpty: nextQuiet === true ? true : undefined,
            }),
        });

        if (trigger.enabled === true && nextTriggerAt !== undefined) {
            // The root tick only visits shards with timed work due (`lib/shard-housekeeping.ts`).
            await noteShardDue(context, nextTriggerAt, userId);
        }

        if (eventRearm) {
            await noteShardDue(context, eventRearm.nextTriggerAt, userId);
        }

        if (hasMoved) {
            await endUnsent(context, trigger, "Skipped: the trigger was given another computer or agent.");
        } else if (args.filters !== undefined && JSON.stringify(filters) !== JSON.stringify(trigger.filters)) {
            // What waits is not judged by them again.
            await endUnsent(context, trigger, "Skipped: the trigger's filters were changed.");
        }

        context.log.event("triggers.update_trigger", { enabled: trigger.enabled === true });
    });

/** Enable or disable a trigger */
export const setTriggerEnabled = authMutation
    .use(rateLimit("triggers/update"))
    .input({
        enabled: v.boolean(),
        triggerId: v.id("triggers"),
    })
    .mutation(async ({ args, ctx: context }) => {
        const { userId } = context.user;
        const stored = await context.db.get("triggers", args.triggerId as Id<"triggers">);

        if (!stored || stored.userId !== userId) {
            throw new LunoraError("NOT_FOUND", "Trigger not found");
        }

        if (args.enabled) {
            await requireMayUse(context, stored);
        }

        const trigger = args.enabled && stored.enabled !== true ? await inPersonZone(context, stored) : stored;

        // Enabling re-checks the schedule: one stored before the hourly rule, or one
        // that never fires, must not be armed (see the policy in `checkDueTriggers`).
        if (args.enabled && trigger.type === "schedule" && trigger.cronExpression) {
            assertCronExpression(trigger.cronExpression);
        }

        const firstRun = args.enabled ? firstRunOf(trigger, context.now) : undefined;
        // Switching a watcher on records a fresh baseline and takes its first look at once (a moment waits for its time).
        const switchingEventOn = args.enabled && trigger.type === "event" && trigger.enabled !== true;
        const eventArm = switchingEventOn ? armEventTrigger(trigger, context.now, true) : undefined;

        // A routine that checks first reads its sources every slot: it counts against the same cap as a watcher.
        const switchingCheckOn = args.enabled && trigger.type === "schedule" && trigger.enabled !== true && trigger.precheck !== undefined;

        if (switchingEventOn || switchingCheckOn) {
            await assertWatcherCapacity(context, userId);
            await assertAgentFollowUpPlace(context, trigger);
        }

        if (args.enabled && trigger.type === "schedule" && trigger.nextTriggerAt === undefined && firstRun === undefined) {
            throw new LunoraError("BAD_REQUEST", "This schedule never fires within the next 28 years. Check its day and month.");
        }

        await context.db.patch("triggers", args.triggerId as Id<"triggers">, {
            enabled: args.enabled,
            updatedAt: context.now,
            // Turning a disabled trigger back on is the owner saying the cause is fixed: the streak starts over. Enabling one that is already on changes nothing.
            ...(args.enabled && trigger.enabled !== true && { enabledAt: context.now, failureStreak: 0 }),
            ...(firstRun !== undefined && { nextTriggerAt: firstRun }),
            ...(trigger.timezone !== undefined && trigger.timezone !== stored.timezone && { timezone: trigger.timezone }),
            ...eventArm,
            ...(!args.enabled && trigger.type === "event" && eventStateSwitchedOff(trigger.eventState)),
        });

        if (args.enabled) {
            // The root tick only visits shards with timed work due (`lib/shard-housekeeping.ts`).
            await noteShardDue(context, eventArm?.nextTriggerAt ?? firstRun ?? trigger.nextTriggerAt ?? context.now, userId);
        }

        // Switched on as well: it can have been off by itself, after failures, and what came before that is not what the person switches on.
        if (!args.enabled || stored.enabled !== true) {
            await endUnsent(context, trigger, SWITCHED_OFF_DELIVERY);
        }

        context.log.event("triggers.set_trigger_enabled", { enabled: args.enabled });
    });

/** How long a rotation may keep the old secret working, when the owner asks for it. */
export const WEBHOOK_SECRET_OVERLAP_MS = 24 * 60 * 60 * 1000;

/**
 * Replaces a webhook trigger's secret. The new secret is returned once, like the first. By default the old one
 * stops working at once; `keepOldFor24h` leaves it accepted for `WEBHOOK_SECRET_OVERLAP_MS` so a sender can be
 * updated without a gap. Only one previous secret is kept: rotating again ends any overlap still running.
 * The URL names the trigger and does not change.
 */
export const rotateWebhookSecret = authMutation
    .use(rateLimit("triggers/update"))
    .input({
        keepOldFor24h: v.optional(v.boolean()),
        triggerId: v.id("triggers"),
    })
    .output(v.object({ previousSecretExpiresAt: v.union(v.number(), v.null()), webhookSecret: v.string() }))
    .mutation(async ({ args, ctx: context }) => {
        const { userId } = context.user;
        const trigger = await context.db.get("triggers", args.triggerId as Id<"triggers">);

        if (!trigger || trigger.userId !== userId) {
            throw new LunoraError("NOT_FOUND", "Trigger not found");
        }

        if (trigger.type !== "webhook") {
            throw new LunoraError("BAD_REQUEST", "Only a webhook trigger has a secret");
        }

        await requireMayUse(context, trigger);
        // The secret outlives the sign-in.
        await requireLiveSignIn(context);

        const keepOld = args.keepOldFor24h === true && trigger.webhookSecret !== undefined;
        const plaintextSecret = crypto.randomUUID();
        const previousSecretExpiresAt = keepOld ? context.now + WEBHOOK_SECRET_OVERLAP_MS : null;

        // `undefined` removes the previous secret, so a rotation without an overlap leaves none behind.
        await patchRow(context.db, "triggers", trigger, {
            updatedAt: context.now,
            webhookPreviousSecret: keepOld ? trigger.webhookSecret : undefined,
            webhookPreviousSecretExpiresAt: previousSecretExpiresAt ?? undefined,
            webhookSecret: await encryptKey(plaintextSecret, "tool-keys"),
        });

        // A secret that is replaced at once may have been in the wrong hands: what came with it does not start any more.
        // So may one whose overlap this ends.
        if (!keepOld || (trigger.webhookPreviousSecretExpiresAt ?? 0) > context.now) {
            await endUnsent(context, trigger, "Skipped: the webhook's secret was replaced.");
        }

        context.log.event("triggers.rotate_webhook_secret", { overlap: keepOld });

        return { previousSecretExpiresAt, webhookSecret: plaintextSecret };
    });

/**
 * Runs of one trigger a single call deletes; a trigger with more hands the rest to `purgeTriggerExecutions`. A run can hold a webhook
 * body of nearly 1 MiB and the batch is read whole, so it stays well under the shard's 32 MiB read limit.
 */
export const TRIGGER_RUN_BATCH = 25;

/** Deletes up to one batch of a trigger's runs and says whether more may remain. */
const deleteRunBatch = async (context: MutationCtx, triggerId: Id<"triggers">): Promise<{ deleted: number; more: boolean }> => {
    const runs = await context.db
        .query("triggerExecutions")
        .withIndex("by_triggerId_startedAt", (q) => q.eq("triggerId", triggerId))
        .take(TRIGGER_RUN_BATCH);

    await Promise.all(runs.map((row) => context.db.delete("triggerExecutions", row._id)));

    return { deleted: runs.length, more: runs.length >= TRIGGER_RUN_BATCH };
};

/**
 * What a deleted trigger's run history has left past its first batch: one batch per call, rescheduling itself while batches come
 * back full. The trigger row is already gone, so every read of a run (which starts from its trigger) no longer reaches these.
 */
export const purgeTriggerExecutions = internalMutation
    .input({ triggerId: v.string().max(200) })
    .output(v.null())
    .mutation(async ({ args: { triggerId }, ctx }) => {
        const { more } = await deleteRunBatch(ctx, triggerId as Id<"triggers">);

        if (more) {
            await runAfterWithRetry(ctx.scheduler, 0, internal.triggers.functions.purgeTriggerExecutions, { triggerId }, CLEANUP_RETRY);
        }

        return null;
    });

/**
 * Removes a trigger the caller has already been checked to own: its claims, its shard route and one batch of its run history
 * (the rest goes on the scheduler). Returns how many runs went in this call. `deleteTrigger` rate-limits first; the bundle
 * rollback does not.
 */
export const deleteTriggerRows = async (
    context: MutationCtx,
    triggerId: Id<"triggers">,
    // The route is a `.global()` write the shard transaction cannot take back. A caller that may still throw after this call hands the
    // route to a job (`dropTriggerRoute`) that runs only once the shard's writes commit; the others delete it inline.
    options: { routeInJob?: boolean } = {},
): Promise<number> => {
    const trigger = await context.db.get("triggers", triggerId);

    // As switching it off: what its computer has and did not begin yet is stopped there.
    if (trigger) {
        await endUnsent(context, trigger, "Skipped: the trigger was deleted.");
    }

    const { deleted, more } = await deleteRunBatch(context, triggerId);

    // Delete the trigger
    await deleteHeldTriggerRuns(context, triggerId);
    await context.db.delete("triggers", triggerId);

    // Retried with no cap: once the trigger row is gone, nothing else would find these runs again.
    if (more) {
        await runAfterWithRetry(context.scheduler, 0, internal.triggers.functions.purgeTriggerExecutions, { triggerId }, CLEANUP_RETRY);
    }

    // Its webhook replay claims (`lib/claim-once.ts`) expire on their own within weeks, except a
    // `gitlab-token` or `native` trigger's delivery claims, which last for years: one batch is cleared here, the rest on the scheduler.
    const deliveryPrefix = `${triggerId}:`;

    if (await releaseClaimsWithPrefix(context, TRIGGER_DELIVERY_SCOPE, deliveryPrefix, CLAIM_PREFIX_BATCH)) {
        // Retried with no cap, like the run purge: the trigger row is gone, so nothing else would queue this again.
        await runAfterWithRetry(
            context.scheduler,
            0,
            internal.lib.claim_once.purgeClaimsWithPrefix,
            { prefix: deliveryPrefix, scope: TRIGGER_DELIVERY_SCOPE },
            CLEANUP_RETRY,
        );
    }

    if (options.routeInJob === true) {
        // Retried with no cap: the route names a gone trigger, which the webhook answers as not found, but it is still a row to remove.
        await runAfterWithRetry(context.scheduler, 0, internal.triggers.functions.dropTriggerRoute, { triggerId }, CLEANUP_RETRY);
    } else {
        await deleteShardRoute(context, "trigger", triggerId);
    }

    return deleted;
};

/**
 * Removes the shard route of a trigger `deleteTriggerRows` deleted with `routeInJob`, after that write committed. A trigger row that
 * is still there keeps its route. A failed delete throws and is retried by the scheduler. Until it runs, the route names a trigger
 * that is gone: the webhook handler reads the trigger on the owner's shard and answers a generic 404 without running anything.
 */
export const dropTriggerRoute = internalMutation
    .input({ triggerId: v.string().max(200) })
    .output(v.null())
    .mutation(async ({ args: { triggerId }, ctx }) => {
        if ((await ctx.db.get("triggers", triggerId as Id<"triggers">)) === null) {
            await deleteShardRoute(ctx, "trigger", triggerId);
        }

        return null;
    });

/** Delete a trigger */
export const deleteTrigger = authMutation
    .use(rateLimit("triggers/delete"))
    .input({
        triggerId: v.id("triggers"),
    })
    .mutation(async ({ args, ctx: context }) => {
        const { userId } = context.user;
        const trigger = await context.db.get("triggers", args.triggerId as Id<"triggers">);

        if (!trigger || trigger.userId !== userId) {
            throw new LunoraError("NOT_FOUND", "Trigger not found");
        }

        const executionsDeleted = await deleteTriggerRows(context, args.triggerId as Id<"triggers">);

        context.log.event("triggers.delete_trigger", { executionsDeleted });
    });

/** Get execution history for a trigger */
const vGetTriggerExecutionsOutput = v.array(
    v.object({
        _id: v.string(),
        completedAt: v.union(v.number(), v.null()),
        // Of a run on the person's computer: where, and where it stands while it is under way.
        computer: v.union(
            v.object({
                agentLabel: v.string(),
                deviceName: v.string(),
                folderLabel: v.string(),
                run: v.union(vTaskComputerRun, v.null()),
            }),
            v.null(),
        ),
        error: v.union(v.string(), v.null()),
        prompt: v.union(v.string(), v.null()),
        startedAt: v.number(),
        status: v.string(),
        threadId: v.union(v.string(), v.null()),
        workflowExecutionId: v.union(v.string(), v.null()),
    }),
);

export const getTriggerExecutions = authQuery
    .input({
        limit: v.optional(v.number().check((value) => Number.isSafeInteger(value) && value >= 1 && value <= 100, { message: "Invalid limit" })),
        triggerId: v.id("triggers"),
    })
    .output(v.from(vGetTriggerExecutionsOutput))
    .query(async ({ args, ctx: context }): Promise<Infer<typeof vGetTriggerExecutionsOutput>> => {
        const { userId } = context.user;

        // Verify trigger ownership
        const trigger = await context.db.get("triggers", args.triggerId as Id<"triggers">);

        if (!trigger || trigger.userId !== userId) {
            throw new LunoraError("NOT_FOUND", "Trigger not found");
        }

        const executions = await context.db
            .query("triggerExecutions")
            .withIndex("by_triggerId_startedAt", (q) => q.eq("triggerId", args.triggerId as Id<"triggers">))
            .order("desc")
            // One row over the limit: a trigger keeps one filtered (skipped) row, so the extra one only covers a racing duplicate.
            .take((args.limit ?? 20) + 1);

        // At most one filtered row is shown (the newest), so misses never push real runs out of the list.
        let seenFiltered = false;
        const visible = executions.filter((entry) => {
            if (entry.status !== "filtered") {
                return true;
            }

            const keep = !seenFiltered;

            seenFiltered = true;

            return keep;
        });

        const shown = visible.slice(0, args.limit ?? 20);
        // A run's prompt is its thread's first message, so it is hidden while that thread is locked, read at the moment of use.
        const promptThreads = [...new Set(shown.flatMap((entry) => (entry.prompt && entry.threadId ? [entry.threadId] : [])))];
        const threads = await Promise.all(promptThreads.map(async (threadId) => await context.db.get("threads", threadId as Id<"threads">)));
        const lockedThreads = new Set(
            promptThreads.filter((_, index) => {
                const thread = threads[index];

                // A thread that is gone may have been a locked one deleted without its passcode: its prompt stays hidden.
                return thread === null || thread === undefined || isThreadLocked(thread);
            }),
        );

        const standings = await Promise.all(shown.map(async (entry) => await deliveryStanding(context, entry)));

        return shown.map((entry, index) => {
            return {
                _id: entry._id as string,
                completedAt: entry.completedAt ?? null,
                computer: entry.computer
                    ? {
                          agentLabel: entry.computer.agentLabel,
                          deviceName: entry.computer.deviceName,
                          folderLabel: entry.computer.folderLabel,
                          run: standings[index] ?? null,
                      }
                    : null,
                error: entry.error ?? null,
                prompt: entry.threadId && lockedThreads.has(entry.threadId) ? null : (entry.prompt ?? null),
                startedAt: entry.startedAt,
                status: entry.status as string,
                threadId: entry.threadId ?? null,
                workflowExecutionId: entry.workflowExecutionId ?? null,
            };
        });
    });

/** Refuses "Run now" of a trigger that starts a program on the caller's computer to everybody but the person themselves. Apart, since `testRunTrigger` is an action. */
export const assertMayRunTrigger = authQuery
    .input({ triggerId: v.id("triggers") })
    .output(v.null())
    .query(async ({ args, ctx }) => {
        const trigger = await ctx.db.get("triggers", args.triggerId);

        if (trigger?.userId !== ctx.user.userId) {
            throw new LunoraError("NOT_FOUND", "Trigger not found");
        }

        await requireMayUse(ctx, trigger);

        return null;
    });

/** Manually execute a trigger for testing (does not require trigger to be enabled) */
export const testRunTrigger = authAction
    .use(rateLimit("triggers/create"))
    .input({
        testPayload: v.optional(v.string().max(MAX_LENGTH.document)),
        triggerId: v.id("triggers"),
    })
    .action(async ({ args, ctx: context }) => {
        const { userId } = context.user;

        // Verify trigger ownership
        const trigger = await context.runQuery(internal.triggers.functions.getTriggerInternal, {
            triggerId: args.triggerId as Id<"triggers">,
        });

        if (!trigger || trigger.userId !== userId) {
            throw new LunoraError("NOT_FOUND", "Trigger not found");
        }

        if (trigger.computerAgent) {
            // An action reads no sign-in itself.
            await context.runQuery(api.triggers.functions.assertMayRunTrigger, { triggerId: trigger._id });
        }

        const paused = await context.runQuery(internal.chat.pause_scope.pauseScopeForSend, {
            ...(trigger.botId && { botId: trigger.botId }),
            userId,
        });

        if (paused?.scope !== undefined) {
            throwPaused(paused.scope);
        }

        const wasEnabled = trigger.enabled === true;
        // Every trigger type takes only a payload the user typed: without one, `executeTrigger` builds the input from the template.
        const payload = args.testPayload;

        // The run reads the trigger only when it starts, after this action has returned, so it is told to run a disabled one.
        // `manual`: a quiet routine posts a run the user asked for, whatever the workspace holds.
        await context.scheduler.runAfter(0, internal.triggers.execute.executeTrigger, {
            computerFrom: trigger.computerFrom,
            ignoreDisabled: true,
            manual: true,
            payload,
            triggerId: args.triggerId as Id<"triggers">,
        });

        context.log.event("triggers.test_run_trigger", { wasEnabled });
    });

// ============================================================================
// Internal functions (used by trigger execution, cron job, webhook handler)
// ============================================================================

export const getTriggerInternal = internalQuery
    .input({ triggerId: v.id("triggers") })
    .query(async ({ args: { triggerId }, ctx }): Promise<Doc<"triggers"> | null> => await ctx.db.get("triggers", triggerId));

export const getDueScheduleTriggers = internalQuery
    .input({ now: v.number() })
    // `.output(v.any())` stays as the RUNTIME validator, but the annotation is
    // what consumers actually see: Lunora derives a FunctionReference's `Return`
    // from the handler, never from `.output()`. Without it `checkDueTriggers`
    // received untyped rows and read `cronExpression` / `inputTemplate` through
    // `as any` — on real columns, so the casts were noise, but the same shape
    // would have silently read `undefined` off a renamed field.
    .query(
        async ({ args: { now }, ctx }): Promise<Doc<"triggers">[]> =>
            // At most one batch plus the row that says another batch is left. The schedule index keeps due event
            // watchers from crowding schedules out of the read, and the bound keeps the scan independent of their count.
            await ctx.db
                .query("triggers")
                .withIndex("by_type_enabled_nextTriggerAt", (q) => q.eq("type", "schedule").eq("enabled", true).lte("nextTriggerAt", now))
                .take(TRIGGER_BATCH_SIZE + 1),
    );

export const updateTriggerStats = internalMutation
    .input({
        error: v.optional(v.string()),
        // When the run began its agent; a quiet routine omits it for a run that never created a thread (`quiet.ts`).
        lastTriggeredAt: v.optional(v.number()),
        nextTriggerAt: v.optional(v.number()),
        triggerId: v.id("triggers"),
    })
    .output(v.null())
    .mutation(async ({ args: { error, lastTriggeredAt, nextTriggerAt, triggerId }, ctx }) => {
        const trigger = await ctx.db.get("triggers", triggerId);

        if (!trigger) {
            return null;
        }

        // `lastError: undefined` REMOVES the field — a success clears the last
        // failure. A plain patch cannot express that: it refuses `undefined`,
        // and a `null` would fail every read through `getTriggers`' output.
        // `lastTriggeredAt` only moves forward: a run that started earlier but finishes last (a long manual
        // "Run now" over a scheduled run) must not pull a quiet routine's window back over what was already reported.
        const advancesWindow = lastTriggeredAt !== undefined && lastTriggeredAt > (trigger.lastTriggeredAt ?? -Infinity);

        await patchRow(ctx.db, "triggers", trigger, {
            // A success clears the last failure, but not the standing reason a source of a check-first routine is unreadable
            // (`recordPrecheckReadability`): the routine still runs without it, so every completed run, a manual one included, would wipe it.
            lastError: error ?? standingPrecheckReason(trigger),
            triggerCount: (trigger.triggerCount ?? 0) + 1,
            updatedAt: ctx.now,
            ...withoutUndefined({ lastTriggeredAt: advancesWindow ? lastTriggeredAt : undefined, nextTriggerAt }),
        });

        return null;
    });

/**
 * Takes a quiet run's window: moves `lastTriggeredAt` from the value the run read (`expected`) to `windowStart`, and
 * says whether it did. Two overlapping runs read the same window, so only the first can move it; the other is
 * refused, instead of posting a second thread for the activity the first reports. A run that then posts nothing
 * gives it back with {@link releaseQuietWindow}.
 */
export const reserveQuietWindow = internalMutation
    .input({ expected: v.optional(v.number()), triggerId: v.id("triggers"), windowStart: v.number() })
    .output(v.boolean())
    .mutation(async ({ args: { expected, triggerId, windowStart }, ctx }) => {
        const trigger = await ctx.db.get("triggers", triggerId);

        if (!trigger || trigger.lastTriggeredAt !== expected) {
            return false;
        }

        await patchRow(ctx.db, "triggers", trigger, { lastTriggeredAt: windowStart });

        return true;
    });

/**
 * Gives {@link reserveQuietWindow} back: moves the window to `expected` unless it is already earlier. A later run may
 * have moved it on in the meantime, and the activity this run did not post must still be in the next window; the
 * activity that run reported is then read twice, which is harmless where a missed one is not. Idempotent, so a retry
 * after a failed release is safe.
 */
export const releaseQuietWindow = internalMutation
    .input({ expected: v.optional(v.number()), triggerId: v.id("triggers") })
    .output(v.null())
    .mutation(async ({ args: { expected, triggerId }, ctx }) => {
        const trigger = await ctx.db.get("triggers", triggerId);

        if (trigger?.lastTriggeredAt !== undefined && (expected === undefined || expected < trigger.lastTriggeredAt)) {
            await patchRow(ctx.db, "triggers", trigger, { lastTriggeredAt: expected });
        }

        return null;
    });

/**
 * A moment in time fires once, so whatever consumes its firing is its last act: switch it off. It is called when
 * the run it started settles, and when that run is skipped instead (a quiet-run skip, a filtered delivery), which
 * leaves no run to settle. Not before: the run still has to be admitted, and admission needs the trigger enabled.
 * `firing` names the firing that run came from: only the run of the moment's CURRENT firing disarms it, so a manual
 * run (which has none) or a run left over from an earlier arming cannot switch off a moment it never consumed.
 */
const switchOffFiredMoment = async (ctx: MutationCtx, trigger: Doc<"triggers">, firing: number | undefined): Promise<void> => {
    if (firing !== undefined && trigger.enabled === true && trigger.eventSource?.kind === "time" && trigger.eventState?.firedAt === firing) {
        await ctx.db.patch("triggers", trigger._id, { enabled: false, updatedAt: ctx.now });
    }
};

/**
 * A moment's run that ended before an execution row existed (the trigger, its bot or the row itself could not be
 * written or read): the job was enqueued once and is never re-run, so nothing else would ever switch it off, and it
 * would hold one of its owner's watcher slots for good. A moment that has not fired, or is already off, is left alone.
 */
export const switchOffConsumedMoment = internalMutation
    .input({
        // Added by `reapLapsedClaims` when this is the `onLapse` of a firing's queued run (`events.ts#queueEventRun`); unused.
        claimKey: v.optional(v.string().max(MAX_LENGTH.key)),
        firing: v.optional(v.number()),
        triggerId: v.id("triggers"),
    })
    .output(v.null())
    .mutation(async ({ args: { firing, triggerId }, ctx }) => {
        const trigger = await ctx.db.get("triggers", triggerId);

        if (trigger) {
            await switchOffFiredMoment(ctx, trigger, firing);
            // The delivery lapsed with no run: a connector source's mail it held is offered again.
            await settleConnectorHold(ctx, trigger, firing, false);
        }

        return null;
    });

/** The write behind {@link recordFilteredExecution}: the trigger's ONE filtered (skipped) row, created or moved to the front. */
export const recordFiltered = async (ctx: MutationCtx, triggerId: Id<"triggers">, reason: string, firing: number | undefined): Promise<void> => {
    // The trigger may have been deleted after the run read it. Its
    // deletion cleared the history, so a row written now would outlive it.
    const trigger = await ctx.db.get("triggers", triggerId);

    if (!trigger) {
        return;
    }

    await switchOffFiredMoment(ctx, trigger, firing);

    const latest = await ctx.db
        .query("triggerExecutions")
        .withIndex("by_triggerId_status", (q) => q.eq("triggerId", triggerId).eq("status", "filtered"))
        .first();

    if (latest) {
        await patchRow(ctx.db, "triggerExecutions", latest, { completedAt: ctx.now, error: reason, startedAt: ctx.now });

        return;
    }

    await ctx.db.insert("triggerExecutions", { completedAt: ctx.now, error: reason, startedAt: ctx.now, status: "filtered", triggerId });
};

/**
 * Gives a delivery's replay claim back. A short-lived claim left behind only makes a redelivery read as a replay
 * until its TTL, so a failure is logged and the refusal stands. A `permanent` one lasts for years: a failed
 * release throws, undoing this admission, so `executeTrigger` retries the release durably instead of losing it.
 *
 * A short-lived one stays once the delivery came to its admission and was charged or refused, except for that very run (`executionId`): another try of the
 * job would free the key of what ran, and whoever holds one signed request could spend the day's runs with it.
 */
export const giveBackClaim = async (
    ctx: MutationCtx,
    claim: { claimedAt: number; key: string; scope: string },
    triggerId: Id<"triggers">,
    permanent: boolean,
    executionId: string = "",
): Promise<void> => {
    try {
        await releaseClaim(ctx, claim.scope, claim.key, claim.claimedAt, permanent ? undefined : executionId);
    } catch (error) {
        if (permanent) {
            throw error;
        }

        console.error(`[Triggers] Could not release the replay claim of trigger ${triggerId}:`, error);
    }
};

/** How long a refusal holds a claim that lapses by itself: past the scheduler's last try of any other job of the same delivery (15.5 minutes after its first). */
const REFUSED_HOLD_MS = 60 * 60 * 1000;

/** The scope recording that an execution was admitted and charged, so a retry of its admission does not charge it again. */
export const TRIGGER_ADMISSION_SCOPE = "trigger-admission";

/** The answers of an admission that removed its execution row. Each is recorded with the removal, so a retry repeats the answer. */
const ADMISSION_SKIPS = {
    disabled: { skipped: "disabled" as const },
    duplicate: { skipped: "duplicate" as const },
    filtered: { filtered: "Already evaluated against the filters." },
};

interface Admission {
    claim?: { claimedAt: number; key: string; scope: string };
    executionId?: Id<"triggerExecutions">;
    filterPayload?: string;
    /** Of a delivery for the person's computer: judges the room there in place of the model, before anything is charged. Says itself what becomes of one that has none. */
    hasRoom?: () => Promise<boolean>;
    releaseUnlessRun?: boolean;
    requireEnabled?: boolean;
    triggerId: Id<"triggers">;
}

/** The checks and the charge behind {@link admitTriggerRun}, in the caller's transaction. */
export const admitRun = async (
    ctx: MutationCtx,
    { claim, executionId, filterPayload, hasRoom, releaseUnlessRun, requireEnabled, triggerId }: Admission,
): Promise<string | { filtered: string } | { skipped: "disabled" | "duplicate" } | null> => {
    // The caller retries an admission that threw. If the first try committed and only its answer was lost, the charge is
    // already taken: answer the recorded outcome (a run that may go ahead) instead of charging the same execution again.
    if (executionId && (await hasClaim(ctx, TRIGGER_ADMISSION_SCOPE, executionId))) {
        return null;
    }

    for (const outcome of Object.keys(ADMISSION_SKIPS) as (keyof typeof ADMISSION_SKIPS)[]) {
        if (executionId && (await hasClaim(ctx, `${TRIGGER_ADMISSION_SCOPE}:${outcome}`, executionId))) {
            return ADMISSION_SKIPS[outcome];
        }
    }

    /** Removes the running row of an execution that will not run and records why, in the same transaction, so a retry cannot run it. */
    const dropRunning = async (outcome: keyof typeof ADMISSION_SKIPS, ownerId: string): Promise<void> => {
        const running = executionId ? await ctx.db.get("triggerExecutions", executionId) : null;

        if (running && running.triggerId === triggerId && running.status === "running") {
            await ctx.db.delete("triggerExecutions", running._id);
        }

        if (executionId) {
            await claimOnce(ctx, `${TRIGGER_ADMISSION_SCOPE}:${outcome}`, executionId, JOB_CLAIM_TTL_MS, ownerId);
        }
    };

    /** Names this execution on the delivery's claim: another try of its job must not give it back from then on. The first one named stays. */
    const nameClaim = async (): Promise<void> => {
        const row = claim && (await claimRow(ctx, claim.scope, claim.key));

        if (claim && executionId && row?.result === undefined) {
            await recordClaimResult(ctx, claim.scope, claim.key, claim.claimedAt, executionId);
        }
    };

    // A short-lived claim stays: what refuses here (the day, the model, the account) outlasts the minutes the signature counts, and whoever holds one
    // signed request could have a failed run written each time, up to the pause of the trigger.
    const refused = async (reason: string): Promise<string> => {
        if (claim && releaseUnlessRun) {
            await giveBackClaim(ctx, claim, triggerId, true);
        } else if (claim) {
            await holdClaim(ctx, claim.scope, claim.key, claim.claimedAt, holdTtlFrom(claim.claimedAt, REFUSED_HOLD_MS, ctx.now), trigger?.userId);
            await nameClaim();
        }

        return reason;
    };
    const trigger = await ctx.db.get("triggers", triggerId);

    if (!trigger) {
        return await refused("Trigger not found");
    }

    if (requireEnabled === true && trigger.enabled !== true) {
        // Paused by another run since the caller looked: nothing ran and the pause already told the owner, so the
        // running row goes (as for a filter miss) rather than being settled as a failure with a second notice.
        await dropRunning("disabled", trigger.userId);

        if (claim) {
            await giveBackClaim(ctx, claim, triggerId, releaseUnlessRun === true);
        }

        return ADMISSION_SKIPS.disabled;
    }

    if (filterPayload !== undefined) {
        const verdict = evaluateFilters(trigger.filters, filterPayload);

        if (!verdict.matched) {
            const reason = verdict.reason.slice(0, 500);

            await recordFiltered(ctx, triggerId, reason, undefined);

            await dropRunning("filtered", trigger.userId);

            if (claim) {
                await giveBackClaim(ctx, claim, triggerId, releaseUnlessRun === true);
            }

            return { filtered: reason };
        }
    }

    if (claim && !releaseUnlessRun) {
        // Kept through one pause after another, it can be older than the claim of a try of it that ran: that one could be gone.
        if (claim.claimedAt + TRIGGER_RUN_CLAIM_TTL_MS - TRIGGER_CLAIM_TTL_MS <= ctx.now) {
            const reason = "Skipped: it was kept for too long while paused.";

            await recordFiltered(ctx, triggerId, reason, undefined);
            await dropRunning("filtered", trigger.userId);

            return { filtered: reason };
        }

        // Before anything refuses: its claim can have gone back after a failure, and each delivery that took the key since would write a refusal of its own.
        if (!(await holdClaim(ctx, claim.scope, claim.key, claim.claimedAt, TRIGGER_CLAIM_TTL_MS, trigger.userId))) {
            await dropRunning("duplicate", trigger.userId);

            return ADMISSION_SKIPS.duplicate;
        }
    }

    const admitted = await admitAccount(ctx, trigger.userId, ANONYMOUS_TASKS_MESSAGE);

    if ("problem" in admitted) {
        return await refused(admitted.problem);
    }

    // An owner who left the trigger's organization cannot run it (`runHeadlessAgent` refuses too): refused before the
    // charge, as tasks, evals and sub-agents are, and the caller pauses the trigger at once (`isLeftOrganizationRefusal`).
    if (trigger.organizationId && !(await getMemberByOrganizationAndUser(ctx, trigger.organizationId, trigger.userId, "primary"))) {
        return await refused(LEFT_ORGANIZATION_MESSAGE);
    }

    if (hasRoom === undefined) {
        const { DEFAULT_CHAT_MODEL } = await import("@neore/ai/constants");
        // The model the run uses (`execute.ts`): a bot's current model first, so the check and the run agree.
        const bot = trigger.botId ? await ctx.db.get("bots", trigger.botId) : null;
        const model = bot?.model || trigger.model || DEFAULT_CHAT_MODEL;

        if (!isTaskModelAllowed(model, (id) => MODEL_LOOKUP.get(id))) {
            return await refused(modelUnavailableMessage(model));
        }
    } else if (!(await hasRoom())) {
        return null;
    }

    // A permanent claim is stretched from its retry window to its long life HERE, in the transaction that charges the
    // run, so no refusal after it can leave a thread or a charge behind. It lapsing before this point is no reason to
    // drop an acknowledged delivery: the key is taken again unless another delivery holds it, and only then is this one a duplicate.
    if (claim && releaseUnlessRun && !(await holdClaim(ctx, claim.scope, claim.key, claim.claimedAt, TRIGGER_DELIVERY_CLAIM_TTL_MS, trigger.userId))) {
        await dropRunning("duplicate", trigger.userId);

        return ADMISSION_SKIPS.duplicate;
    }

    if (!(await chargeRound(ctx, trigger.userId, admitted.account))) {
        return await refused(DAILY_LIMIT_MESSAGE);
    }

    if (claim && !releaseUnlessRun) {
        // Only now: a sender goes on past the daily limit, and each refusal would leave a row for weeks.
        await holdClaim(ctx, claim.scope, claim.key, claim.claimedAt, TRIGGER_RUN_CLAIM_TTL_MS, trigger.userId);
        await nameClaim();
    }

    // Recorded in the transaction that charged, so the record exists exactly when the charge does.
    if (executionId) {
        await claimOnce(ctx, TRIGGER_ADMISSION_SCOPE, executionId, JOB_CLAIM_TTL_MS, trigger.userId);
    }

    return null;
};

/**
 * Charges one run before the paid call. A trigger draws on the same daily
 * task-run quota and model allowlist as a task round (`tasks/internal.ts`), so a
 * schedule cannot run more agent turns than a task can. Returns the refusal
 * reason, or `null` when the run may go ahead.
 *
 * A webhook delivery passes its body as `filterPayload`: the filters the webhook
 * handler checked may have been tightened since, so they are evaluated again here,
 * against the trigger as it is NOW and in the same mutation as the charge. A
 * delivery that no longer matches is recorded as filtered (replacing the running
 * row `executionId` names), is never charged, and answers `{ filtered }`.
 */
export const admitTriggerRun = internalMutation
    .input({
        // The webhook delivery's replay claim. A delivery refused here gives it back, as the handler does for one
        // that misses the filters, so the owner can fix them and redeliver the same signed body.
        claim: v.optional(v.object({ claimedAt: v.number(), key: v.string().max(MAX_LENGTH.key), scope: v.string().max(MAX_LENGTH.short) })),
        executionId: v.optional(v.id("triggerExecutions")),
        filterPayload: v.optional(v.string().max(MAX_WEBHOOK_BODY_BYTES)),
        // The claim is permanent (`gitlab-token`), so ANY refusal gives it back, not only a filter miss: a delivery that never ran may be redelivered.
        releaseUnlessRun: v.optional(v.boolean()),
        // An automatic run: re-checked here, in the transaction that charges it, because another run may have paused the trigger since the caller looked.
        requireEnabled: v.optional(v.boolean()),
        triggerId: v.id("triggers"),
    })
    .output(v.union(v.null(), v.string(), v.object({ filtered: v.string() }), v.object({ skipped: v.union(v.literal("disabled"), v.literal("duplicate")) })))
    .mutation(async ({ args, ctx }) => await admitRun(ctx, args));

export const createExecution = internalMutation
    .input({
        // The firing of an event trigger this run came from; a manual run has none.
        firing: v.optional(v.number()),
        payload: v.optional(v.string()),
        // The payload is the text of other people's mail (the firing of a mail watcher says so, as it was queued): the run log already
        // holds what the agent was shown (`prompt`), which the retention sweep clears, so it is not kept a second time where nothing
        // clears it. The firing's own mark decides, so an edit of what the watcher watches after the run was queued cannot make it store the
        // text; a watcher that watches mail now is treated the same when the mark is missing, so the default is to keep nothing.
        sensitive: v.optional(v.boolean()),
        triggerId: v.id("triggers"),
    })
    // `null`: the trigger is gone, so no run was written.
    .output(v.union(v.id("triggerExecutions"), v.null()))
    .mutation(async ({ args: { firing, payload, sensitive, triggerId }, ctx }) => {
        const trigger = await ctx.db.get("triggers", triggerId);

        // A delivery that read the trigger before it was deleted must not write a run after the final cleanup: nothing would find it.
        if (!trigger) {
            return null;
        }

        const keepsPayload = sensitive !== true && trigger.eventSource?.kind !== "connector";
        const insertedId = await ctx.db.insert("triggerExecutions", {
            firing,
            ...(keepsPayload && { payload }),
            startedAt: ctx.now,
            status: "running",
            triggerId,
        });

        return insertedId as Id<"triggerExecutions">;
    });

/**
 * A webhook delivery the route refused: the Input Template could not be rendered for it (422), or it was too large to
 * schedule (413). It is no run, so only the trigger's `lastError` says it, where the owner sees it on the trigger, with
 * what to change. A run that has already recorded a later `lastTriggeredAt` is newer news: the refusal is not written
 * over it. A run still going when the refusal lands writes its own outcome when it ends.
 */
export const recordRefusedDelivery = internalMutation
    .input({ reason: v.string().max(MAX_LENGTH.short), refusedAt: v.number(), triggerId: v.id("triggers") })
    .output(v.null())
    .mutation(async ({ args: { reason, refusedAt, triggerId }, ctx }) => {
        const trigger = await ctx.db.get("triggers", triggerId);

        if (trigger && (trigger.lastTriggeredAt ?? -Infinity) <= refusedAt) {
            await patchRow(ctx.db, "triggers", trigger, { lastError: reason, updatedAt: ctx.now });
        }

        return null;
    });

/**
 * Record a run that was skipped: a verified delivery that failed the trigger's
 * payload filters, or a quiet routine's scheduled run with nothing to report
 * (`quiet.ts`). It ran nothing: no `admitTriggerRun` charge, no `triggerCount` /
 * `lastTriggeredAt` change, no notification (`updateExecution` would send one).
 * The payload is NOT stored: it is untrusted, up to 1 MB, and can be replayed at
 * the delivery limit. A trigger keeps ONE filtered row, found by
 * `by_triggerId_status` however many runs followed it and moved to the front by
 * each skip, so a sender whose events miss the filters (even alternating with
 * runs) cannot fill the history or push the real runs out of the list. The
 * status is "filtered" for both causes; `error` holds the reason.
 */
export const recordFilteredExecution = internalMutation
    .input({
        // The firing of an event trigger whose run this skip consumes.
        firing: v.optional(v.number()),
        reason: v.string().max(MAX_LENGTH.short),
        triggerId: v.id("triggers"),
    })
    .output(v.null())
    .mutation(async ({ args: { firing, reason, triggerId }, ctx }) => {
        await recordFiltered(ctx, triggerId, reason, firing);

        return null;
    });

/**
 * Settles one run's effect on its trigger's failure streak. Only an ENABLED trigger is
 * counted: a paused one (or a disabled one a manual "Run now" fired) has nothing left to
 * pause, so its runs can neither re-pause it nor notify again. Returns whether this run
 * paused the trigger.
 */
export const settleFailureStreak = async (ctx: MutationCtx, trigger: Doc<"triggers">, startedAt: number, outcome: RunOutcome): Promise<boolean> => {
    // A run that began before the owner last turned the trigger on belongs to the episode they just closed.
    // Outcomes settle in completion order, so a run that began before the latest success is stale too: it must not
    // count toward a streak that success already cleared.
    if (
        trigger.enabled !== true ||
        (trigger.enabledAt !== undefined && startedAt < trigger.enabledAt) ||
        (trigger.lastSuccessStartedAt !== undefined && startedAt < trigger.lastSuccessStartedAt)
    ) {
        return false;
    }

    const current = trigger.failureStreak ?? 0;
    const { pause, streak } = advanceStreak(current, outcome);

    if (pause) {
        await patchRow(ctx.db, "triggers", trigger, {
            enabled: false,
            failureStreak: streak,
            updatedAt: ctx.now,
            // A paused watcher runs no more checks to clear the text of a run waiting for the queue.
            ...(trigger.type === "event" && eventStateSwitchedOff(trigger.eventState)),
        });
        console.info(`[Triggers] Trigger ${trigger._id} paused after ${streak} consecutive failures its owner can fix`);
        await endUnsent(ctx, trigger, "Skipped: the trigger was paused.");
    } else if (outcome === "success") {
        await patchRow(ctx.db, "triggers", trigger, { failureStreak: streak, lastSuccessStartedAt: startedAt });
    } else if (streak !== current) {
        await patchRow(ctx.db, "triggers", trigger, { failureStreak: streak });
    }

    return pause;
};

/**
 * How long a run keeps its saved prompt after it settles. The run row, its status and its thread stay; only the prompt
 * text goes. Shorter than the housekeeping horizon (`HOUSEKEEPING_HORIZON_MS`, 30 days) by more than one idle sweep
 * interval, so a shard that goes quiet after its last run is still swept once after that run's prompt has expired.
 */
export const RUN_PROMPT_RETENTION_MS = 28 * 24 * 60 * 60 * 1000;

/**
 * The most runs one housekeeping pass rewrites. A run row can hold a webhook body of up to 1 MiB, and a pass reads and
 * rewrites each row inside one transaction, so the batch is sized for the largest rows; a larger backlog is worked off
 * over later passes.
 */
const PRUNE_RUN_PROMPTS_BATCH = 16;

/**
 * Housekeeping sweep (`shardSweeps()`): clears the saved prompt of each run past its expiry. Rows without an expiry are in
 * the index too, so the range starts above zero, as `reapLapsedClaims` does; otherwise they would fill every batch.
 */
export const pruneExpiredRunPrompts = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const expired = await ctx.db
            .query("triggerExecutions")
            .withIndex("by_promptExpiresAt", (q) => q.gt("promptExpiresAt", 0).lt("promptExpiresAt", ctx.now))
            .take(PRUNE_RUN_PROMPTS_BATCH);

        for (const row of expired) {
            await patchRow(ctx.db, "triggerExecutions", row, { prompt: undefined, promptExpiresAt: undefined });
        }

        // A full batch may leave more expired prompts: sweep again at once, so a backlog drains within this pass.
        if (expired.length === PRUNE_RUN_PROMPTS_BATCH) {
            await ctx.scheduler.runAfter(0, internal.triggers.functions.pruneExpiredRunPrompts, {});
        }

        return null;
    });

/** The end of a workflow run the trigger started: it counts toward the trigger's failure streak as an agent's run does. */
export const settleWorkflowRun = internalMutation
    .input({
        counts: v.boolean(),
        error: v.optional(v.string()),
        startedAt: v.number(),
        status: v.union(v.literal("completed"), v.literal("failed")),
        triggerId: v.id("triggers"),
        workflowExecutionId: v.id("workflowExecutions"),
    })
    .output(v.null())
    .mutation(async ({ args: { counts, error, startedAt, status, triggerId, workflowExecutionId }, ctx }) => {
        const trigger = await ctx.db.get("triggers", triggerId);

        if (!trigger || !(await settleFailureStreak(ctx, trigger, startedAt, runOutcome(status, counts)))) {
            return null;
        }

        await ctx.db.patch("triggers", triggerId, withoutUndefined({ lastError: error?.slice(0, 500) }));
        await notifyQuietly(ctx, {
            body: pausedNoticeBody(error),
            dedupeKey: `trigger-paused:${triggerId}:${workflowExecutionId}`,
            link: "/dashboard/settings/chat/triggers",
            outcome: "failure",
            title: trigger.name,
            type: "trigger",
            userId: trigger.userId,
        });

        return null;
    });

/** The scope recording that the person was told of a trigger whose deliveries their daily limit refuses. */
const LIMIT_TOLD_SCOPE = "trigger-limit-told";

const LIMIT_TOLD_BODY =
    "You've reached your daily limit for task runs, so what is delivered to this trigger does not run until tomorrow. You are told this once a day. Its history has every delivery.";

/** Whether the person is still to be told that their daily limit refuses this trigger's deliveries: once until the limit is renewed, however many arrive. */
const isLimitNews = async (ctx: MutationCtx, trigger: Doc<"triggers">): Promise<boolean> =>
    await claimOnce(ctx, LIMIT_TOLD_SCOPE, trigger._id, (await dailyLimitEndsAt(ctx, trigger.userId)) - ctx.now, trigger.userId);

/** The write behind {@link updateExecution}, in the caller's transaction. `detail`: what the notice says, in place of the error alone. */
export const settleExecution = async (
    ctx: MutationCtx,
    {
        detail,
        error,
        executionId,
        isDelivery,
        news,
        permanent,
        prompt,
        quotesThread,
        status,
        threadId,
        userFixable,
        workflowExecutionId,
    }: {
        detail?: string;
        error?: string;
        executionId: Id<"triggerExecutions">;
        /** A webhook's sender began it, not the person: many can come, and what stands in the way of all of them is told once. */
        isDelivery?: boolean;
        /** Another end than the one that was told before, of a run that went on: a notice of its own. */
        news?: string;
        permanent?: boolean;
        prompt?: string;
        quotesThread?: boolean;
        status: string;
        threadId?: string;
        userFixable?: boolean;
        workflowExecutionId?: Id<"workflowExecutions">;
    },
): Promise<void> => {
    const execution = await ctx.db.get("triggerExecutions", executionId);

    if (!execution) {
        return;
    }

    // Only the first settlement writes: a redelivery (or a catch path that settles again) must not relabel the row.
    const settling = execution.status === "running";
    const settled = settling ? { error, status, threadId } : { error: execution.error, status: execution.status, threadId: execution.threadId };

    if (settling) {
        await ctx.db.patch("triggerExecutions", executionId, {
            status,
            ...(threadId && { threadId }),
            ...(workflowExecutionId && { workflowExecutionId }),
            ...(error && { error }),
            ...(prompt !== undefined && withoutUndefined({ prompt, promptExpiresAt: ctx.now + RUN_PROMPT_RETENTION_MS, quotesThread })),
            completedAt: ctx.now,
        });

        // A saved prompt is cleared by this shard's housekeeping, which visits only shards active in the last 30 days:
        // a routine that keeps running for an owner who no longer signs in must keep its shard in that set.
        if (prompt !== undefined) {
            await noteShardActivity(ctx);
        }
    }

    if (settled.status !== "completed" && settled.status !== "failed") {
        return;
    }

    const trigger = await ctx.db.get("triggers", execution.triggerId);

    if (!trigger) {
        return;
    }

    // The streak moves on the first settlement only; `pausedTrigger` and `pausedPermanently` remember it, so a redelivery
    // (which may not repeat `permanent`) says the same thing.
    let paused = execution.pausedTrigger === true;
    let pausedPermanently = execution.pausedPermanently === true;

    if (settling) {
        // A workflow that started has not succeeded yet: its own end counts (`settleWorkflowRun`).
        const outcome = workflowExecutionId === undefined ? runOutcome(settled.status, userFixable, permanent) : "transient";

        paused = await settleFailureStreak(ctx, trigger, execution.startedAt, outcome);
        pausedPermanently = paused && permanent === true;

        if (paused) {
            await ctx.db.patch("triggerExecutions", executionId, { pausedTrigger: true, ...(pausedPermanently && { pausedPermanently: true }) });
        }

        // A permanent pause names its cause on the trigger in this same write, so the trigger list cannot show the pause
        // without it, whatever happens to the caller's later bookkeeping.
        if (pausedPermanently && settled.error) {
            await ctx.db.patch("triggers", trigger._id, { lastError: settled.error });
        }
    }

    // The run it started is its last: switch it off, now that it no longer needs to be admitted.
    if (settling) {
        await switchOffFiredMoment(ctx, trigger, execution.firing);
        // A connector source's mail joins its cursor only when the run that was given it completed.
        await settleConnectorHold(ctx, trigger, execution.firing, settled.status === "completed");
    }

    if (settled.status === "completed" && (workflowExecutionId ?? execution.workflowExecutionId) !== undefined) {
        return;
    }

    const isLimited = isDelivery === true && settled.error === DAILY_LIMIT_MESSAGE;

    if (isLimited && !(await isLimitNews(ctx, trigger))) {
        return;
    }

    const body = isLimited ? LIMIT_TOLD_BODY : (detail ?? settled.error);

    // Sent again on a redelivery: `notify` is idempotent on the key, so this only restores a notice that was lost.
    const noticeId = await notifyQuietly(ctx, {
        // One pause per streak: the execution that tipped it names the episode, so a later run of the same
        // (already paused) trigger cannot send a second one.
        dedupeKey: [paused ? `trigger-paused:${trigger._id}:${executionId}` : `trigger:${executionId}`, news].filter(Boolean).join(":"),
        emailOutcome: Boolean(settled.threadId),
        link: settled.threadId ? `/chat/${settled.threadId}` : "/dashboard/settings/chat/triggers",
        outcome: settled.status === "completed" ? "success" : "failure",
        title: trigger.name,
        type: "trigger",
        userId: trigger.userId,
        ...(paused ? { body: pausedNoticeBody(settled.error, pausedPermanently) } : body && { body }),
    });

    if (isLimited && noticeId === null) {
        // Not written: the next delivery tells it.
        await releaseClaim(ctx, LIMIT_TOLD_SCOPE, trigger._id);
    }

    // The announcement is owed to the destination the routine named when the run FIRST settled with a result and a chat, and is
    // remembered on the run: a redelivered settlement retries one that was not scheduled, never one enabled since, and never
    // sends again after its claim expired.
    let announceTo = execution.deliverTo;

    if (settling) {
        announceTo = settled.status === "completed" && settled.threadId ? trigger.deliverTo : undefined;
    }

    if (announceTo !== undefined && settled.threadId && execution.deliveryQueued !== true) {
        if (settling) {
            await ctx.db.patch("triggerExecutions", executionId, { deliverTo: announceTo });
        }

        const outcome = await queueMessengerDelivery(ctx, {
            connectionId: announceTo,
            kind: "trigger",
            name: trigger.name,
            runKey: executionId,
            sourceId: trigger._id,
            threadId: settled.threadId,
            userId: trigger.userId,
        });

        if (outcome === "queued") {
            await ctx.db.patch("triggerExecutions", executionId, { deliveryQueued: true });
        }
    }
};

/**
 * Closes an execution and tells the owner. A run is counted toward the trigger's failure
 * streak once, on the `running` to settled transition of its own execution row: a
 * redelivered call finds it already settled. `userFixable` marks a failure only the owner
 * can cure, and `permanent` one no later run can cure, which pauses the trigger at once;
 * any other failure leaves the streak where it was.
 */
export const updateExecution = internalMutation
    .input({
        error: v.optional(v.string()),
        executionId: v.id("triggerExecutions"),
        // A webhook's sender began it: the daily limit is told once a day for all its trigger's deliveries.
        isDelivery: v.optional(v.boolean()),
        permanent: v.optional(v.boolean()),
        // The prompt the run was given, for the run log. Written only by the settle that changes the row.
        prompt: v.optional(v.string().max(MAX_LENGTH.long)),
        // With the prompt: it quoted a thread a routine checks first, which the export leaves out (`collectTriggerRunsForExport`).
        quotesThread: v.optional(v.boolean()),
        status: v.string(),
        threadId: v.optional(v.string()),
        userFixable: v.optional(v.boolean()),
        // The workflow run it started; that run tells its owner how it ends, so a start sends no notice.
        workflowExecutionId: v.optional(v.id("workflowExecutions")),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await settleExecution(ctx, args);

        return null;
    });

export const setTriggerEnabledInternal = internalMutation
    .input({
        enabled: v.boolean(),
        triggerId: v.id("triggers"),
    })
    .output(v.null())
    .mutation(async ({ args: { enabled, triggerId }, ctx }) => {
        const stored = await ctx.db.get("triggers", triggerId);
        const trigger = stored && enabled && stored.enabled !== true ? await inPersonZone(ctx, stored) : stored;
        const firstRun = enabled && trigger ? firstRunOf(trigger, ctx.now) : undefined;
        const eventArm = enabled && trigger?.type === "event" && trigger.enabled !== true ? armEventTrigger(trigger, ctx.now, true) : undefined;

        if (eventArm !== undefined && trigger) {
            await assertAgentFollowUpPlace(ctx, trigger);
        }

        await ctx.db.patch("triggers", triggerId, {
            enabled,
            updatedAt: ctx.now,
            ...(enabled && trigger && trigger.enabled !== true && { enabledAt: ctx.now, failureStreak: 0 }),
            ...(firstRun !== undefined && { nextTriggerAt: firstRun }),
            ...(trigger?.timezone !== undefined && trigger.timezone !== stored?.timezone && { timezone: trigger.timezone }),
            ...eventArm,
            ...(!enabled && trigger?.type === "event" && eventStateSwitchedOff(trigger.eventState)),
        });

        if (enabled && trigger) {
            await noteShardDue(ctx, eventArm?.nextTriggerAt ?? firstRun ?? trigger.nextTriggerAt ?? ctx.now, trigger.userId);
        }

        return null;
    });
