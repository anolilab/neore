import { useSyncExternalStore } from "react";

import type { Attachment, AttachmentList } from "./attachment-list";

/** The files of a message box, for the components that show them; they re-render when one changes. */
export const useAttachmentList = (attachments: AttachmentList): { isUploading: boolean; items: ReadonlyArray<Attachment> } => {
    const items = useSyncExternalStore(attachments.subscribe, attachments.list, attachments.list);
    const isUploading = useSyncExternalStore(attachments.subscribe, attachments.isUploading, attachments.isUploading);

    return { isUploading, items };
};
