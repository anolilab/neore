"use client";

import { useLingui } from "@lingui/react/macro";

import { showError } from "@/lib/toast";

import type { PendingAttachment } from "../stores/chat-ui-store";
import type { DraftOrigin } from "../utils/draft-origin";
import useComparisonChat from "./use-comparison-chat";
import useComparisonRefusalMessage from "./use-comparison-refusal-message";

/**
 * The comparison parent's send: the message goes to every child, and a toast names the models that did not take it, with why.
 * Resolves `false` when the composer must keep the draft. Nothing is sent again by itself: the others already have it.
 */
const useComparisonParentSubmit = (jwtToken: string, children: { model: string; threadId: string }[]) => {
    const { t } = useLingui();
    const { sendToExistingChildren } = useComparisonChat({ jwtToken });
    const refusalMessageOf = useComparisonRefusalMessage();

    return async (text: string, attachments: PendingAttachment[], draftFrom?: DraftOrigin): Promise<boolean> => {
        if (children.length === 0) {
            showError(t`The models of this comparison are still loading. Try again in a moment.`, { id: "comparison-send-refused" });

            return false;
        }

        const outcomes = await sendToExistingChildren(text, children, attachments, draftFrom);
        const message = refusalMessageOf(outcomes);

        if (message === undefined) {
            return true;
        }

        showError(message, { duration: 10_000, id: "comparison-send-refused" });

        return false;
    };
};

export default useComparisonParentSubmit;
