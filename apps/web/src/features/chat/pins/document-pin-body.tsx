"use client";

import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { FileTextIcon, ImageIcon, PaletteIcon } from "@phosphor-icons/react";
import type { FC } from "react";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { showWarning } from "@/lib/toast";

const KIND_ICONS: Record<string, FC<{ className?: string }>> = {
    design: PaletteIcon,
    image: ImageIcon,
    text: FileTextIcon,
};

const KIND_LABELS: Record<string, MessageDescriptor> = {
    design: msg`Design`,
    image: msg`Image`,
    text: msg`Document`,
};

interface DocumentPinBodyProps {
    documentId: string;
    documentKind?: string;
    threadId: string;
    title: string;
}

/** A pinned visual or plan: its icon, its title and its kind. Choosing it opens the document in the canvas of its chat. */
const DocumentPinBody: FC<DocumentPinBodyProps> = ({ documentId, documentKind, threadId, title }) => {
    const { i18n, t } = useLingui();
    const Icon = (documentKind !== undefined && KIND_ICONS[documentKind]) || FileTextIcon;
    const kindDescriptor = documentKind === undefined ? undefined : KIND_LABELS[documentKind];

    const handleOpen = () => {
        if (!useChatUIStore.getState().openCanvas(documentId, threadId)) {
            showWarning(t`Close the document open in another chat to view this one.`);
        }
    };

    return (
        <button
            className="hover:bg-accent mb-2 flex w-full items-center gap-2 rounded-md p-1.5 text-left transition-colors"
            onClick={handleOpen}
            title={t`Open document`}
            type="button"
        >
            <Icon aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
            <span className="min-w-0 flex-1">
                <span className="text-foreground block truncate text-xs font-medium">{title}</span>
                <span className="text-muted-foreground block text-[10px]">{kindDescriptor ? i18n._(kindDescriptor) : t`Document`}</span>
            </span>
        </button>
    );
};

DocumentPinBody.displayName = "DocumentPinBody";

export default DocumentPinBody;
