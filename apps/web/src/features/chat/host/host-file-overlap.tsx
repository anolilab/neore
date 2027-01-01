"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import { StatusMessage } from "@neore/ui/components/status-message";
import { WarningIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";
import { useEffect, useState } from "react";

import { useOpenChatLinkProps } from "@/features/chat/split/use-open-chat-link-props";
import ReviewPath from "@/features/chat/thread/review-path";

type Overlap = NonNullable<NonNullable<ReturnOf<typeof api.acp.functions.getHostSession>>["fileOverlaps"]>[number];

/** The files named per chat; the rest are counted. */
const FILES_SHOWN = 5;
/** How often it is asked whether a warning is over: nothing is written when its time passes, so nothing else would redraw it. */
const CLOCK_MS = 60_000;

/** A quiet warning for each other chat that changed the same files in the same folder lately. It blocks nothing. */
const HostFileOverlap: FC<{ overlaps: ReadonlyArray<Overlap> | undefined; threadId: string }> = ({ overlaps, threadId }) => {
    const { t } = useLingui();
    const chatLinkProps = useOpenChatLinkProps();
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), CLOCK_MS);

        return () => clearInterval(timer);
    }, []);

    const shown = overlaps?.filter((overlap) => overlap.until > now) ?? [];

    return (
        <StatusMessage as="div" className="space-y-1 text-sm">
            {shown.map((overlap) => {
                const chat = overlap.isLocked ? t`Locked chat` : overlap.title || t`Untitled chat`;
                const more = overlap.files.length - FILES_SHOWN;
                const opening = chatLinkProps(overlap.threadId, threadId);

                return (
                    <div className="flex gap-2" key={overlap.threadId}>
                        <WarningIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                        <div className="min-w-0 flex-1">
                            <p>
                                <Trans>
                                    “
                                    <Link
                                        className="underline underline-offset-2"
                                        onAuxClick={opening.onAuxClick}
                                        onClick={opening.onClick}
                                        params={{ threadId: overlap.threadId }}
                                        to="/chat/$threadId"
                                    >
                                        {chat}
                                    </Link>
                                    ” changed the same files in this folder. Check that no work was overwritten.
                                </Trans>
                            </p>
                            <ul className="text-muted-foreground ph-no-capture text-xs">
                                {overlap.files.slice(0, FILES_SHOWN).map((path) => (
                                    <li key={path}>
                                        <ReviewPath path={path} />
                                    </li>
                                ))}
                                {more > 0 && <li>{t`and ${more} more`}</li>}
                            </ul>
                        </div>
                    </div>
                );
            })}
        </StatusMessage>
    );
};

export default HostFileOverlap;
