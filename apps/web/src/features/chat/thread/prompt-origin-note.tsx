"use client";

import { useLingui } from "@lingui/react/macro";
import type { PromptOrigin } from "@neore/chat-ui/utils/prompt-origin";
import { promptOriginOf } from "@neore/chat-ui/utils/prompt-origin";
import type { FC } from "react";

const useOriginWords = (): ((origin: PromptOrigin) => string) => {
    const { t } = useLingui();

    return (origin) => {
        if (origin.kind === "other") {
            return t`Not typed by you`;
        }

        const { name } = origin;

        return {
            api_key: t`Sent with the API key “${name}”`,
            task: t`Sent by your task “${name}”`,
            webhook: t`Sent by your trigger “${name}”, with text others wrote`,
        }[origin.kind];
    };
};

/** Under a prompt that nobody typed: what sent it. */
const PromptOriginNote: FC<{ parts: ReadonlyArray<object> }> = ({ parts }) => {
    const wordsOf = useOriginWords();
    const origin = promptOriginOf(parts);

    return origin && <p className="text-muted-foreground mt-1 text-end text-xs">{wordsOf(origin)}</p>;
};

export default PromptOriginNote;
