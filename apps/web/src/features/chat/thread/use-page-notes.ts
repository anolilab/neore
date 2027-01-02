/**
 * The composer of one chat takes the notes on places of a page that the desktop app hands over (`core/utils/page-note-intake.ts`). It waits
 * as for a prompt written for the chat (`composer-prefill.ts`): until the stored draft is back and no send of the chat is starting, so the
 * notes join the draft and are not lost under it.
 */
import { useEffect, useEffectEvent } from "react";

import type { PageNote } from "@/features/chat/core/utils/page-note";
import { nextPageNoteNumber, pageNoteFileName } from "@/features/chat/core/utils/page-note";
import type { PageNoteResult, PageNotesRequest } from "@/features/chat/core/utils/page-note-requests";
import { pageNotesChannel } from "@/features/chat/core/utils/page-note-requests";
import { isSendStarting, subscribeSendStarting } from "@/features/chat/core/utils/send-in-flight";
import { useBoundDraftStore } from "@/features/chat/split/composer-drafts";

/**
 * `target` is the chat whose notes this composer takes, `null` for the new chat's composer, `undefined` for one that takes none.
 * `handle` puts them in and says what it did.
 */
export const useComposerPageNotes = (
    target: string | null | undefined,
    handle: (request: PageNotesRequest) => PageNoteResult,
    { awaitStoredDraft = false } = {},
): void => {
    const onRequest = useEffectEvent(handle);

    useEffect(() => {
        if (target === undefined) {
            return undefined;
        }

        const threadId = target ?? undefined;
        const drain = (): void => {
            const pending = pageNotesChannel.store.getState().pending?.payload;

            if (pending === undefined || pending.threadId !== threadId) {
                return;
            }

            if (threadId !== undefined) {
                const bound = useBoundDraftStore.getState();

                if (isSendStarting(threadId) || (awaitStoredDraft && (!bound.owners.has(threadId) || bound.restoreAfterSendFor === threadId))) {
                    return;
                }
            }

            const request = pageNotesChannel.store.getState().take();

            request?.answer(onRequest(request));
        };

        drain();

        const stopRequests = pageNotesChannel.store.subscribe(drain);
        const stopBound = awaitStoredDraft ? useBoundDraftStore.subscribe(drain) : undefined;
        const stopSend = subscribeSendStarting(drain);

        return () => {
            stopRequests();
            stopBound?.();
            stopSend();
        };
    }, [awaitStoredDraft, target]);
};

/**
 * The notes as a draft takes them: one picture each, carrying the page's words, numbered after those the draft holds, and the person's own
 * words as the lines after what is typed.
 */
export const draftPageNotes = (
    notes: PageNotesRequest["notes"],
    attachments: ReadonlyArray<{ pageNote?: PageNote }>,
): { files: File[]; pageNotes: PageNote[]; text: string } => {
    const first = nextPageNoteNumber(attachments);
    const pageNotes = notes.map(({ page, spot }, index) => {
        return { number: first + index, page, spot };
    });

    return {
        files: notes.map(({ picture }, index) => new File([picture as Uint8Array<ArrayBuffer>], pageNoteFileName(first + index), { type: "image/jpeg" })),
        pageNotes,
        text: notes.map(({ note }, index) => `${String(first + index)}. ${note.trim()}`).join("\n"),
    };
};
