"use client";

import { useLingui } from "@lingui/react/macro";
import { promptOriginOf } from "@neore/chat-ui/utils/prompt-origin";
import type { FC } from "react";

/** Under a prompt that nobody typed: what sent it. */
const PromptOriginNote: FC<{ parts: ReadonlyArray<object> }> = ({ parts }) => {
    const { t } = useLingui();
    const origin = promptOriginOf(parts);

    if (origin === undefined) {
        return null;
    }

    let words = t`Not typed by you`;

    if (origin.kind === "api_key") {
        const { name } = origin;

        words = t`Sent with the API key “${name}”`;
    } else if (origin.kind === "unattended") {
        const { name } = origin;

        words = t`Sent by your task “${name}”`;
    }

    return <p className="text-muted-foreground mt-1 text-end text-xs">{words}</p>;
};

export default PromptOriginNote;
