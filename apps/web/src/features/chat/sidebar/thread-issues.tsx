import { useLingui } from "@lingui/react/macro";
import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import { Button } from "@neore/ui/components/button";
import { RadioButtonIcon, XIcon } from "@phosphor-icons/react";
import type { FC, RefObject } from "react";

type ThreadIssue = ReturnOf<typeof api.source_control.issue_threads.listForThread>[number];

/** The issues the chat is about: each opens on its tracker, and can be taken off the chat. */
const ThreadIssues: FC<{
    /** Takes the focus when the last issue goes, and this list with it. */
    fallbackFocus: RefObject<HTMLElement | null>;
    isRemoving: boolean;
    issues: ReadonlyArray<ThreadIssue>;
    onRemove: (issue: ThreadIssue) => void;
}> = ({ fallbackFocus, isRemoving, issues, onRemove }) => {
    const { t } = useLingui();

    return (
        <ul className="flex flex-wrap items-center gap-2">
            {issues.map((issue) => (
                <li className="inline-flex items-center gap-1" key={issue.id}>
                    <a
                        aria-label={t`Open the issue ${issue.reference} in a new tab`}
                        className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 text-xs break-all hover:underline"
                        href={issue.url}
                        rel="noopener noreferrer"
                        target="_blank"
                    >
                        <RadioButtonIcon aria-hidden="true" className="size-3 shrink-0" />
                        {issue.reference}
                    </a>
                    <Button
                        aria-label={t`Remove the issue ${issue.reference}`}
                        className="text-muted-foreground size-6 shrink-0 p-0"
                        disabled={isRemoving}
                        onClick={(event) => {
                            const item = event.currentTarget.closest("li");

                            // The row goes away with the focus in it: hand it to a neighbour first.
                            const neighbour = (item?.nextElementSibling ?? item?.previousElementSibling)?.querySelector("a");

                            (neighbour ?? fallbackFocus.current)?.focus();
                            onRemove(issue);
                        }}
                        size="sm"
                        variant="ghost"
                    >
                        <XIcon aria-hidden="true" className="size-3" />
                    </Button>
                </li>
            ))}
        </ul>
    );
};

export default ThreadIssues;
