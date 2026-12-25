/**
 * What the agent has said about its tool calls so far, for a permission request that names a call and says nothing else about it: the
 * protocol lets a request carry the call's id alone, because the call was described in an update before it. Without this the card asks
 * the person to allow "a tool call", and another device refuses it as incomplete.
 *
 * Kept as the agent sent it, in memory only; `describePermission` masks what is shown. The calls of an agent's own children are kept
 * too: their updates are not part of the reply, and their requests are asked like any other.
 */
import { isRecord } from "./child-updates";

/** What a request shows of a call. */
const FIELDS = ["content", "kind", "locations", "rawInput", "title"] as const;

/** Calls kept at once: one that never ended (its agent went on without saying so) gives way to newer ones. */
const MAX_CALLS = 200;

type Call = Partial<Record<(typeof FIELDS)[number], unknown>>;

/** Whether a field says something: an absent, null or empty one does not, so it neither shows nor replaces anything. */
const says = (value: unknown): boolean => {
    if (["", null, undefined].includes(value as string)) {
        return false;
    }

    if (Array.isArray(value)) {
        return value.length > 0;
    }

    return !isRecord(value) || Object.keys(value).length > 0;
};

const saidBy = (source: Record<string, unknown>): Call => Object.fromEntries(FIELDS.filter((field) => says(source[field])).map((field) => [field, source[field]]));

export class KnownCalls {
    private readonly calls = new Map<string, Call>();

    /** Takes a `tool_call` or `tool_call_update` in. A `tool_call` starts afresh: an agent may give a new call an id it used before. */
    public note(update: Record<string, unknown>): void {
        const { sessionUpdate, status, toolCallId } = update;

        if (typeof toolCallId !== "string" || (sessionUpdate !== "tool_call" && sessionUpdate !== "tool_call_update")) {
            return;
        }

        const before = sessionUpdate === "tool_call" ? undefined : this.calls.get(toolCallId);

        this.calls.delete(toolCallId);

        // A call that ended has nothing left to ask for.
        if (status === "completed" || status === "failed") {
            return;
        }

        this.calls.set(toolCallId, { ...before, ...saidBy(update) });

        const [oldest] = this.calls.keys();

        if (oldest !== undefined && this.calls.size > MAX_CALLS) {
            this.calls.delete(oldest);
        }
    }

    /** The request's parameters with what it left out about its call filled in. What the request says itself always wins. */
    public complete(params: Record<string, unknown>): Record<string, unknown> {
        const { toolCall } = params;
        const known = isRecord(toolCall) && typeof toolCall.toolCallId === "string" ? this.calls.get(toolCall.toolCallId) : undefined;

        return known === undefined || !isRecord(toolCall) ? params : { ...params, toolCall: { ...toolCall, ...known, ...saidBy(toolCall) } };
    }

    public clear(): void {
        this.calls.clear();
    }
}
