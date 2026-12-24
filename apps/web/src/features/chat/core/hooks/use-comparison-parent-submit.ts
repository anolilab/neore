"use client";

import { useLingui } from "@lingui/react/macro";
import { OWNER_REQUEST_OPEN_CODE } from "@neore/backend/chat/owner-guard-codes";
import { PAUSED_CODE } from "@neore/backend/chat/paused-code";

import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { useGatewayModels } from "@/hooks/use-gateway-models";
import { ErrorUtilities } from "@/lib/errors";
import { showError } from "@/lib/toast";

import { GatewayError } from "../context/chat-gateway";
import type { PendingAttachment } from "../stores/chat-ui-store";
import type { DraftOrigin } from "../utils/draft-origin";
import useComparisonChat from "./use-comparison-chat";

/**
 * The comparison parent's send: the message goes to every child, and a toast names the models that did not take it, with why.
 * Resolves `false` when the composer must keep the draft. Nothing is sent again by itself: the others already have it.
 */
const useComparisonParentSubmit = (jwtToken: string, children: ReadonlyArray<{ model: string; threadId: string }>) => {
    const { i18n, t } = useLingui();
    const { sendToExistingChildren } = useComparisonChat({ jwtToken });
    const { data: userSettings } = useUserSettings();
    const gatewayModels = useGatewayModels();

    // The words a plain send uses for the same refusal (`chat-context.tsx`); any other is the server's own.
    const reasonOf = (error: Error): string => {
        const code = error instanceof GatewayError ? error.gatewayCode : undefined;

        if (code === OWNER_REQUEST_OPEN_CODE) {
            return t`The owner has a request open in this chat that only they can answer. Your message is still in the composer.`;
        }

        if (code === PAUSED_CODE) {
            return t`This is paused, so nothing new starts. Your message is still in the composer.`;
        }

        return ErrorUtilities.getUserMessage(error, i18n);
    };

    return async (text: string, attachments: PendingAttachment[], draftFrom?: DraftOrigin): Promise<boolean> => {
        const outcomes = await sendToExistingChildren(
            text,
            children.map(({ model, threadId }) => {
                return { model, threadId };
            }),
            attachments,
            draftFrom,
        );
        const refused = outcomes.filter((outcome) => outcome.error !== undefined);

        if (refused.length === 0) {
            // No child at all (their list is still loading) is nothing sent.
            return outcomes.length > 0;
        }

        // The names the columns show (`comparison-view.tsx`).
        const names = new Intl.ListFormat(i18n.locale, { type: "conjunction" }).format(
            refused.map(({ model }) => userSettings?.modelNicknames?.[model] || gatewayModels.find((candidate) => candidate.id === model)?.name || model),
        );
        const reasons = [...new Set(refused.map((outcome) => reasonOf(outcome.error!)))];
        const parts = [t`Not sent to ${names}.`, ...reasons];

        if (refused.length < outcomes.length) {
            parts.push(t`Sending again also repeats it for the models that already got it.`);
        }

        showError(parts.join(" "), { duration: 10_000, id: "comparison-send-refused" });

        return false;
    };
};

export default useComparisonParentSubmit;
