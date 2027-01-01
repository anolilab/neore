/**
 * Codex takes nothing an API key sent (`docs/agents/acp-key-chats.md`, "Codex takes no key"). The computer refuses the key's own prompt by the agent's own name
 * (`apps/desktop/src/acp/origin-guard.ts`); what reaches an agent under the person's name, the backend alone can tell, and refuses here.
 */
import { isContinuePrompt } from "@neore/ai/utils";

import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { leafRowOf } from "../../agent/agent-switch";
import { collectHandoffSource, type HandoffSource } from "../../agent/handoff-source";
import { isKeyPrompt } from "../../chat/lib/attached-text";
import { isCodex, type TurnOrigin } from "./origin";
import { comesFromUntypedChat } from "./source-chat";
import { goesOnWithUntypedWork } from "./untyped-work";

/**
 * Whether a message for this session would bring Codex a key's prompt: the key's own send, a key's prompt the person sends again or edits (`sentAgain`), or
 * "Continue" after one.
 */
export const bringsCodexAKeysPrompt = async (
    ctx: QueryCtx,
    args: {
        origin: TurnOrigin | undefined;
        parentMessageId?: string;
        sentAgain: Doc<"messages"> | null | undefined;
        session: Doc<"acpSessions">;
        text: string;
        threadId: Id<"threads">;
    },
): Promise<boolean> => {
    const { origin, parentMessageId, sentAgain, session, text, threadId } = args;

    if (!isCodex(session.agentKey, session.agentLabel)) {
        return false;
    }

    if (origin !== undefined) {
        return origin.kind === "api_key";
    }

    if (sentAgain && isKeyPrompt(sentAgain.message as Parameters<typeof isKeyPrompt>[0])) {
        return true;
    }

    return isContinuePrompt(text) && (await goesOnWithUntypedWork(ctx, { isKeysAlone: true, parentMessageId, session, threadId }));
};

/** Whether `agent` is Codex and the session the chat comes from is not: one that is had what it had. */
export const isNewToCodex = (agent: { agentKey: string; agentLabel: string }, from: { agentKey: string; agentLabel: string } | undefined): boolean =>
    isCodex(agent.agentKey, agent.agentLabel) && (from === undefined || !isCodex(from.agentKey, from.agentLabel));

/** Whether the conversation holds a key's prompt: in what is handed over of this chat (`source`), or in the chat it was moved or branched from. */
export const holdsKeyPrompt = async (ctx: QueryCtx, threadId: Id<"threads">, source: Pick<HandoffSource, "keyPrompted">): Promise<boolean> =>
    source.keyPrompted || (await comesFromUntypedChat(ctx, threadId, { isKeysAlone: true }));

/** Whether taking this chat's work to `agent` would bring Codex a key's prompt. Asked before anything is pushed (`handoff.ts`). */
export const wouldBringCodexAKeysPrompt = async (
    ctx: QueryCtx,
    { agent, from, thread }: { agent: { agentKey: string; agentLabel: string }; from: Doc<"acpSessions">; thread: Doc<"threads"> },
): Promise<boolean> => {
    // The conversation is read only where the answer hangs on it.
    if (!isNewToCodex(agent, from)) {
        return false;
    }

    const leaf = await leafRowOf(ctx, thread);

    return leaf !== null && (await holdsKeyPrompt(ctx, thread._id, await collectHandoffSource(ctx, thread._id, leaf)));
};
