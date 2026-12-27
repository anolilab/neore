"use client";

/**
 * "Move to its own worktree…" as the last row of the thread's menu. Shown only for a host thread, behind the flag `host-worktrees`, and only once
 * `getMoveOption` has answered (read when the menu opens, never live; `null` or a failed read: no row, so nothing above it shifts under the
 * pointer). With a reason the row is shown but cannot be used: it stays focusable, says `aria-disabled`, and the reason is written under it and
 * tied to it, so a keyboard and a screen reader get it too. The dialog is loaded when first opened and stays mounted while it is open even if the
 * answer changes (a move changes what it says).
 */

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import { GitBranchIcon } from "@phosphor-icons/react";
import { skipToken, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";

import { OVERFLOW_ROW_CLASS } from "@/features/chat/header/header-row";
import { useOverflowOpen, useOverflowReturnTarget } from "@/features/layout/components/mobile-header-actions";
import { useHasOpened } from "@/hooks/use-has-opened";
import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";
import { useCRPC } from "@/lib/lunora/crpc";

import useMoveCopy from "./move-copy";
import { moveOptionOf } from "./move-plan";

const MoveDialog = lazy(() => import("./move-dialog"));

/** The PostHog flag that shows worktrees. The project option's own constant lives in a lazily loaded component, which this entry-chunk file must not import. */
const HOST_WORKTREES_FLAG = "host-worktrees";

const MoveAction: FC<{ threadId: string }> = ({ threadId }) => {
    const { t } = useLingui();
    const copy = useMoveCopy();
    const crpc = useCRPC();
    const reasonId = useId();
    const flagOn = useFeatureFlagEnabled(HOST_WORKTREES_FLAG) === true;
    const menuOpen = useOverflowOpen();
    const [open, setOpen] = useState(false);
    const hasOpened = useHasOpened(open);
    const seenMenu = useHasOpened(menuOpen !== false);
    const triggerRef = useRef<HTMLButtonElement>(null);
    // The element focus returns to when the dialog closes: set on the click, as the phone's drawer takes a ref object, never a function.
    const returnRef = useRef<HTMLElement | null>(null);
    const returnTargetFor = useOverflowReturnTarget();
    const { data, refetch } = useQuery(
        crpc.acp.move.getMoveOption.queryOptions(flagOn && seenMenu ? { threadId: threadId as Id<"threads"> } : skipToken, { live: false }),
    );
    const option = moveOptionOf(data);

    // Read again each time the menu opens: what the chat can do changes with its turns.
    useEffect(() => {
        if (menuOpen !== true || !flagOn) {
            return;
        }

        void refetch();
    }, [flagOn, menuOpen, refetch]);

    if (!flagOn || (option === undefined && !open)) {
        return null;
    }

    const canMove = option?.canMove;
    const reason = canMove === true || canMove === undefined ? undefined : copy.reason(canMove);

    return (
        <>
            {option !== undefined && (
                <>
                    <Button
                        aria-describedby={reason === undefined ? undefined : reasonId}
                        aria-disabled={reason === undefined ? undefined : true}
                        className={`${OVERFLOW_ROW_CLASS} aria-disabled:cursor-not-allowed aria-disabled:opacity-60`}
                        onClick={() => {
                            if (reason !== undefined) {
                                return;
                            }

                            returnRef.current = triggerRef.current ? returnTargetFor(triggerRef.current) : null;
                            setOpen(true);
                        }}
                        ref={triggerRef}
                        variant="ghost"
                    >
                        <GitBranchIcon aria-hidden="true" className="size-4" />
                        {t`Move to its own worktree…`}
                    </Button>
                    {reason !== undefined && (
                        <p className="text-muted-foreground px-2 pb-1 text-xs" id={reasonId}>
                            {reason}
                        </p>
                    )}
                </>
            )}
            {hasOpened && (
                <Suspense fallback={null}>
                    <MoveDialog
                        finalFocus={returnRef}
                        onOpenChange={setOpen}
                        open={open}
                        remoteAllowEnds={option?.remoteAllowEnds === true}
                        threadId={threadId}
                    />
                </Suspense>
            )}
        </>
    );
};

export default MoveAction;
