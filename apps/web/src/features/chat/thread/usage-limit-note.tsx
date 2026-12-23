"use client";

import { useLingui } from "@lingui/react/macro";
import type { FC } from "react";

/** Under a reply that stopped on its agent's usage limit: what stopped it, and the reset time only when the agent gave one. */
const UsageLimitNote: FC<{ resetAt?: number }> = ({ resetAt }) => {
    const { i18n, t } = useLingui();
    const time = resetAt === undefined ? undefined : i18n.date(new Date(resetAt), { dateStyle: "medium", timeStyle: "short" });

    return (
        <p className="text-muted-foreground mb-2 text-sm">
            {time === undefined ? t`Stopped at the agent's usage limit.` : t`Stopped at the agent's usage limit. It resets ${time}.`}
        </p>
    );
};

export default UsageLimitNote;
