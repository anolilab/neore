/**
 * The webhook signature schemes, declared once: `schema.ts` stores one, the
 * procedures accept and return it, `http.ts` keys its handlers on it and
 * `presets.ts` derives its type from it, so a new scheme cannot reach one and not
 * the others.
 *
 * An inline `v.union(...)` of literals: codegen resolves that, not one built by a call.
 */
import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

import { MAX_LENGTH } from "../lib/validators";
import { PRECHECK_MAX_SOURCES } from "./event-sources/types";

/** How a webhook delivery is signed; see `triggers/http.ts`. Absent on a row means "timestamped". */
export const vWebhookSignatureScheme = v.union(v.literal("timestamped"), v.literal("native"), v.literal("gitlab-token"));

export type WebhookSignatureScheme = Infer<typeof vWebhookSignatureScheme>;

/**
 * What an event trigger watches. One object per source, so a mismatched set of fields cannot be stored.
 * `intervalMinutes` is how often the condition is checked (at least five), `cooldownMinutes` how long a
 * source that keeps watching waits after it fires. A moment in time fires once.
 */
export const vEventSource = v.union(
    v.object({
        contains: v.optional(v.string()),
        cooldownMinutes: v.optional(v.number()),
        intervalMinutes: v.optional(v.number()),
        kind: v.literal("page"),
        selector: v.optional(v.string()),
        url: v.string(),
    }),
    v.object({ at: v.number(), kind: v.literal("time") }),
    v.object({
        cooldownMinutes: v.optional(v.number()),
        intervalMinutes: v.optional(v.number()),
        kind: v.literal("thread"),
        threadId: v.string(),
    }),
    // New mail in one of the person's own connected accounts (`connectors/gmail-feed.ts`): `connectionId` is their `userConnectors` row,
    // `filter` the search terms they added: `from:` and `subject:` terms, saved in the explicit form `formatMailFilter` writes (nothing else can be checked per message).
    v.object({
        connectionId: v.string(),
        cooldownMinutes: v.optional(v.number()),
        filter: v.optional(v.string()),
        intervalMinutes: v.optional(v.number()),
        kind: v.literal("connector"),
        provider: v.literal("gmail"),
    }),
);

export type EventSourceConfig = Infer<typeof vEventSource>;

/**
 * What the last checks left behind. The sources own `hash`/`matched` (page) and `lastOrder`/`lastStepOrder`
 * (thread); the scheduler owns the rest. An empty object means "no baseline yet": the first check records one.
 */
export const vEventState = v.object({
    // The connector source's firing whose run the jobs queue has taken but nothing has started yet: set when the queue accepts it, cleared
    // when its run settles. With `pendingRun` and the running executions it says the run can still settle, so its hold is kept
    // (`isEventRunOutstanding`) for as long as `CONNECTOR_RUN_GRACE_MS` after the firing.
    acceptedFiring: v.optional(v.number()),
    // When the watcher was last switched on or pointed at something else. A check carries it and is dropped if it changed
    // (`recordEventCheck`): a quick off/on leaves no other mark an old, in-flight check could be told apart by.
    armedAt: v.optional(v.number()),
    checkedAt: v.optional(v.number()),
    // Consecutive failed checks whose cause the owner can fix; at `TRIGGER_PAUSE_AFTER_FAILURES` the watcher pauses.
    checkFailures: v.optional(v.number()),
    // Consecutive failed checks that heal on their own (a timeout, an outage): they never pause the watcher, they only push the next check out.
    checkRetries: v.optional(v.number()),
    firedAt: v.optional(v.number()),
    hash: v.optional(v.string()),
    // The connector source's hold on the items its running firing was given: they join `seen` only when that run completes
    // (`settleConnectorHold`), and meanwhile no further firing starts. A hold nobody settled lapses (`CONNECTOR_HOLD_TTL_MS`).
    inFlight: v.optional(v.object({ firing: v.number(), ids: v.array(v.string()) })),
    lastOrder: v.optional(v.number()),
    lastStepOrder: v.optional(v.number()),
    // When the check now in flight was dispatched; `recordEventCheck` clears it. Found still set at the next dispatch, that check never reported.
    leasedAt: v.optional(v.number()),
    matched: v.optional(v.boolean()),
    // A firing whose run the jobs queue has not accepted yet; kept so a send that fails is tried again (`startEventRun`) and never lost.
    // `coalesced`: later occurrences folded into it while it waited.
    // `sensitive`: the payload holds the text of other people's mail, which the run log keeps no second copy of (`createExecution`).
    pendingRun: v.optional(v.object({ coalesced: v.optional(v.number()), firing: v.number(), payload: v.string(), sensitive: v.optional(v.boolean()) })),
    // The connector source's cursor: the ids of the mail already given to a completed run, or present at the first look. Absent = no first look yet.
    seen: v.optional(v.array(v.string())),
});

export type EventState = Infer<typeof vEventState>;

