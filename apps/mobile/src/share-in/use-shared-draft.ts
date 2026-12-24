import { useEffect, useState } from "react";

import type { DraftStore } from "@/chat/draft-store";
import { createDraftStore } from "@/chat/draft-store";

import { incomingShares } from "./incoming-shares";

/**
 * A chat screen's draft, holding the text of the share the route names. Only a new chat takes one: a link that names a share
 * beside an existing chat changes nothing there. The words are not the person's own, so the draft says where they came from.
 */
export const useSharedDraft = (share: string | undefined, isNewChat: boolean): DraftStore => {
    const [draft] = useState(() => {
        const text = share !== undefined && isNewChat ? incomingShares.textOf(share) : undefined;

        // `shellLink` is the mark of text the app's own shell brought in; the web gives a desktop share the same one.
        return text === undefined ? createDraftStore() : createDraftStore(text, "shellLink");
    });

    useEffect(() => {
        if (share !== undefined && isNewChat) {
            incomingShares.drop(share);
        }
    }, [isNewChat, share]);

    return draft;
};
