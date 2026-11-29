import { useLingui } from "@lingui/react/macro";
import { isPinnableDocumentKind } from "@neore/backend/chat/pins/pinnable";
import type { Id } from "@neore/backend/dataModel";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PinIcon } from "lucide-react";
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

/**
 * Pins or unpins a finished visual or plan of the chat from the canvas header. The pin is the one the pins tab lists: the
 * same `threadPins` row, found by its document (`getDocumentPin`, not the thread's capped list, so an old pin still reads as
 * pinned). Shown only for the kinds the server accepts, and never while the document streams.
 */
const DocumentPinButton: FC<DocumentPinButtonProps> = ({ documentId, documentKind, isStreaming, threadId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();

    const lookup =
        !isStreaming && threadId !== undefined && isPinnableDocumentKind(documentKind)
            ? { documentId: documentId as Id<"documents">, threadId: threadId as Id<"threads"> }
            : undefined;

    const { data: pinId } = useQuery(crpc.chat.pins.functions.getDocumentPin.queryOptions(lookup ?? skipToken));

    // The promise keeps the button disabled until the lookup is read again, so a click cannot act on the pin it just changed.
    const refreshPin = async () => {
        if (lookup !== undefined) {
            await queryClient.invalidateQueries({ queryKey: crpc.chat.pins.functions.getDocumentPin.queryKey(lookup) });
        }
    };

    const { mutate: createDocumentPin, isPending: isCreating } = useMutation(
        crpc.chat.pins.functions.createDocumentPin.mutationOptions({ onSuccess: refreshPin }),
    );
    const { mutate: deletePin, isPending: isDeleting } = useMutation(crpc.chat.pins.functions.deletePin.mutationOptions({ onSuccess: refreshPin }));

    if (lookup === undefined) {
        return null;
    }

    const isPinned = typeof pinId === "string";

    const handleToggle = () => {
        if (typeof pinId === "string") {
            deletePin({ pinId, threadId: lookup.threadId }, { onError: (error) => showError(error as Error) });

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
            <PinIcon aria-hidden="true" className={isPinned ? "size-4 fill-current" : "size-4"} />
        </TooltipIconButton>
    );
};

DocumentPinButton.displayName = "DocumentPinButton";

export default DocumentPinButton;
