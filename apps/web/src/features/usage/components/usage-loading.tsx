"use client";

import { useLingui } from "@lingui/react/macro";
import { Skeleton } from "@neore/ui/components/skeleton";
import type { FC } from "react";

/** The place of a tab's figures while they are read. */
const UsageLoading: FC = () => {
    const { t } = useLingui();

    return (
        <div role="status">
            <span className="sr-only">{t`Loading`}</span>
            <Skeleton className="h-9 w-32" />
            <Skeleton className="mt-1 h-5 w-24" />
            <Skeleton className="mt-11 h-56 w-full" />
            <Skeleton className="mt-6 h-2 w-full" />
            <Skeleton className="mt-3.5 h-11 w-full" />
        </div>
    );
};

export default UsageLoading;
