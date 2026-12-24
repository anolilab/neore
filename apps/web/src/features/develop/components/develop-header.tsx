"use client";

import { useLingui } from "@lingui/react/macro";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import { buttonVariants } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { Link } from "@tanstack/react-router";

import type { HostInfo } from "./host-info";

const TAB = cn(buttonVariants({ size: "sm", variant: "ghost" }), "aria-[current=page]:bg-surface-row-active aria-[current=page]:hover:bg-surface-row-active");

/** The title Develop's pages share, and the way between them. `repository` is carried over, so changing the view keeps the place. */
const DevelopHeader = ({ host, repository }: { host: HostInfo; repository?: string }) => {
    const { t } = useLingui();
    const requests: Record<HostInfo["requestNoun"], string> = { "merge request": t`Merge requests`, "pull request": t`Pull requests` };

    return (
        <header className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <h1 className="text-xl font-semibold tracking-tight">{t`Develop`}</h1>
            {isHostCapabilityAvailable(host.capabilities, "issues.read") && (
                <nav aria-label={t`Develop views`} className="surface-well flex gap-0.5 rounded-lg p-0.5">
                    {/* Exact: the router marks the link of the page shown, and Issues lives below this path. */}
                    <Link activeOptions={{ exact: true, includeSearch: false }} className={TAB} to="/develop">
                        {requests[host.requestNoun]}
                    </Link>
                    <Link activeOptions={{ includeSearch: false }} className={TAB} search={repository === undefined ? {} : { repository }} to="/develop/issues">
                        {t`Issues`}
                    </Link>
                </nav>
            )}
        </header>
    );
};

export default DevelopHeader;
