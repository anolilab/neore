"use client";

import { useLingui } from "@lingui/react/macro";
import type { FC } from "react";

import type { UIMessage } from "@/lib/agent";

/**
 * Under a coding agent's reply that changed files: whether a check ran after the last change, and how it ended, in one line. The backend works it out
 * when the turn ends (`acp/lib/reply-check.ts`) and sends it to the chat's owner alone. The commands are the backend's short forms.
 */
const HostCheckLine: FC<{ check: NonNullable<UIMessage["hostCheck"]> }> = ({ check }) => {
    const { t } = useLingui();
    const sentences: Partial<Record<string, string>> = {
        failed: t`Check failed after the last file change:`,
        none: t`No check seen after the last file change.`,
        passed: t`Check passed after the last file change:`,
        unknown: t`Check result not known after the last file change:`,
    } satisfies Record<NonNullable<UIMessage["hostCheck"]>["result"], string>;
    const sentence = sentences[check.result];

    // A result this page is too old to know says nothing.
    return sentence === undefined ? null : (
        <p className="text-muted-foreground mb-2 text-sm">
            {sentence}
            {check.labels.length > 0 && (
                <>
                    {" "}
                    <code className="break-words">{check.labels.join(", ")}</code>
                </>
            )}
        </p>
    );
};

export default HostCheckLine;
