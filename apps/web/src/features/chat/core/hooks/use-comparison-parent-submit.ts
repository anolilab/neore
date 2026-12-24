"use client";

import { useLingui } from "@lingui/react/macro";
import { OWNER_REQUEST_OPEN_CODE } from "@neore/backend/chat/owner-guard-codes";
import { PAUSED_CODE } from "@neore/backend/chat/paused-code";

import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import useFeatureFlaggedModels from "@/hooks/use-feature-flagged-models";
import { ErrorUtilities } from "@/lib/errors";
import { showError } from "@/lib/toast";

import { toAppError } from "../context/chat-action-shared";
import { GatewayError } from "../context/chat-gateway";
import type { PendingAttachment } from "../stores/chat-ui-store";
import type { DraftOrigin } from "../utils/draft-origin";
import useComparisonChat from "./use-comparison-chat";

const SENTENCE_END = /[.!?。！？]$/u;

/** A reason from the server need not end a sentence; the toast joins several. */
const asSentence = (text: string): string => (SENTENCE_END.test(text) ? text : `${text}.`);

/**
 * The comparison parent's send: the message goes to every child, and a toast names the models that did not take it, with why.
 * Resolves `false` when the composer must keep the draft. Nothing is sent again by itself: the others already have it.
 */
const useComparisonParentSubmit = (jwtToken: string, children: { model: string; threadId: string }[]) => {
    const { i18n, t } = useLingui();
    const { sendToExistingChildren } = useComparisonChat({ jwtToken });
    const { data: userSettings } = useUserSettings();
    const models = useFeatureFlaggedModels();

    // The words a plain send uses for the same refusal (`chat-context.tsx`, `chat-error.tsx`), never the server's raw text.
    const reasonOf = (error: Error): string => {
        const code = error instanceof GatewayError ? error.gatewayCode : undefined;

        if (code === OWNER_REQUEST_OPEN_CODE) {
            return t`The owner has a request open in this chat that only they can answer. Your message is still in the composer.`;
        }

        if (code === PAUSED_CODE) {
            return t`This is paused, so nothing new starts. Your message is still in the composer.`;
        }

        if (code === "BANNED_CONTENT") {
            return t`Your message contains inappropriate content that cannot be sent.`;
        }

        return ErrorUtilities.getUserMessage(toAppError(error), i18n);
    };

    return async (text: string, attachments: PendingAttachment[], draftFrom?: DraftOrigin): Promise<boolean> => {
        if (children.length === 0) {
            showError(t`The models of this comparison are still loading. Try again in a moment.`, { id: "comparison-send-refused" });

            return false;
        }

        const outcomes = await sendToExistingChildren(text, children, attachments, draftFrom);
        const refused = outcomes.flatMap(({ error, model }) => (error === undefined ? [] : [{ error, model }]));

        if (refused.length === 0) {
            return true;
        }

        // The names the columns show (`comparison-view.tsx`).
        const names = new Intl.ListFormat(i18n.locale, { type: "conjunction" }).format(
            refused.map(({ model }) => userSettings?.modelNicknames?.[model] || models.find((candidate) => candidate.id === model)?.name || model),
        );
        const reasons = [...new Set(refused.map(({ error }) => asSentence(reasonOf(error))))];
        const parts = [t`Not sent to ${names}.`, ...reasons];

        if (refused.length < outcomes.length) {
            parts.push(t`Sending again also repeats the message for the models that already got it.`);
        }

        showError(parts.join(" "), { duration: 10_000, id: "comparison-send-refused" });

        return false;
    };
};

export default useComparisonParentSubmit;
