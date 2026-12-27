"use client";

import { useLingui } from "@lingui/react/macro";
import type { IssueLabel, IssueSummary } from "@neore/backend/source-control/issue-types";
import { Badge } from "@neore/ui/components/badge";
import cn from "@neore/ui/utils/cn";
import { CheckCircleIcon, ProhibitIcon, RadioButtonIcon } from "@phosphor-icons/react";

/** The state in words, with why a closed issue was closed when the host says. */
export const useIssueState = (issue: Pick<IssueSummary, "closedAs" | "state">): string => {
    const { t } = useLingui();

    if (issue.state === "open") {
        return t`Open`;
    }

    const reasons: Record<NonNullable<IssueSummary["closedAs"]>, string> = {
        completed: t`Closed as completed`,
        duplicate: t`Closed as a duplicate`,
        not_planned: t`Closed as not planned`,
    };

    return issue.closedAs === null ? t`Closed` : reasons[issue.closedAs];
};

/** A shape as well as a colour, with its words for a screen reader. */
export const IssueStateIcon = ({ issue }: { issue: Pick<IssueSummary, "closedAs" | "state"> }) => {
    const label = useIssueState(issue);
    const closed = issue.closedAs === "not_planned" || issue.closedAs === "duplicate" ? ProhibitIcon : CheckCircleIcon;
    const Icon = issue.state === "open" ? RadioButtonIcon : closed;

    return (
        <>
            <Icon aria-hidden className={cn("mt-0.5 size-4 shrink-0", issue.state === "open" ? "text-success-foreground" : "text-muted-foreground")} />
            <span className="sr-only">{label}</span>
        </>
    );
};

/** The host's colour is a dot beside the name, so the name keeps the page's own contrast whatever colour it is. */
export const LabelDot = ({ color }: { color: string | null }) => (
    <span
        aria-hidden
        className="bg-muted-foreground inline-block size-2 shrink-0 rounded-full"
        style={color === null ? undefined : { backgroundColor: `#${color}` }}
    />
);

export const IssueLabels = ({ labels, max }: { labels: ReadonlyArray<IssueLabel>; max?: number }) => {
    const { t } = useLingui();
    const shown = labels.slice(0, max);
    const left = labels.length - shown.length;

    return (
        <span className="flex flex-wrap gap-1">
            {shown.map((label) => (
                <Badge className="max-w-48" key={label.name} variant="outline">
                    <LabelDot color={label.color} />
                    <span className="truncate">{label.name}</span>
                </Badge>
            ))}
            {left > 0 && <Badge variant="outline">{t`${left} more`}</Badge>}
        </span>
    );
};
