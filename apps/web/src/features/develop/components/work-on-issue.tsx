"use client";

import { useLingui } from "@lingui/react/macro";
import type { IssueRef } from "@neore/backend/source-control/issue-types";
import { Badge } from "@neore/ui/components/badge";
import { Button, buttonVariants } from "@neore/ui/components/button";
import { Link, useNavigate } from "@tanstack/react-router";
import { MessageSquare, MessageSquarePlus } from "lucide-react";
import { useId, useState } from "react";
import { toast } from "sonner";

import { prefillComposer } from "@/features/chat/thread/composer-prefill";

import { buildIssueWorkPrompt } from "../lib/issue-work-prompt";
import { isSessionUnder } from "../lib/session-live";
import { useDevelopGrant, useDevelopUser } from "../lib/use-develop";
import { useIssueChats, useStartWorkOnIssue } from "../lib/use-issue-work";
import { useReviewMessages } from "../lib/use-review-messages";

/**
 * Hands an issue to an agent: opens a chat with the issue as its first turn and the request in its message box, for the person to read
 * and send. When a chat was opened for the issue already and is still open, that one comes first and another is the second choice. Below, every chat of theirs
 * linked to the issue, whoever linked it; they stay listed on a closed issue, which starts no new one.
 */
const WorkOnIssue = ({
    address,
    canStart,
    hostLabel,
    requestNoun,
    url,
}: {
    address: IssueRef;
    canStart: boolean;
    hostLabel: string;
    /** The host's word for the change the agent is asked to open at the end. */
    requestNoun: string;
    url: string;
}) => {
    const { i18n, t } = useLingui();
    const messages = useReviewMessages(hostLabel);
    const navigate = useNavigate();
    const titleId = useId();
    const chats = useIssueChats(url);
    const start = useStartWorkOnIssue(address, url);
    const userId = useDevelopUser();
    const grant = useDevelopGrant(userId);
    const [error, setError] = useState<string | null>(null);

    const rows = chats.data ?? [];
    const current = rows.find((row) => row.current);

    const run = async () => {
        if (start.isPending || userId === undefined) {
            return;
        }

        setError(null);

        const result = await start
            .mutateAsync({ another: current !== undefined, confirmedBy: userId, stillUnder: () => isSessionUnder(userId, grant) })
            .catch(() => undefined);

        // The chat, and what is said of it, belong to the account that asked: nothing of it reaches one that signed in meanwhile.
        if (!isSessionUnder(userId, grant)) {
            return;
        }

        if (result === undefined) {
            setError(t`Could not open a chat for this issue. Try again.`);
        } else if (result.status === "closed") {
            setError(t`This issue was closed meanwhile, so no chat was opened. Reload the page to see it as it is now.`);
        } else if (result.status === "ok") {
            // A chat that was there already has its own draft and turns: only a new one gets the request.
            if (result.created) {
                prefillComposer(result.threadId, buildIssueWorkPrompt(address, requestNoun, i18n));
            } else {
                toast.info(t`A chat for this issue was open already, so that one was opened.`);
            }

            await navigate({ params: { threadId: result.threadId }, to: "/chat/$threadId" });
        } else {
            setError(messages.write(result));
        }
    };

    return (
        <section aria-labelledby={titleId} className="surface-raised space-y-3 rounded-xl p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold" id={titleId}>
                    {t`Chats working on this issue`}
                </h3>
                <div className="flex flex-wrap gap-2">
                    {current !== undefined && (
                        <Link className={buttonVariants({ size: "sm" })} params={{ threadId: current.threadId }} to="/chat/$threadId">
                            <MessageSquare aria-hidden className="size-4" />
                            {t`Open the chat`}
                        </Link>
                    )}
                    {canStart && (
                        // Until the chats are read it is not known whether one is on the issue already.
                        <Button disabled={start.isPending || chats.isPending} focusableWhenDisabled onClick={run} size="sm" variant="outline">
                            <MessageSquarePlus aria-hidden className="size-4" />
                            {start.isPending && t`Opening a chat…`}
                            {!start.isPending && (current === undefined ? t`Work on this issue` : t`Start another chat`)}
                        </Button>
                    )}
                </div>
            </div>
            <div aria-live="polite" role="status">
                {error !== null && <p className="text-destructive text-sm">{error}</p>}
            </div>
            {chats.isPending && <p className="text-muted-foreground text-xs">{t`Loading chats…`}</p>}
            {chats.isError && (
                <p className="text-destructive text-sm" role="alert">
                    {t`Could not load the chats for this issue.`}
                </p>
            )}
            {chats.isSuccess && rows.length === 0 && <p className="text-muted-foreground text-xs">{t`No chat has worked on this issue yet.`}</p>}
            {rows.length > 0 && (
                <ul className="space-y-1">
                    {rows.map((row) => (
                        <li className="flex flex-wrap items-baseline gap-2 text-sm" key={row.threadId}>
                            <Link className="text-primary-text font-medium wrap-anywhere underline" params={{ threadId: row.threadId }} to="/chat/$threadId">
                                {row.title ?? t`Untitled chat`}
                            </Link>
                            {row.createdBy === "agent" && <span className="text-muted-foreground text-xs">{t`Linked by the agent`}</span>}
                            {row.archived && <Badge variant="secondary">{t`Archived`}</Badge>}
                        </li>
                    ))}
                </ul>
            )}
        </section>
    );
};

export default WorkOnIssue;
