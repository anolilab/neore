import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { walkPath } from "../../agent/branch-rows";
import { patchMessage } from "../../agent/table-writes";
import { promptOriginOf, messageCarriesOutsideAgentText } from "../../chat/lib/attached-text";
import type { HostReplyReason } from "./reply";

/**
 * A prompt that was saved but that its agent never took: the computer was gone, its app stopped, or the person did, before the turn began. The prompt says so
 * (`providerMetadata.neore.unreceived`), because the stream that knew is swept after a week and a stopped turn leaves no reply. A saved session of the agent
 * does not hold such a prompt, so a new session must not be opened from it as if it did (`switch.ts#sawEverythingUpTo`): the agent would go on with older work.
 */
type HostState = Doc<"persistentStreams">["hostState"];

/**
 * Whether a turn that ended for `reason` never reached the agent. `accepted`: the computer did not take it. `received`: the computer had it and no word of the
 * agent came before the cut, so it may have been held for a session that never opened; told as not taken, since the other way round loses the prompt. An end
 * the computer itself reports as `failed` after it took the turn is the agent's own failure, and a Stop after it did is the person's wish.
 */
export const isUnreceived = (hostState: HostState, reason: HostReplyReason): boolean =>
    (hostState === "accepted" && reason !== "finished") || (hostState === "received" && (reason === "interrupted" || reason === "timeout"));

type NeoreMetadata = { neore?: Record<string, unknown> } | undefined;

const isMarked = (prompt: Doc<"messages">, mark: "neverSent" | "unreceived"): boolean => (prompt.providerMetadata as NeoreMetadata)?.neore?.[mark] === true;

/** Whether an agent may not have taken the prompt, as far as its turn's end said ({@link isUnreceived}). */
export const isUnreceivedPrompt = (prompt: Doc<"messages">): boolean => isMarked(prompt, "unreceived");

/** Whether it is known that no agent got the prompt (`HostTurnEnd.neverSent`). */
export const isNeverSent = (prompt: Doc<"messages">): boolean => isMarked(prompt, "neverSent");

const isPrompt = (row: Doc<"messages">): boolean => (row.message as { role?: string } | undefined)?.role === "user";

/** Keeps on the prompt of a turn that ended whether its agent ever took it, and apart from that whether it is known that it did not. A turn that was taken up again after a timeout ends twice: the later end counts. */
export const recordReceipt = async (
    ctx: MutationCtx,
    prompt: Doc<"messages">,
    { neverSent, unreceived }: { neverSent: boolean; unreceived: boolean },
): Promise<void> => {
    if (!isPrompt(prompt) || (isUnreceivedPrompt(prompt) === unreceived && isNeverSent(prompt) === neverSent)) {
        return;
    }

    const metadata = (prompt.providerMetadata ?? {}) as Record<string, unknown> & { neore?: Record<string, unknown> };

    await patchMessage(ctx.db, prompt._id, { providerMetadata: { ...metadata, neore: { ...metadata.neore, neverSent, unreceived } } as never });
};

/**
 * Whether a row is a prompt an API key sent that no agent ever took. It stands in the chat, and goes to no agent with the conversation either: refused for the
 * agent's mode, its words would reach that same agent in a handoff, with nothing that says whose they are. The person's own prompt goes along, taken or not.
 */
export const isUnreceivedOriginPrompt = (row: Doc<"messages">): boolean => {
    const message = row.message as Parameters<typeof messageCarriesOutsideAgentText>[0];

    return isUnreceivedPrompt(row) && messageCarriesOutsideAgentText(message) && promptOriginOf(message) !== undefined;
};

/** Rows read up from the leaf for the last prompt: its reply, and the few dividers and own turns of the agent that can follow it. */
const ROWS_AFTER_PROMPT = 20;
/** How often that many are read again above prompts that are passed over: a hundred of them, with their replies. */
const MAX_PAGES = 10;

/** Whether the last prompt on the path that ends at `leaf` was never taken by its agent. One of an API key's that nobody took is passed over: it misses nothing. */
export const isLastPromptUnreceived = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">, leaf: Doc<"messages">): Promise<boolean> => {
    let from: Doc<"messages"> | null = leaf;

    for (let page = 0; from && page < MAX_PAGES; page += 1) {
        const { next, rows } = await walkPath(ctx, threadId, from, { limit: ROWS_AFTER_PROMPT });
        const prompt = rows.find((row) => isPrompt(row) && !isUnreceivedOriginPrompt(row));

        if (prompt !== undefined) {
            return isUnreceivedPrompt(prompt);
        }

        from = rows.some((row) => isUnreceivedOriginPrompt(row)) ? next : null;
    }

    return false;
};
