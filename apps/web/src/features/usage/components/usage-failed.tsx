"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import type { FC } from "react";

/** Said in place of a tab's figures when they could not be read. */
const UsageFailed: FC<{ onRetry: () => void }> = ({ onRetry }) => {
    const { t } = useLingui();

    return (
        <div className="flex flex-col items-center gap-3 py-10 text-center" role="alert">
            <p>{t`Could not load your usage.`}</p>
            <Button onClick={onRetry} size="sm" variant="outline">
                {t`Try again`}
            </Button>
        </div>
    );
};

export default UsageFailed;
