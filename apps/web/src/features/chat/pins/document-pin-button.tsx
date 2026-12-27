import { useLingui } from "@lingui/react/macro";
import { isPinnableDocumentKind } from "@neore/backend/chat/pins/pinnable";
import type { Id } from "@neore/backend/dataModel";
import { PushPinIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";

import TooltipIconButton from "@/features/chat/components/tooltip-icon-button";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

interface DocumentPinButtonProps {
    documentId: string;
    documentKind: string;
    isStreaming: boolean;
    threadId: string | undefined;
}

interface DocumentPinToggleProps {
    documentId: Id<"documents">;
    threadId: Id<"threads">;
}

/** The toggle of one document. It is keyed by the document, so a pin request keeps the document it was pressed for, whichever one the canvas shows by the time it ends. */
const DocumentPinToggle: FC<DocumentPinToggleProps> = ({ documentId, threadId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();

    const lookup = { documentId, threadId };

    const { data: pinId } = useQuery(crpc.chat.pins.functions.getDocumentPin.queryOptions(lookup));

    // The mutation's own answer goes into the lookup, so the button never acts on the pin it just changed. A refetch would not do:
    // the live query answers it from the subscription's cached value, which is the old one until the server's push arrives.
    const writePin = (pin: string | null) => {
        queryClient.setQueryData(crpc.chat.pins.functions.getDocumentPin.queryKey(lookup), pin);
    };

    const { mutate: createDocumentPin, isPending: isCreating } = useMutation(
        crpc.chat.pins.functions.createDocumentPin.mutationOptions({ onSuccess: (createdPinId) => writePin(createdPinId) }),
    );
    const { mutate: deletePin, isPending: isDeleting } = useMutation(crpc.chat.pins.functions.deletePin.mutationOptions({ onSuccess: () => writePin(null) }));

    const isPinned = typeof pinId === "string";

    const handleToggle = () => {
        if (typeof pinId === "string") {
            deletePin({ pinId, threadId }, { onError: (error) => showError(error as Error) });

            return;
        }

        createDocumentPin(lookup, { onError: (error) => showError(error as Error) });
    };

    return (
        <TooltipIconButton
            aria-pressed={isPinned}
            disabled={pinId === undefined || isCreating || isDeleting}
            onClick={handleToggle}
            tooltip={isPinned ? t`Unpin this visual or plan` : t`Pin this visual or plan`}
            variant={isPinned ? "secondary" : "ghost"}
        >
            <PushPinIcon aria-hidden="true" className="size-4" weight={isPinned ? "fill" : "regular"} />
        </TooltipIconButton>
    );
};

DocumentPinToggle.displayName = "DocumentPinToggle";

/**
 * Pins or unpins a finished visual or plan of the chat from the canvas header. The pin is the one the pins tab lists: the
 * same `threadPins` row, found by its document (`getDocumentPin`, not the thread's capped list, so an old pin still reads as
 * pinned). Shown only for the kinds the server accepts, and never while the document streams.
 */
const DocumentPinButton: FC<DocumentPinButtonProps> = ({ documentId, documentKind, isStreaming, threadId }) => {
    if (isStreaming || threadId === undefined || !isPinnableDocumentKind(documentKind)) {
        return null;
    }

    return <DocumentPinToggle documentId={documentId as Id<"documents">} key={documentId} threadId={threadId as Id<"threads">} />;
};

DocumentPinButton.displayName = "DocumentPinButton";

export default DocumentPinButton;
