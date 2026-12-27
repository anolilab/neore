"use client";

import { Trans } from "@lingui/react/macro";
import type { FC } from "react";

/**
 * Where the person added words to a running turn of a coding agent on a computer, and what they said: a divider in the reply's text, set apart from the agent's
 * own words. The words are the person's, shown as plain text (never Markdown, so they cannot pass for the agent's formatting or load an image).
 */
const HostSteerDivider: FC<{ words: string }> = ({ words }) => (
    <figure className="not-prose border-border bg-muted/40 my-3 rounded-md border-s-2 px-3 py-2 text-sm" data-host-steer="">
        <figcaption className="text-muted-foreground mb-1 text-xs font-medium">
            <Trans>You added to the turn</Trans>
        </figcaption>
        <p className="wrap-break-word whitespace-pre-wrap" dir="auto">
            {words}
        </p>
    </figure>
);

export default HostSteerDivider;
