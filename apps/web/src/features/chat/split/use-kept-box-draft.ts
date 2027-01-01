import type { DraftFrom } from "@neore/backend/not-typed-text";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { draftGeneration, saveWorkerDraft } from "./composer-drafts";

/** The pause after the last edit before the stored copy is written, as for the chat composer (`DRAFT_WRITE_DELAY_MS`, not imported: that module loads lazily). */
const STORE_DELAY_MS = 400;

/** What a box needs to keep its draft across a reload. */
export interface StoredBox {
    /** Where the text came from, when it begins with words the person did not write. Kept across a reload too. */
    draftFrom?: () => DraftFrom | undefined;
    /** Whether the person typed all of what `read` answers. Kept for the next box, not across a reload. */
    isTyped: () => boolean;
    /** Puts the stored draft into the box. Called only while the box is still empty, so what was typed meanwhile wins. */
    onRestore: (text: string, draftFrom?: DraftFrom) => void;
    /** Changes whenever what `read` answers can have changed: the stored copy is written after it. */
    revision: string;
    /** The account the draft belongs to; none, none stored. */
    userId: string | undefined;
}

/**
 * Keeps what is in a thread's message box when the box goes (another thread is opened, another pane takes focus), for the next box of that
 * thread to start with (`peekWorkerDraft`). For the composers that hold their text themselves: the coding agent's and a worker's. `read`
 * answers the whole draft as text, its chips as the text they stand for. A box that outlives its account keeps nothing for the next one.
 *
 * With `stored` the draft is also kept in `localStorage` for a reload, under the account (`stored-drafts.ts`, loaded lazily): written after
 * each edit and at once when the page is hidden, the box goes, or the returned `flush` is called (a send starts: what it carries is no
 * longer a draft, so a reload during it does not bring it back). The stored copy is the box's own `read`, so a send in flight is never in it.
 */
export const useKeptBoxDraft = (threadId: string, read: () => string, stored?: StoredBox): { flush: () => void } => {
    const [generation] = useState(() => draftGeneration());
    const readNow = useEffectEvent(read);
    const restoreNow = useEffectEvent((text: string, draftFrom?: DraftFrom) => stored?.onRestore(text, draftFrom));
    const isTypedNow = useEffectEvent(() => stored?.isTyped() === true);
    const draftFromNow = useEffectEvent(() => stored?.draftFrom?.());
    const userId = stored?.userId;
    const revision = stored?.revision;
    const writer = useRef<(() => void) | undefined>(undefined);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

    const flush = () => {
        clearTimeout(timer.current);
        timer.current = undefined;
        writer.current?.();
    };

    const flushNow = useEffectEvent(flush);

    useEffect(() => {
        if (userId === undefined) {
            return undefined;
        }

        let current = true;

        void import("./stored-drafts")
            .then((module) => {
                if (!current) {
                    return undefined;
                }

                const binding = module.bindBoxDrafts(userId);
                const kept = module.readBoxDraft(binding, threadId);

                // Only into a box nothing was typed in (or kept in memory for) meanwhile.
                if (kept !== undefined && readNow() === "") {
                    restoreNow(kept.text, kept.draftFrom);
                }

                writer.current = () => module.writeBoxDraft(binding, threadId, readNow(), draftFromNow());
                writer.current();

                return undefined;
            })
            .catch(() => {
                // The chunk did not load: the draft is just not kept.
            });

        const onHide = () => {
            if (document.visibilityState === "hidden") {
                flushNow();
            }
        };

        globalThis.addEventListener("pagehide", flushNow);
        document.addEventListener("visibilitychange", onHide);

        return () => {
            current = false;
            // The box goes: what it holds is written now, whichever chat it showed.
            flushNow();
            writer.current = undefined;
            globalThis.removeEventListener("pagehide", flushNow);
            document.removeEventListener("visibilitychange", onHide);
        };
    }, [threadId, userId]);

    useEffect(() => {
        if (revision === undefined) {
            return undefined;
        }

        clearTimeout(timer.current);
        timer.current = setTimeout(flushNow, STORE_DELAY_MS);

        return () => clearTimeout(timer.current);
    }, [revision]);

    useEffect(
        () => () => {
            if (draftGeneration() === generation) {
                saveWorkerDraft(threadId, readNow(), isTypedNow(), draftFromNow());
            }
        },
        [generation, threadId],
    );

    return { flush };
};
