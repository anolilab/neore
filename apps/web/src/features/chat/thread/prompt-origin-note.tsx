"use client";

import { useLingui } from "@lingui/react/macro";
import type { PromptOrigin } from "@neore/chat-ui/utils/prompt-origin";
import { promptOriginOf } from "@neore/chat-ui/utils/prompt-origin";
import type { FC } from "react";

/** Under a prompt that nobody typed: what sent it. */
const PromptOriginNote: FC<{ parts: ReadonlyArray<object> }> = ({ parts }) => {
    const { t } = useLingui();
    const origin = promptOriginOf(parts);

    if (origin === undefined) {
        return null;
    }

    const { kind, name } = origin;
    const words: Record<PromptOrigin["kind"], string> = { api_key: t`Sent with the API key “${name}”` };

    return <p className="text-muted-foreground mt-1 text-end text-xs">{words[kind]}</p>;
};

export default PromptOriginNote;
