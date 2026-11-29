import { useLingui } from "@lingui/react/macro";
import { isPinnableDocumentKind } from "@neore/backend/chat/pins/pinnable";
import type { Id } from "@neore/backend/dataModel";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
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
 * same `threadPins` row, found by its document. Shown only for the kinds the server accepts, and never while the document streams.
 */
const DocumentPinButton: FC<DocumentPinButtonProps> = ({ documentId, documentKind, isStreaming, threadId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();

    const pinThreadId = !isStreaming && threadId !== undefined && isPinnableDocumentKind(documentKind) ? (threadId as Id<"threads">) : undefined;

    const { data: pins } = useQuery(crpc.chat.pins.functions.getThreadPins.queryOptions(pinThreadId === undefined ? skipToken : { threadId: pinThreadId }));
    const { mutate: createDocumentPin, isPending: isCreating } = useMutation(crpc.chat.pins.functions.createDocumentPin.mutationOptions());
    const { mutate: deletePin, isPending: isDeleting } = useMutation(crpc.chat.pins.functions.deletePin.mutationOptions());

    if (pinThreadId === undefined) {
        return null;
    }

    const pin = pins?.find((candidate) => candidate.kind === "document" && candidate.documentId === documentId);

    const handleToggle = () => {
        if (pin) {
            deletePin({ pinId: pin._id, threadId: pinThreadId }, { onError: (error) => showError(error as Error) });

            return;
        }

        createDocumentPin({ documentId: documentId as Id<"documents">, threadId: pinThreadId }, { onError: (error) => showError(error as Error) });
    };

    return (
        <TooltipIconButton
            aria-pressed={pin !== undefined}
            disabled={isCreating || isDeleting}
            onClick={handleToggle}
            tooltip={pin ? t`Unpin this visual or plan` : t`Pin this visual or plan`}
            variant={pin ? "secondary" : "ghost"}
        >
            <PinIcon aria-hidden="true" className={pin ? "size-4 fill-current" : "size-4"} />
        </TooltipIconButton>
    );
};

DocumentPinButton.displayName = "DocumentPinButton";

export default DocumentPinButton;
