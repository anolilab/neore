"use client";

import { useLingui } from "@lingui/react/macro";
import { useUnlockProof } from "@neore/client-runtime";
import { useCallback, useLayoutEffect, useRef } from "react";
import { toast } from "sonner";

import { useThreadManager } from "@/features/chat/core/hooks/use-thread-manager";
import { getValidThreadId } from "@/features/chat/core/utils/thread-id";

import type { ForkRefusal, ForkTarget } from "./fork-logic";
import { forkGateRefusal, forkRefusalOf } from "./fork-logic";

/**
 * Chats with a fork out in this tab. A second Enter while one is out sends nothing: `branchThread` takes no client id, so the
 * server could not tell the two apart and would make two chats.
 */
const forking = new Set<string>();

/** What the composer knows when the person runs `/fork`. */
export interface ForkCall {
    hasFiles: boolean;
    isStreaming: boolean;
    text: string;
}

type CreateBranch = ReturnType<typeof useThreadManager>["createBranch"];

/** Makes the fork and tells how it ended; a module-level function, as the compiler bails out of `finally` in a component. */
const runFork = async (createBranch: CreateBranch, threadId: string, target: ForkTarget, unlockProof: string | undefined): Promise<"forked" | ForkRefusal> => {
    forking.add(threadId);

    try {
        await createBranch(threadId, target.index, undefined, target.id, unlockProof);

        return "forked";
    } catch (error) {
        return forkRefusalOf(error);
    } finally {
        forking.delete(threadId);
    }
};

/**
 * `/fork` in the composer: a new chat that continues from this chat's last finished reply, opened as the fork's own route does
 * (`useThreadManager#createBranch`). Resolves to whether the chat was forked, so the caller keeps the typed command when it was not;
 * a refusal, the server's included, is told in a toast and changes nothing.
 */
const useForkChat = (state: {
    isOwner: boolean | undefined;
    target: ForkTarget | null;
    threadId: string | undefined;
}): { fork: (call: ForkCall) => Promise<boolean> } => {
    const { t } = useLingui();
    const unlockProof = useUnlockProof(state.threadId);
    const { createBranch } = useThreadManager(false, state.threadId);
    // Read when the command runs, not when the callback was made: the reply list moves while the person types.
    const latest = useRef({ ...state, createBranch, unlockProof });

    useLayoutEffect(() => {
        latest.current = { ...state, createBranch, unlockProof };
    });

    const fork = useCallback(
        async (call: ForkCall) => {
            const { createBranch: branch, isOwner, target, threadId: rawThreadId, unlockProof: proof } = latest.current;
            const threadId = getValidThreadId(rawThreadId);
            const gate = forkGateRefusal({ ...call, isOwner, target, threadId });

            if (gate !== undefined) {
                const messages = {
                    busy: t`Wait for the reply to finish, then try again.`,
                    has_files: t`/fork takes no files. Remove them to fork this chat.`,
                    has_text: t`/fork takes no text after it. Remove the text to fork this chat.`,
                    no_reply: t`There is no finished reply to fork from yet.`,
                    no_thread: t`Send a message first. There is nothing to fork yet.`,
                    not_owner: t`Only the owner of a chat can fork it.`,
                };

                toast.info(messages[gate]);

                return false;
            }

            if (threadId === undefined || target === null || forking.has(threadId)) {
                return false;
            }

            const outcome = await runFork(branch, threadId, target, proof);

            if (outcome === "forked") {
                return true;
            }

            const messages = {
                failed: t`Could not fork the chat. Try again.`,
                locked: t`Unlock this chat to fork it.`,
                moving: t`This chat is moving to its worktree. Try again in a moment.`,
                not_owner: t`Only the owner of a chat can fork it.`,
                rate_limited: t`Too many forks in a short while. Try again in a minute.`,
                unavailable: t`This chat cannot be forked.`,
            };

            toast.error(messages[outcome]);

            return false;
        },
        [t],
    );

    return { fork };
};

export default useForkChat;
