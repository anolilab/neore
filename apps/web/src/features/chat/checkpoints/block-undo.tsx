"use client";

/**
 * "Undo" for one block of what a coding agent's turn changed, in the turn's diff. Offered only to the chat's owner, for a file
 * whose blocks are its recorded states' (`hostChanges.files[].recorded`), where the turn's checkpoint says a block may be
 * undone on the thread's computer. The page names a block by a fingerprint of what it shows (`@neore/ai/utils/diff-blocks`):
 * the computer finds the block in its own record and writes only if the file is still exactly what it knows.
 */

import { useLingui } from "@lingui/react/macro";
import { blockId, diffBlocks } from "@neore/ai/utils/diff-blocks";
import type { Id } from "@neore/backend/dataModel";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import type { FC, ReactNode } from "react";
import { useEffect, useMemo, useState } from "react";

import { getLocalizedError } from "@/features/auth/lib/utilities";
import { useChatMessages } from "@/features/chat/core/context/chat-context";
import type { UIMessage } from "@/lib/agent";
import { useCRPC } from "@/lib/lunora/crpc";

import type { BlockUndo, OfferedBlock } from "./block-undo-rows";
import { BlockUndoContext } from "./block-undo-rows";
import useRestoreCopy from "./restore-copy";
import { applyOutcomeOf, restoredFiles } from "./restore-plan";
import useThreadCheckpoint from "./use-thread-checkpoint";

type Named = Omit<OfferedBlock, "isUndone">;

/** The blocks of a patch's recorded files, each with its fingerprint. Worked out after the first draw: a digest is asynchronous. */
const useNamedBlocks = (changes: NonNullable<UIMessage["hostChanges"]>): ReadonlyArray<Named> => {
    const { files, patch } = changes;
    const [named, setNamed] = useState<ReadonlyArray<Named>>([]);

    useEffect(() => {
        let isCurrent = true;
        const recorded = new Set(files.filter((file) => file.recorded === true).map((file) => file.path));
        const name = async (): Promise<void> => {
            const blocks = typeof patch === "string" ? diffBlocks(patch).filter((block) => recorded.has(block.path)) : [];
            const all = await Promise.all(
                blocks.map(async (block) => {
                    return { from: block.newStart + 1, id: await blockId(block), path: block.path, to: block.newStart + block.newCount };
                }),
            );

            if (isCurrent) {
                setNamed(all);
            }
        };

        void name();

        return () => {
            isCurrent = false;
        };
    }, [files, patch]);

    return named;
};

interface BlockUndoProviderProps {
    changes: NonNullable<UIMessage["hostChanges"]>;
    children: ReactNode;
    /** The reply these changes belong to. */
    messageId: string;
    threadId: string;
}

export const BlockUndoProvider: FC<BlockUndoProviderProps> = ({ changes, children, messageId, threadId }) => {
    const { t } = useLingui();
    const copy = useRestoreCopy();
    const crpc = useCRPC();
    const { messages } = useChatMessages();
    const reply = messages.find((message) => message.id === messageId);
    // The prompt a reply answers shares its `order`, and a checkpoint is named by that prompt.
    const prompt = messages.find((message) => message.order === reply?.order && message.role !== "assistant");
    const promptId = prompt?.id ?? "";
    const { checkpoint } = useThreadCheckpoint(promptId);
    const named = useNamedBlocks(changes);
    const [asked, setAsked] = useState<{ callId?: string; id: string; redo: boolean } | undefined>();
    const [failure, setFailure] = useState<string | undefined>();
    const typedThreadId = threadId as Id<"threads">;

    const { isPending, mutate } = useMutation({
        ...crpc.acp.checkpoints.undoHostBlock.mutationOptions(),
        onError: (error) => {
            setFailure(getLocalizedError({ error, t }));
        },
        onSuccess: (result) => {
            if (result.sent && result.callId !== undefined) {
                setAsked((current) => current && { ...current, callId: result.callId });

                return;
            }

            setFailure(copy.startReason(result.reason ?? "invalid"));
        },
    });
    const read = useQuery(
        crpc.acp.checkpoints.getRestorePlan.queryOptions(asked?.callId === undefined ? skipToken : { callId: asked.callId, threadId: typedThreadId }),
    );
    const outcome = asked?.callId === undefined ? undefined : applyOutcomeOf(read.data);
    const isRunning = isPending || (outcome?.kind === "running" && !read.isError);

    const saidText = (): string | undefined => {
        if (failure !== undefined) {
            return failure;
        }

        if (isRunning) {
            return asked?.redo === true ? t`Putting the change back…` : t`Undoing the change…`;
        }

        if (read.isError || outcome?.kind === "unavailable") {
            return copy.resultUnavailable;
        }

        if (outcome?.kind !== "ended" || restoredFiles(outcome.phrase)) {
            return undefined;
        }

        return outcome.phrase === "folder_changed" ? t`The file changed since this turn, so nothing was done.` : copy.endPhrase(outcome.phrase);
    };

    const text = saidText();
    const undoneBlocks = checkpoint?.blocks?.undone;
    const value = useMemo((): BlockUndo => {
        const undone = new Set(undoneBlocks);

        return {
            blocks:
                undoneBlocks === undefined
                    ? []
                    : named.map((block) => {
                          return { ...block, isUndone: undone.has(block.id) };
                      }),
            isBusy: isRunning,
            said: asked && text !== undefined ? { id: asked.id, isRunning, text } : undefined,
            toggle: (block) => {
                setFailure(undefined);
                setAsked({ id: block.id, redo: block.isUndone });
                mutate({ block: block.id, messageId: promptId, redo: block.isUndone, threadId: typedThreadId });
            },
        };
    }, [asked, isRunning, mutate, named, promptId, text, typedThreadId, undoneBlocks]);

    return <BlockUndoContext value={value}>{children}</BlockUndoContext>;
};