/**
 * The workflow a trigger starts instead of an agent (`triggers/workflow-target.ts`). `inputs` are the workflow's inputs as texts; one may
 * name the delivery with `{{payload.<field>}}`.
 */
export const vTriggerWorkflow = v.object({ inputs: v.optional(v.record(v.string(), v.string())), projectId: v.id("projects") });

export type TriggerWorkflow = Infer<typeof vTriggerWorkflow>;

/** A delivery on the person's computer, by the names of then: the turn it is (`streamId`) once it was sent, or how it waits for the computer until then. */
export const vTriggerRunComputer = v.object({
    agentLabel: v.string(),
    /** The delivery's own claim: it goes back when the agent never gets it, so that the sender may deliver it again. */
    claim: v.optional(v.object({ claimedAt: v.number(), key: v.string(), releaseUnlessRun: v.boolean(), scope: v.string() })),
    /** The `triggers.computerFrom` it was accepted under: once that is another, the computer does not get it any more. */
    computerFrom: v.optional(v.number()),
    deviceId: v.id("devices"),
    deviceName: v.string(),
    folderLabel: v.string(),
    /** The person pressed "Run now": the trigger may be off. */
    isManual: v.optional(v.literal(true)),
    streamId: v.optional(v.id("persistentStreams")),
    wait: v.optional(v.object({ lookAt: v.number(), reason: v.union(v.literal("computer_offline"), v.literal("computer_busy")), until: v.number() })),
});

/**
 * What a scheduled routine looks at before its agent runs (`triggers/precheck.ts`): a page (optionally one element of it)
 * or a thread. One object per kind, so a mismatched set of fields cannot be stored.
 */
export const vPrecheckSource = v.union(
    v.object({ kind: v.literal("page"), selector: v.optional(v.string()), url: v.string() }),
    v.object({ kind: v.literal("thread"), threadId: v.string() }),
);

export type PrecheckSource = Infer<typeof vPrecheckSource>;

/** "Check first": the sources to look at, and whether one utility-model call may also answer "nothing new". */
export const vPrecheck = v.object({
    model: v.optional(v.boolean()),
    sources: v.array(vPrecheckSource),
});

export type PrecheckConfig = Infer<typeof vPrecheck>;

/** {@link vPrecheck} as a client sends it, for a scheduled routine and a recurring task. Written out because every string input is capped inline. */
export const vPrecheckInput = v.object({
    model: v.optional(v.boolean()),
    sources: v
        .array(
            v.union(
                v.object({ kind: v.literal("page"), selector: v.optional(v.string().max(MAX_LENGTH.short)), url: v.string().max(MAX_LENGTH.url) }),
                v.object({ kind: v.literal("thread"), threadId: v.string().max(MAX_LENGTH.id) }),
            ),
        )
        .check((value) => value.length <= PRECHECK_MAX_SOURCES, { message: `at most ${String(PRECHECK_MAX_SOURCES)} sources` }),
});

/**
 * Where a routine last looked at one source. `at` is when a run that read it settled. `judged` is the signature of
 * content the model gate found nothing to do for, so the same content is not judged (and paid for) again.
 */
export const vPrecheckCursor = v.object({
    at: v.number(),
    hash: v.optional(v.string()),
    judged: v.optional(v.string()),
    key: v.string(),
    lastOrder: v.optional(v.number()),
    lastStepOrder: v.optional(v.number()),
});

export type PrecheckCursor = Infer<typeof vPrecheckCursor>;

/**
 * A source (a page or a thread) of a routine that checks first which could not be read, for a reason the owner can fix, `slots` times in a row since `since`.
 * The owner is told at the limit (`recordPrecheckReadability`). Kept beside the cursors, not in them: it is not what a run read.
 */
export const vPrecheckUnreadable = v.object({
    key: v.string(),
    since: v.number(),
    slots: v.number(),
});

export type PrecheckUnreadable = Infer<typeof vPrecheckUnreadable>;

/**
 * When a source of a routine that checks first was last observed, by a slot that read it or failed in a way the owner can fix. A
 * report older than this is ignored (`readabilityState`): checks can overlap and report out of order, and an older failure must not recreate a
 * streak a newer success ended, nor an older success erase a newer failure. A column of its own, beside the counts, which hold only a streak.
 */
export const vPrecheckSeen = v.object({
    at: v.number(),
    key: v.string(),
});

export type PrecheckSeen = Infer<typeof vPrecheckSeen>;

/**
 * What the checks left behind. `rev` counts committed cursors: a run that read the cursors at `rev` may take them only
 * while it is still `rev`. `inFlight` marks the run that holds the cursors until it settles, so an overlapping run cannot
 * deliver the same change twice; a run that died is replaced after `PRECHECK_IN_FLIGHT_HORIZON_MS`.
 */
export const vPrecheckState = v.object({
    cursors: v.array(vPrecheckCursor),
    inFlight: v.optional(v.object({ startedAt: v.number() })),
    rev: v.optional(v.number()),
});

export type PrecheckState = Infer<typeof vPrecheckState>;
