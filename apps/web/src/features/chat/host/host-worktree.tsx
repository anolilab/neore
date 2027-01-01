"use client";

import { useLingui } from "@lingui/react/macro";
import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import { Button } from "@neore/ui/components/button";
import { Popover, PopoverContent, PopoverDescription, PopoverHeader, PopoverTitle, PopoverTrigger } from "@neore/ui/components/popover";
import { GitBranchIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { FC } from "react";

import { useCRPC } from "@/lib/lunora/crpc";
import { hasNativeCapability } from "@/lib/native/bridge";
import { openLocalWindow } from "@/lib/native/open-local-window";

import { worktreeReasonText, WORKTREES_OFF_REASON } from "./worktree-reasons";

/** What the backend says about a thread's worktree (`getHostSession().worktree`): never a path. `state` is unset until the computer has reported. */
export type HostWorktreeInfo = NonNullable<NonNullable<ReturnOf<typeof api.acp.functions.getHostSession>>["worktree"]>;

/** A worktree's state in words: what the header's chip and the details panel both say about it. */
export const useWorktreeWords = (worktree: HostWorktreeInfo, ended: boolean): { detail: string; label: string; title: string } => {
    const { i18n, t } = useLingui();
    const { branch, reason, state } = worktree;

    switch (state) {
        case "active": {
            return {
                detail: t`It works in its own copy of the folder, so another chat in the same repository does not change its files. The branch is kept when the copy is removed.`,
                label: branch ?? t`Worktree`,
                title: t`This chat works in its own worktree`,
            };
        }
        case "failed": {
            return { detail: worktreeReasonText(i18n, reason), label: t`No worktree`, title: t`The worktree could not be used` };
        }
        case "kept": {
            return {
                detail: t`It still holds work that is not committed, so it was not removed. Open the folder on that computer to look at it.`,
                label: t`Kept: unsaved work`,
                title: t`This worktree was kept`,
            };
        }
        case "removed": {
            return {
                detail: t`Its branch is still there. The next message makes the folder again from that branch.`,
                label: t`Worktree removed`,
                title: t`This chat's worktree was removed`,
            };
        }
        default: {
            // The session ended before the computer reported (it never opened): nothing is being made.
            if (ended) {
                return { detail: worktreeReasonText(i18n, undefined), label: t`No worktree`, title: t`The worktree could not be used` };
            }

            return {
                detail: t`The computer is making a folder of its own for this chat. The agent starts when it is ready.`,
                label: t`Making a worktree…`,
                title: t`Making this chat's worktree`,
            };
        }
    }
};

/** The branch there is to show: none before the computer has reported, and none of a worktree that failed. */
export const branchOf = ({ branch, state }: HostWorktreeInfo): string | undefined => (state === undefined || state === "failed" ? undefined : branch);

/** The popup behind a worktree's name: what its state means, the whole branch, and where to turn worktrees on. */
export const WorktreeDetail: FC<{ ended: boolean; worktree: HostWorktreeInfo }> = ({ ended, worktree }) => {
    const { t } = useLingui();
    const { detail, title } = useWorktreeWords(worktree, ended);
    const { reason, state } = worktree;
    const branch = branchOf(worktree);
    // The desktop app's window is reachable from a page that runs inside it; elsewhere the person is told where the switch is.
    const canOpenWindow = hasNativeCapability("device");

    return (
        <PopoverContent align="start" className="w-80">
            <PopoverHeader>
                <PopoverTitle>{title}</PopoverTitle>
                <PopoverDescription>{detail}</PopoverDescription>
                {/* A kept or removed worktree still has its branch, and a place that cuts a long name sends the person here for the rest. */}
                {branch !== undefined && (
                    <p className="text-foreground font-mono break-all" data-testid="worktree-branch">
                        {branch}
                    </p>
                )}
            </PopoverHeader>
            {state === "active" && (
                <p className="text-muted-foreground">
                    {t`It starts from the default branch the project sets for this repository, if the folder has that branch, and from the folder's last commit otherwise. Changes in the folder that are not committed, and files the repository ignores, are not in it.`}
                </p>
            )}
            {state === "failed" && reason === WORKTREES_OFF_REASON && (
                <div className="flex flex-col items-start gap-2">
                    <p className="text-muted-foreground">
                        {t`Turn on Worktrees for this folder under Folder features, in the Neore desktop app on that computer. Until then, new chats in a project that asks for worktrees cannot start there.`}
                    </p>
                    {canOpenWindow && (
                        <Button
                            onClick={() => {
                                openLocalWindow().catch(() => {});
                            }}
                            size="sm"
                            variant="outline"
                        >
                            {t`Open the desktop app's window`}
                        </Button>
                    )}
                </div>
            )}
        </PopoverContent>
    );
};

/**
 * Where a thread's own git worktree stands, as a chip in the chat header with the detail one click away: the branch it works on, or why
 * it has none, or that it was kept for unsaved work. The notices that a worktree starts from the folder's last commit are here too, as
 * static text: the cloud holds no git state, so it cannot say more about this folder than that.
 */
export const HostWorktreeView: FC<{ ended?: boolean; worktree: HostWorktreeInfo }> = ({ ended = false, worktree }) => {
    const { t } = useLingui();
    const { label } = useWorktreeWords(worktree, ended);
    const { state } = worktree;

    return (
        <Popover>
            <PopoverTrigger
                render={
                    <Button
                        aria-label={t`Worktree: ${label}`}
                        className="text-muted-foreground h-7 max-w-48 shrink-0 gap-1 px-2 text-xs"
                        size="sm"
                        variant="ghost"
                    >
                        <GitBranchIcon aria-hidden className="size-3.5 shrink-0" />
                        <span className={state === "active" ? "truncate font-mono max-sm:sr-only" : "truncate max-sm:sr-only"}>{label}</span>
                    </Button>
                }
            />
            <WorktreeDetail ended={ended} worktree={worktree} />
        </Popover>
    );
};

/** The chip for a host thread, when its session says it runs in a worktree. The session read is the one the composer and the panel already make. */
const HostWorktree: FC<{ threadId: string }> = ({ threadId }) => {
    const crpc = useCRPC();
    const { data: session } = useQuery(crpc.acp.functions.getHostSession.queryOptions({ threadId }));

    if (session?.worktree === undefined) {
        return null;
    }

    return <HostWorktreeView ended={session.status === "ended"} worktree={session.worktree} />;
};

export default HostWorktree;
