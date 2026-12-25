"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { GitCommitHorizontal } from "lucide-react";
import type { FC } from "react";

import { prefillComposer, useComposerTakesPrefill } from "@/features/chat/thread/composer-prefill";
import { useRequestWords } from "@/features/develop/lib/use-request-noun";

import { buildCommitPrompt } from "./commit-prompt";

/**
 * Puts the commit prompt into a chat's composer for the person to read and send. Shown only while that chat's composer is
 * on the page to take it, as the Catch up control is: a prompt with no composer to take it would wait out of sight.
 */
const CommitButton: FC<{ threadId: string }> = ({ threadId }) => {
    const { i18n, t } = useLingui();
    const { requestNoun } = useRequestWords();
    const composerTakesPrompt = useComposerTakesPrefill(threadId);

    if (!composerTakesPrompt) {
        return null;
    }

    return (
        <Button
            aria-label={t`Commit and open a ${requestNoun}`}
            className="text-muted-foreground h-7 shrink-0 gap-1 px-2 text-xs"
            onClick={() => {
                prefillComposer(threadId, buildCommitPrompt(i18n, requestNoun));
            }}
            size="sm"
            variant="ghost"
        >
            <GitCommitHorizontal aria-hidden className="size-3.5" />
            {/* The icon alone on a phone, where the label left the title no room; the button's name stays in `aria-label`. */}
            <span className="max-sm:sr-only">
                <Trans>Commit</Trans>
            </span>
        </Button>
    );
};

export default CommitButton;
