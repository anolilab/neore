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
    // `filter` the search terms they added (a sender, a label).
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
