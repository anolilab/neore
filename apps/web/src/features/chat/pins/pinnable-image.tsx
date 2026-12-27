"use client";

/**
 * An image in a reply, with a button that pins that one image (`threadPins.kind: "image"`). The image itself is
 * chat-ui's `DefaultImage`; this only adds the pin. Images a person uploaded, and images still being checked or
 * blocked, are shown without one.
 */

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import type { ImageRendererProps } from "@neore/chat-ui/chat/message-content";
import { DefaultImage } from "@neore/chat-ui/chat/message-content";
import { Button } from "@neore/ui/components/button";
import { PushPinIcon } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import type { FC } from "react";
import { memo } from "react";

import { useChatThreadIdentity } from "@/features/chat/core/context/chat-context-hooks";
import { isValidThreadId } from "@/features/chat/core/hooks/use-validated-thread";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { trackEvent } from "@/lib/analytics";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import { imageKeyOf } from "./pinned-image-preview";

/** The text kept with an image pin: its generation prompt, else its file name. Shown in the pins tab. */
export const imagePinText = (part: ImageRendererProps["part"]): string | undefined => part.prompt?.trim() || part.filename?.trim() || undefined;

/** Whether this image gets a pin button: a shown image of a reply whose place in the message is known. */
export const canPinImage = ({ messageId, messageRole, part, imageIndex }: ImageRendererProps): boolean =>
    messageRole === "assistant" &&
    messageId !== undefined &&
    imageIndex !== undefined &&
    part.image.length > 0 &&
    part.nsfwStatus !== "blocked" &&
    part.nsfwStatus !== "checking";

const PinImageButton: FC<{ imageIndex: number; messageId: string; part: ImageRendererProps["part"] }> = ({ messageId, part, imageIndex }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { threadId } = useChatThreadIdentity();
    const { isPending, mutate: createPin } = useMutation(crpc.chat.pins.functions.createPin.mutationOptions());

    if (!isValidThreadId(threadId)) {
        return null;
    }

    const handlePin = () => {
        createPin(
            {
                kind: "image",
                messageId,
                messageRole: "assistant",
                imageIndex,
                // The storage path, so the pin finds this image wherever it sits later (not stored for a `data:` image).
                imageKey: imageKeyOf(part.image),
                selectedText: imagePinText(part),
                threadId: threadId as Id<"threads">,
            },
            {
                onError: (error) => showError(error as Error),
                onSuccess: () => {
                    trackEvent("message_pinned", { has_note: false, kind: "image" });
                    useChatUIStore.getState().setActiveRightSidebarTab("pins");
                },
            },
        );
    };

    return (
        <Button
            aria-label={t`Pin image`}
            // Shown on hover or focus, always where nothing can hover (a touch screen), and a full touch target there.
            className="bg-background/80 absolute top-2 right-2 opacity-0 shadow-sm backdrop-blur-sm transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:size-11 [@media(hover:none)]:opacity-100"
            disabled={isPending}
            onClick={handlePin}
            size="icon-sm"
            title={t`Pin image`}
            variant="outline"
        >
            <PushPinIcon aria-hidden="true" className="size-4" />
        </Button>
    );
};

const PinnableImage: FC<ImageRendererProps> = memo((props) => {
    const { messageId, part, imageIndex } = props;

    if (!canPinImage(props) || messageId === undefined || imageIndex === undefined) {
        return <DefaultImage {...props} />;
    }

    return (
        <div className="group relative w-fit max-w-full">
            <DefaultImage {...props} />
            <PinImageButton imageIndex={imageIndex} messageId={messageId} part={part} />
        </div>
    );
});

PinnableImage.displayName = "PinnableImage";

export default PinnableImage;
