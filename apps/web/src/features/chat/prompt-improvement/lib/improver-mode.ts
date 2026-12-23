import type { ComposerMode } from "@/features/chat/core/stores/model-store";
import type { UserOptimizerStyle } from "@/features/chat/prompt-improvement/lib/optimizer-client";

/**
 * What the prompt improver does in a composer mode. Text improves with the person's chosen style (`style` unset), image with the image
 * style, which rewrites a picture prompt. Video and audio have no improver: the button and the panel are absent there.
 */
export const improverForMode = (mode: ComposerMode): { enabled: boolean; style: UserOptimizerStyle | undefined } => {
    if (mode === "text") {
        return { enabled: true, style: undefined };
    }

    if (mode === "image") {
        return { enabled: true, style: "image" };
    }

    return { enabled: false, style: undefined };
};
