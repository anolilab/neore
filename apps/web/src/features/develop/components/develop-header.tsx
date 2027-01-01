"use client";

import { useLingui } from "@lingui/react/macro";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import type { DevelopHost } from "@neore/backend/source-control/develop-hosts";
import { developHostName } from "@neore/backend/source-control/develop-hosts";
import { buttonVariants } from "@neore/ui/components/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import cn from "@neore/ui/utils/cn";
import { Link } from "@tanstack/react-router";

import { useRequestWords } from "../lib/use-request-noun";
import type { HostInfo } from "./host-info";

/** The connector's host in the picker: it has no address of its own. */
const CONNECTOR = "connector";

const TAB = cn(buttonVariants({ size: "sm", variant: "ghost" }), "aria-[current=page]:bg-surface-row-active aria-[current=page]:hover:bg-surface-row-active");

/** The title Develop's pages share, and the way between them. `repository` is carried over, so changing the view keeps the place. */
const DevelopHeader = ({
    current,
    hosts,
    isCompact = false,
    onHostChange,
    repository,
}: {
    current: DevelopHost<HostInfo>;
    hosts: ReadonlyArray<DevelopHost<HostInfo>>;
    /** What is open below has a heading of its own: the page's title is then for a screen reader only. */
    isCompact?: boolean;
    /** Another host's lists were asked for: its address, or `null` for the connector's host. */
    onHostChange: (address: string | null) => void;
    repository?: string;
}) => {
    const { t } = useLingui();
    const { address, host } = current;
    const place = address === null ? {} : { host: address };
    const choices = hosts
        // The one shown stays in the list while it is not connected (a link into it), so the picker can say which it is.
        .filter((candidate) => candidate.connected || candidate === current)
        .map((candidate) => {
            return { label: developHostName(candidate), value: candidate.address ?? CONNECTOR };
        });

    const { requestTitles } = useRequestWords(host.requestNoun);

    return (
        <header className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <h1 className={isCompact ? "sr-only" : "text-xl font-semibold tracking-tight"}>{t`Develop`}</h1>
            {isHostCapabilityAvailable(host.capabilities, "issues.read") && (
                <nav aria-label={t`Develop views`} className="surface-well flex gap-0.5 rounded-lg p-0.5">
                    {/* Exact: the router marks the link of the page shown, and Issues lives below this path. */}
                    <Link activeOptions={{ exact: true, includeSearch: false }} className={TAB} search={place} to="/develop">
                        {requestTitles}
                    </Link>
                    <Link
                        activeOptions={{ includeSearch: false }}
                        className={TAB}
                        search={repository === undefined ? place : { ...place, repository }}
                        to="/develop/issues"
                    >
                        {t`Issues`}
                    </Link>
                </nav>
            )}
            {choices.length > 1 && (
                <Select items={choices} onValueChange={(next) => onHostChange(next === null || next === CONNECTOR ? null : next)} value={address ?? CONNECTOR}>
                    <SelectTrigger aria-label={t`Git host`} className="ml-auto max-w-full" size="sm">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        {choices.map((choice) => (
                            <SelectItem key={choice.value} value={choice.value}>
                                {choice.label}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            )}
        </header>
    );
};

export default DevelopHeader;
