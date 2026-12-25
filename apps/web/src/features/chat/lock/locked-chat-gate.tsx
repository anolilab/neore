import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { forgetUnlockProof, isThreadLockedError, onUnlockExpired, useUnlockProof } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useEffect, useId, useRef, useState } from "react";

import { DEFAULT_MESSAGE_OPTS } from "@/features/chat/core/constants/query-options";
import { dropClosedTabQueuesOf } from "@/features/chat/core/stores/closed-tab-queues";
import { removeStoredDraftsOf } from "@/features/chat/split/composer-drafts";
import { isHeldSendAndNextKeyRepeat } from "@/features/keyboard/lib/send-and-next-binding";
import { useCRPC } from "@/lib/lunora/crpc";

import { ThreadLockDialog } from "./thread-lock-dialog";

/**
 * Keeps a locked chat's view from mounting. Its composite read is refused with
 * THREAD_LOCKED until the proof is in memory; then this shows the unlock prompt
 * instead of the chat. The gate re-renders on every proof change, so the read is
 * rebuilt WITH the proof (`withUnlockProof` runs at build time) and a fresh one
 * is fetched: the chat appears on unlock and the prompt returns on relock.
 */
export const LockedChatGate = ({ children, lockedExtras, threadId }: { children: ReactNode; lockedExtras?: ReactNode; threadId: string }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const headingId = useId();
    const [unlocking, setUnlocking] = useState(false);
    // Set by a relock, cleared once a read without a proof answers. Until then the
    // chat's children stay unmounted, so nothing it read with the proof stays on screen.
    const [relocked, setRelocked] = useState(false);
    const proof = useUnlockProof(threadId);

    useEffect(
        () =>
            onUnlockExpired((relockedId) => {
                if (relockedId === threadId) {
                    setRelocked(true);
                }
            }),
        [threadId],
    );
    // The same args as the chat's own read, so the two share one subscription (`DEFAULT_MESSAGE_OPTS`).
    const { error, isSuccess } = useQuery(
        crpc.chat.composite.getThreadWithData.queryOptions({ messageOpts: DEFAULT_MESSAGE_OPTS, threadId: threadId as Id<"threads"> }),
    );

    // Adjusted during render rather than in an effect: the flag clears on the render that sees the answer.
    if (relocked && isSuccess) {
        setRelocked(false);
    }

    // A refused read with a proof in hand means that proof is stale (the passcode epoch
    // rotated on another tab or device). Forget it: that relocks the chat and drops what it
    // read. The next read carries no proof, is refused once more, and does not forget again.
    const staleProof = proof !== undefined && isThreadLockedError(error);

    useEffect(() => {
        if (staleProof) {
            forgetUnlockProof(threadId);
        }
    }, [staleProof, threadId]);

    // A refusal hides the chat whether or not a proof is held. A relocked chat stays hidden
    // while its read is pending. A relocked chat whose passcode was removed answers the read
    // with no proof, so it shows again.
    const refused = isThreadLockedError(error);
    const relockedAndPending = proof === undefined && relocked && !isSuccess && !error;

    // Which chat the gate shows now, and whether it still refuses it: read when the storage chunk arrives, after any unmount too.
    const shown = useRef({ refused, threadId });

    useEffect(() => {
        shown.current = { refused, threadId };
    }, [refused, threadId]);

    // The chat's composer never mounts while the gate holds, so its draft stored before the lock is removed from here, even when the
    // gate unmounted meanwhile (the chat is still locked). Only a chunk that loads after this chat unlocked does nothing: the
    // unlocked composer may already be storing its draft.
    useEffect(() => {
        if (!refused) {
            return;
        }

        // What a closed tab left queued here is the chat's content, kept on this device in plain text: it goes with the draft below.
        dropClosedTabQueuesOf(threadId);

        const stillLocked = (): boolean => shown.current.threadId !== threadId || shown.current.refused;

        void import("@/features/chat/split/stored-drafts")
            .then(({ lockStoredDraft }: typeof import("@/features/chat/split/stored-drafts")) => {
                if (stillLocked()) {
                    lockStoredDraft(threadId);
                }

                return undefined;
            })
            .catch(() => {
                // The chunk did not load, and the chat's composer stays unmounted while the gate refuses it: remove the draft here.
                if (stillLocked()) {
                    removeStoredDraftsOf(threadId);
                }
            });
    }, [refused, threadId]);

    if (!refused && !relockedAndPending) {
        // A relocked chat whose read fails for another reason shows that error, not the prompt, and its content stays unmounted.
        // The error is where a send-and-next handoff lands focus, as it is for the prompt's button.
        if (proof === undefined && relocked && error) {
            return (
                <>
                    {lockedExtras}
                    <section className="flex h-full flex-col items-center justify-center p-6 text-center" data-locked-gate="" role="alert">
                        <p className="text-destructive text-sm" data-focus-fallback="" tabIndex={-1}>
                            {error.message}
                        </p>
                    </section>
                </>
            );
        }

        return children;
    }

    return (
        <>
            {lockedExtras}
            <section aria-labelledby={headingId} className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center" data-locked-gate="">
                <h2 className="text-lg font-medium" id={headingId}>
                    {t`This chat is locked`}
                </h2>
                <p className="text-muted-foreground max-w-md text-sm">{t`Enter its passcode to read it in this browser. Closing the tab or staying idle locks it again.`}</p>
                <Button
                    data-focus-fallback=""
                    onClick={() => setUnlocking(true)}
                    onKeyDown={(event) => {
                        // A handoff may land here with Enter still held and Ctrl or Cmd already released: that repeat is not a press of this button.
                        if (isHeldSendAndNextKeyRepeat(event.nativeEvent)) {
                            event.preventDefault();
                        }
                    }}
                    type="button"
                >
                    {t`Unlock chat`}
                </Button>
                {unlocking && (
                    <ThreadLockDialog
                        mode="unlock"
                        onOpenChange={(open) => {
                            if (!open) {
                                setUnlocking(false);
                            }
                        }}
                        open
                        threadId={threadId}
                    />
                )}
            </section>
        </>
    );
};
