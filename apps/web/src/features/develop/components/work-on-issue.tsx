"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import type { IssueRef } from "@neore/backend/source-control/issue-types";
import { Badge } from "@neore/ui/components/badge";
import { Button, buttonVariants } from "@neore/ui/components/button";
import { ChatCircleDotsIcon, ChatCircleIcon } from "@phosphor-icons/react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useId, useMemo, useState } from "react";
import { toast } from "sonner";

import shownChatTitle from "@/features/chat/lib/shown-chat-title";
import { prefillComposer } from "@/features/chat/thread/composer-prefill";

import { hostOffersFor, offerKey } from "../lib/guide";
import { buildIssueWorkPrompt } from "../lib/issue-work-prompt";
import { isSessionUnder } from "../lib/session-live";
import { useComputerRefusals } from "../lib/use-computer-refusals";
import { useDevelopGrant, useDevelopUser } from "../lib/use-develop";
import { useGuideDevices, useNow } from "../lib/use-guide";
import { useIssueChats, useStartWorkOnIssue } from "../lib/use-issue-work";
import { useReviewMessages } from "../lib/use-review-messages";
import RunnerChoice, { CLOUD_RUNNER } from "./runner-choice";
import StartOnComputerDialog from "./start-on-computer-dialog";

/**
 * Hands an issue to an agent. A cloud chat opens with the issue as its first turn and the request in its message box, for the person to
 * read and send; a coding agent on one of their computers that offers the repository gets both and starts at once, after a dialog that
 * says so. When a chat was opened for the issue already and is still open, that one comes first and another is the second choice. Below, every chat of theirs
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
    const devices = useGuideDevices(canStart);
    const now = useNow();
    const offers = useMemo(() => hostOffersFor(devices.data ?? [], address.repository, now), [address.repository, devices.data, now]);
    const [target, setTarget] = useState<string>(CLOUD_RUNNER);
    // A computer that went offline is not offered any more: the choice falls back to the one that is shown as chosen.
    const chosen = offers.find((offer) => offerKey(offer) === target);
    // What the open dialog confirms. Whether it is another chat is settled when it opens: one that appears meanwhile (another tab) is then
    // opened instead of a second agent being started beside it.
    const [confirming, setConfirming] = useState<{ another: boolean } | null>(null);

    // The computer went offline under the open dialog: it is not opened again by itself when the computer is back.
    if (confirming !== null && chosen === undefined) {
        setConfirming(null);
    }

    const refusals: Record<string, string> = {
        ...useComputerRefusals(),
        closed: t`This issue was closed meanwhile, so no chat was opened. Reload the page to see it as it is now.`,
        guest: t`Sign in to an account to use an agent on your computer.`,
        too_large: t`This issue is too large for that computer to take in one message.`,
    };

    const rows = chats.data ?? [];
    const current = rows.find((row) => row.current);

    const run = async (another: boolean, runner?: { agentKey: string; deviceId: Id<"devices">; folderId: string; worktree: boolean }) => {
        if (start.isPending || userId === undefined) {
            return;
        }

        setError(null);

        const result = await start
            .mutateAsync({
                another,
                confirmedBy: userId,
                ...(runner && { runner }),
                stillUnder: () => isSessionUnder(userId, grant),
            })
            .catch(() => undefined);

        // The chat, and what is said of it, belong to the account that asked: nothing of it reaches one that signed in meanwhile.
        if (!isSessionUnder(userId, grant)) {
            return;
        }

        if (result === undefined) {
            setError(t`Could not open a chat for this issue. Try again.`);
        } else if (result.status === "ok") {
            if (!result.created) {
                // It has its own draft and turns: nothing is added to them.
                toast.info(
                    runner === undefined
                        ? t`A chat for this issue was open already, so that one was opened.`
                        : t`A chat for this issue was open already, so that one was opened and no agent was started.`,
                );
            } else if (runner === undefined) {
                // An agent on a computer was sent the request with the issue.
                prefillComposer(result.threadId, buildIssueWorkPrompt(address, requestNoun, i18n));
            }

            await navigate({ params: { threadId: result.threadId }, to: "/chat/$threadId" });
        } else {
            const reason = result.status === "unavailable" ? result.reason : result.status;

            setError("readAs" in result ? messages.write(result) : (refusals[reason] ?? messages.write(result)));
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
                            <ChatCircleIcon aria-hidden className="size-4" />
                            {t`Open the chat`}
                        </Link>
                    )}
                    {canStart && (
                        // Until the chats are read it is not known whether one is on the issue already.
                        <Button
                            disabled={start.isPending || chats.isPending}
                            focusableWhenDisabled
                            onClick={() => (chosen === undefined ? run(current !== undefined) : setConfirming({ another: current !== undefined }))}
                            size="sm"
                            variant="outline"
                        >
                            <ChatCircleDotsIcon aria-hidden className="size-4" />
                            {start.isPending && t`Opening a chat…`}
                            {!start.isPending && (current === undefined ? t`Work on this issue` : t`Start another chat`)}
                        </Button>
                    )}
                </div>
            </div>
            {canStart && offers.length > 0 && (
                <RunnerChoice
                    cloudLabel={t`Neore, in a cloud chat`}
                    disabled={start.isPending}
                    label={t`Who works on it`}
                    offers={offers}
                    onChange={setTarget}
                    value={chosen === undefined ? CLOUD_RUNNER : target}
                />
            )}
            {chosen !== undefined && (
                <StartOnComputerDialog
                    key={target}
                    offer={chosen}
                    onConfirm={(worktree) => {
                        setConfirming(null);

                        return run(confirming?.another === true, {
                            agentKey: chosen.agentKey,
                            deviceId: chosen.deviceId as Id<"devices">,
                            folderId: chosen.folderId,
                            worktree,
                        });
                    }}
                    onOpenChange={(open) => {
                        if (!open) {
                            setConfirming(null);
                        }
                    }}
                    open={confirming !== null}
                    repository={address.repository}
                    requestNoun={requestNoun}
                />
            )}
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
                                {shownChatTitle(row.title, t`New chat`) ?? t`Untitled chat`}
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
