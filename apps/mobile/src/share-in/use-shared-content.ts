import { useEffect, useState } from "react";

import type { AttachmentList } from "@/chat/attachments/attachment-list";
import { createAttachmentList } from "@/chat/attachments/attachment-list";
import type { DraftStore } from "@/chat/draft-store";
import { createDraftStore } from "@/chat/draft-store";

import { discardFile } from "./kept-files";
import { incomingShares } from "./share-store";

/**
 * A chat screen's draft and files, holding what the share the route names brought. Only a new chat takes one: a link that
 * names a share beside an existing chat changes nothing there. The words are not the person's own, so the draft says where
 * they came from.
 */
export const useSharedContent = (share: string | undefined, isNewChat: boolean): { attachments: AttachmentList; draft: DraftStore } => {
    const [content] = useState(() => {
        const shared = share !== undefined && isNewChat ? incomingShares.read(share) : undefined;

        return {
            attachments: createAttachmentList(shared?.files ?? [], discardFile),
            // `shellLink` is the mark of text the app's own shell brought in; the web gives a desktop share the same one.
            draft: shared === undefined || shared.text === "" ? createDraftStore() : createDraftStore(shared.text, "shellLink"),
        };
    });

    useEffect(() => {
        if (share !== undefined && isNewChat) {
            incomingShares.drop(share);
        }
    }, [isNewChat, share]);

    // The files are this screen's alone: what is still on the phone when it is left goes.
    useEffect(() => () => content.attachments.dispose(), [content]);

    return content;
};
