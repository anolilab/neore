"use client";

/**
 * "Continue on another computer…" in the thread's menu. Shown only for a host thread, behind the flag, and only while another computer of the person's is
 * online with an agent the chat could go to (read when the menu opens). The dialog is loaded when first opened.
 */

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { useQuery } from "@tanstack/react-query";
import { MonitorSmartphoneIcon } from "lucide-react";
import type { FC } from "react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";

import { OVERFLOW_ROW_CLASS } from "@/features/chat/header/header-row";
import { useOverflowOpen, useOverflowReturnTarget } from "@/features/layout/components/mobile-header-actions";
import { useHasOpened } from "@/hooks/use-has-opened";
import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";
import { useCRPC } from "@/lib/lunora/crpc";

import { HANDOFF_FLAG, handoffTargetsOf } from "./handoff-plan";

const HandoffDialog = lazy(() => import("./handoff-dialog"));

const HandoffAction: FC<{ threadId: string }> = ({ threadId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const flagOn = useFeatureFlagEnabled(HANDOFF_FLAG) === true;
    const menuOpen = useOverflowOpen();
    const seenMenu = useHasOpened(menuOpen !== false);
    const [open, setOpen] = useState(false);
    const [now, setNow] = useState(() => Date.now());
    const hasOpened = useHasOpened(open);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const returnRef = useRef<HTMLElement | null>(null);
    const returnTargetFor = useOverflowReturnTarget();
    const asked = flagOn && seenMenu;
    const { data: devices } = useQuery({ ...crpc.devices.functions.listDevices.queryOptions({}), enabled: asked });
    const { data: session } = useQuery({ ...crpc.acp.functions.getHostSession.queryOptions({ threadId }), enabled: asked });
    const hasTarget = handoffTargetsOf(devices ?? [], session, now).length > 0;

    // Who is online is judged as the menu opens.
    useEffect(() => {
        if (menuOpen === true) {
            setNow(Date.now());
        }
    }, [menuOpen]);

    if (!flagOn || (!hasTarget && !open)) {
        return null;
    }

    return (
        <>
            {hasTarget && (
                <Button
                    className={OVERFLOW_ROW_CLASS}
                    onClick={() => {
                        returnRef.current = triggerRef.current ? returnTargetFor(triggerRef.current) : null;
                        setOpen(true);
                    }}
                    ref={triggerRef}
                    variant="ghost"
                >
                    <MonitorSmartphoneIcon aria-hidden="true" className="size-4" />
                    {t`Continue on another computer…`}
                </Button>
            )}
            {hasOpened && (
                <Suspense fallback={null}>
                    <HandoffDialog finalFocus={returnRef} onOpenChange={setOpen} open={open} threadId={threadId} />
                </Suspense>
            )}
        </>
    );
};

export default HandoffAction;
