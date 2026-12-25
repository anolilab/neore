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
/** `notAdded` marks a column whose thread or link could not be made: it never joined the comparison, so a resend cannot reach it. */
type RefusalOutcome = Pick<ComparisonSendOutcome, "error" | "model"> & { notAdded?: boolean };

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
        const failed = outcomes.flatMap(({ error, model, notAdded }) => (error === undefined ? [] : [{ error, model, notAdded: notAdded === true }]));

        if (failed.length === 0) {
            return undefined;
        }

        // The names the columns show (`comparison-view.tsx`).
        const namesOf = (group: typeof failed): string =>
            new Intl.ListFormat(i18n.locale, { type: "conjunction" }).format(
                group.map(({ model }) => userSettings?.modelNicknames?.[model] || models.find((candidate) => candidate.id === model)?.name || model),
            );
        const reasonsOf = (group: typeof failed): string[] => [...new Set(group.map(({ error }) => asSentence(reasonOf(error))))];
        const refused = failed.filter(({ notAdded }) => !notAdded);
        const notAdded = failed.filter(({ notAdded: isNotAdded }) => isNotAdded);
        const parts: string[] = [];

        if (refused.length > 0) {
            const names = namesOf(refused);

            parts.push(t`Not sent to ${names}.`, ...reasonsOf(refused));

            // Only the columns that joined can be sent to again: those are the ones the note is about.
            if (refused.length < outcomes.length - notAdded.length) {
                parts.push(t`Sending again also repeats the message for the models that already got it.`);
            }
        }

        if (notAdded.length > 0) {
            const names = namesOf(notAdded);

            parts.push(t`${names} could not be added to the comparison.`, ...reasonsOf(notAdded));
        }

        return parts.join(" ");
    };
};

export default useComparisonRefusalMessage;
