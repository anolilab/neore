"use client";

import { useLingui } from "@lingui/react/macro";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import type { ReactNode } from "react";
import { createContext, use } from "react";

import type { PullRequestAddress } from "./use-develop";
import { useFindings } from "./use-findings";

type Found = ReturnType<typeof useFindings>;

const FindingsContext = createContext<Found | null>(null);

/**
 * Reads the findings of one pull request once, for everything on its page: the card's row, the tab's label, the tab and the guide. Each
 * reader would otherwise hold its own copy of what the person just dismissed, and the counts could disagree for a moment.
 */
export const FindingsProvider = ({
    address,
    capabilities,
    children,
    enabled = true,
}: {
    address: PullRequestAddress;
    capabilities: HostCapabilityReportInput;
    children: ReactNode;
    enabled?: boolean;
}) => {
    const { t } = useLingui();
    const found = useFindings({ address, capabilities, enabled, fallbackTitle: t`Comment` });

    return <FindingsContext value={found}>{children}</FindingsContext>;
};

/** The findings of the pull request on the page; only inside {@link FindingsProvider}. */
export const useFoundFindings = (): Found => {
    const found = use(FindingsContext);

    if (found === null) {
        throw new Error("useFoundFindings needs a FindingsProvider above it.");
    }

    return found;
};
