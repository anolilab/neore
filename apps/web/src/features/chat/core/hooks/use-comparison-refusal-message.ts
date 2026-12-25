"use client";

import { useLingui } from "@lingui/react/macro";
import { OWNER_REQUEST_OPEN_CODE } from "@neore/backend/chat/owner-guard-codes";
import { PAUSED_CODE } from "@neore/backend/chat/paused-code";

import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import useFeatureFlaggedModels from "@/hooks/use-feature-flagged-models";
import { ErrorUtilities } from "@/lib/errors";

import { toAppError } from "../context/chat-action-shared";
import { GatewayError } from "../context/chat-gateway";
import type { ComparisonSendOutcome } from "./use-comparison-chat";

const SENTENCE_END = /[.!?。！？]$/u;

/** A reason from the server need not end a sentence; the message joins several. */
const asSentence = (text: string): string => (SENTENCE_END.test(text) ? text : `${text}.`);

/** What became of one child's copy of a comparison message: `error` is why the child does not have it, absent when it does. */
type RefusalOutcome = Pick<ComparisonSendOutcome, "error" | "model">;

/**
 * The words that tell which models of a comparison did not get a message, and why. Shared by the first send and a follow-up.
 * The builder answers `undefined` when every model took the message.
 */
const useComparisonRefusalMessage = () => {
    const { i18n, t } = useLingui();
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

    return (outcomes: RefusalOutcome[]): string | undefined => {
        const refused = outcomes.flatMap(({ error, model }) => (error === undefined ? [] : [{ error, model }]));

        if (refused.length === 0) {
            return undefined;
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

        return parts.join(" ");
    };
};

export default useComparisonRefusalMessage;
