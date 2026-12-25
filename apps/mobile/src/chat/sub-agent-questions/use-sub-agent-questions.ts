import type { Unsubscribe } from "@lunora/client";
import { useEffect, useState } from "react";

import { useAuth } from "@/auth/auth-state";
import { withCatch } from "@/lib/guarded";
import { getClient } from "@/lib/lunora";
import { useLive } from "@/lib/use-live";

import type { SubAgentQuestion, SubAgentQuestionList } from "./api";
import { readSubAgentParent, watchSubAgentQuestions } from "./api";

const NOTHING = (): Unsubscribe => () => {};

/** The live list of chat `parentThreadId`, or nothing at all while there is no chat to ask. */
const watchListOf = (parentThreadId: string | undefined) => (onRows: (rows: SubAgentQuestionList[]) => void, onError: (message: string) => void): Unsubscribe => {
    if (parentThreadId === undefined) {
        return NOTHING();
    }

    return watchSubAgentQuestions(getClient(), parentThreadId, onRows, onError);
};

/** One chat's parent as the server answered, kept with the account and chat it was read for. `parentId` is absent for a chat that is no sub-agent's. */
interface ParentRead {
    of: string;
    parentId: string | undefined;
}

/**
 * The questions waiting for the person's answer in chat `threadId`: those of the sub-agents the chat delegated to (its own list), and,
 * when the chat is itself a sub-agent's, that sub-agent's own question, read through its parent (the only list the server offers).
 * Live while the chat is open, and only from the server: a saved copy holds no question, and a failed read (a locked parent, a lost
 * sign-in) shows none rather than guess.
 */
export const useSubAgentQuestions = (threadId: string | undefined): { cut: boolean; questions: SubAgentQuestion[] } => {
    const { hasToken, status, user } = useAuth();
    const isReady = status === "signed-in" && hasToken && user !== undefined && threadId !== undefined;
    const readFor = `${user?.id ?? ""}:${threadId ?? ""}`;
    const [parent, setParent] = useState<ParentRead | undefined>(undefined);

    useEffect(() => {
        if (!isReady || threadId === undefined) {
            return undefined;
        }

        let isCancelled = false;
        const read = async () => {
            // A chat that is no sub-agent's (or whose relationship cannot be read) simply has no parent to ask.
            const parentId = await withCatch(
                async () => await readSubAgentParent(getClient(), threadId),
                () => undefined,
            );

            if (!isCancelled) {
                setParent({ of: readFor, parentId });
            }
        };

        read();

        return () => {
            isCancelled = true;
        };
    }, [isReady, readFor, threadId]);

    const own = useLive<SubAgentQuestionList>(watchListOf(threadId), `sub-agent-questions:${threadId ?? ""}`);
    const parentId = parent?.of === readFor ? parent.parentId : undefined;
    const fromParent = useLive<SubAgentQuestionList>(watchListOf(parentId), `sub-agent-questions-of-parent:${parentId ?? ""}`);

    const ownLists = own.rows ?? [];
    // The parent's list holds every child's questions: this chat shows only its own, and the cut of the runs it shows.
    const parentLists = parentId === undefined
        ? []
        : (fromParent.rows ?? []).map((list) => {
            const mine = list.questions.filter((entry) => entry.childThreadId === threadId);
            const runs = new Set(mine.map((entry) => entry.runId));

            return { cut: list.cut.filter((runId) => runs.has(runId)), questions: mine };
        });
    const lists = [...ownLists, ...parentLists];

    return {
        cut: lists.some((list) => list.cut.length > 0),
        questions: lists.flatMap((list) => list.questions),
    };
};
