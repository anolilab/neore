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
import { isCodex } from "./origin";
import { comesFromUntypedChat } from "./source-chat";
import { goesOnWithUntypedWork } from "./untyped-work";
import { KEYS_ONLY } from "./work-policy";

/**
 * Whether the person's own message brings a key's prompt back: one they send again or edit (`sentAgain`), or "Continue" after one. The agent it is for may be Codex
 * under a name that does not say so, so this is also signed with the call (`keyWords`) for the computer, which knows.
 */
export const goesOnWithKeysPrompt = async (
    ctx: QueryCtx,
    args: { parentMessageId?: string; sentAgain: Doc<"messages"> | null | undefined; session: Doc<"acpSessions">; text: string; threadId: Id<"threads"> },
): Promise<boolean> => {
    const { parentMessageId, sentAgain, session, text, threadId } = args;

    if (sentAgain && isKeyPrompt(sentAgain.message as Parameters<typeof isKeyPrompt>[0])) {
        return true;
    }

    return isContinuePrompt(text) && (await goesOnWithUntypedWork(ctx, { parentMessageId, policy: KEYS_ONLY, session, threadId }));
};

/** Whether `agent` is Codex and the session the chat comes from is not: one that is had what it had. */
export const isNewToCodex = (agent: { agentKey: string; agentLabel: string }, from: { agentKey: string; agentLabel: string } | undefined): boolean =>
    isCodex(agent.agentKey, agent.agentLabel) && (from === undefined || !isCodex(from.agentKey, from.agentLabel));

/**
 * Whether the conversation holds a key's prompt: in what is handed over of this chat (`source`), or in the chat it was moved or branched from. Nothing of that
 * earlier chat is part of it once this one was cleared (`/clear`).
 */
export const holdsKeyPrompt = async (ctx: QueryCtx, threadId: Id<"threads">, source: Pick<HandoffSource, "keyPrompted" | "reachedReset">): Promise<boolean> =>
    source.keyPrompted || (!source.reachedReset && (await comesFromUntypedChat(ctx, threadId, KEYS_ONLY)));

/** Whether what a handoff of this chat is made of holds a key's prompt ({@link holdsKeyPrompt}). */
export const handsOverKeysPrompt = async (ctx: QueryCtx, thread: Doc<"threads">): Promise<boolean> => {
    const leaf = await leafRowOf(ctx, thread);

    return leaf !== null && (await holdsKeyPrompt(ctx, thread._id, await collectHandoffSource(ctx, thread._id, leaf)));
};

/** Whether taking this chat's work to `agent` would bring Codex a key's prompt. Asked before anything is pushed (`handoff.ts`). */
export const wouldBringCodexAKeysPrompt = async (
    ctx: QueryCtx,
    { agent, from, thread }: { agent: { agentKey: string; agentLabel: string }; from: Doc<"acpSessions">; thread: Doc<"threads"> },
): Promise<boolean> =>
    // The conversation is read only where the answer hangs on it.
    isNewToCodex(agent, from) && (await handsOverKeysPrompt(ctx, thread));

/**
 * What the handoff a chat owes its session (`owed`, from `owedHandoffOf`) means for the keys' words: whether it holds a key's prompt (`keyWords`, signed
 * with the call so a computer that knows Codex under another name refuses it) and whether that keeps it from a session that IS Codex (`refused`).
 * One answer for a prompt sent from the app (`send.ts`) and for one typed at the computer (`fork-hold.ts`).
 */
export const handoffKeyStanding = async (
    ctx: QueryCtx,
    {
        owed,
        session,
        thread,
    }: { owed: { hasTurns: boolean } | undefined; session: Pick<Doc<"acpSessions">, "agentKey" | "agentLabel">; thread: Doc<"threads"> },
): Promise<{ keyWords: boolean; refused: boolean }> => {
    const keyWords = owed?.hasTurns === true && (await handsOverKeysPrompt(ctx, thread));

    return { keyWords, refused: keyWords && isCodex(session.agentKey, session.agentLabel) };
};

/**
 * Whether a send must not go to its session because that is Codex and the send brings it a key's words: an API key's own message, one the person sends
 * again that brings them back (`repeatsKeys`), or the conversation a new session is handed (`wouldBeHandedKeys`). Asked before anything is written.
 */
export const refusesKeysPromptToCodex = async (
    ctx: QueryCtx,
    {
        origin,
        repeatsKeys,
        session,
        thread,
        wouldBeHandedKeys,
    }: {
        origin: { kind: string } | undefined;
        repeatsKeys: boolean;
        session: Pick<Doc<"acpSessions">, "agentKey" | "agentLabel">;
        thread: Doc<"threads">;
        wouldBeHandedKeys: boolean;
    },
): Promise<boolean> =>
    isCodex(session.agentKey, session.agentLabel) &&
    (origin?.kind === "api_key" || repeatsKeys || (wouldBeHandedKeys && (await handsOverKeysPrompt(ctx, thread))));

/** Whether a send that reached its session is signed `keyWords`: what it says again, or what its owed handoff holds, when it is the person's own message. */
export const signsKeyWords = ({ handsOverKeys, origin, repeatsKeys }: { handsOverKeys: boolean; origin: unknown; repeatsKeys: boolean }): boolean =>
    repeatsKeys || (origin === undefined && handsOverKeys);
