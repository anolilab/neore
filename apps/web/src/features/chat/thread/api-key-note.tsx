"use client";

import { Trans } from "@lingui/react/macro";
import { apiKeyOf } from "@neore/chat-ui/utils/api-key";
import type { FC } from "react";

/** Under a prompt one of the person's API keys sent: nobody typed it. */
const ApiKeyNote: FC<{ parts: ReadonlyArray<object> }> = ({ parts }) => {
    const name = apiKeyOf(parts);

    return name === undefined ? null : (
        <p className="text-muted-foreground mt-1 text-end text-xs">
            <Trans>Sent with the API key “{name}”</Trans>
        </p>
    );
};

export default ApiKeyNote;
