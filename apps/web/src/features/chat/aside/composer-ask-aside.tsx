"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@neore/ui/components/tooltip";
import { MessageCircleQuestionIcon } from "lucide-react";
import type { FC } from "react";

import useOpenAside from "./open-aside";

interface ComposerAskAsideProps {
    /** Called once the panel is opening, so a menu holding this button can close. */
    onOpened?: () => void;
}

/**
 * Composer button for a side question: opens the panel beside the thread. It
 * stays enabled while a reply streams, which is the point of it.
 */
const ComposerAskAside: FC<ComposerAskAsideProps> = ({ onOpened }) => {
    const { t } = useLingui();
    const openAside = useOpenAside();

    return (
        <Tooltip>
            <TooltipTrigger
                render={
                    <Button
                        aria-label={t`Ask a side question`}
                        className="bg-surface-row border-border/50 hover:bg-surface-row-hover text-foreground h-7 gap-1 px-2"
                        onClick={() => {
                            openAside();
                            onOpened?.();
                        }}
                        size="sm"
                        type="button"
                        variant="outline"
                    >
                        <MessageCircleQuestionIcon aria-hidden="true" className="size-3.5" />
                    </Button>
                }
            />
            <TooltipContent>{t`Ask a side question without interrupting the reply`}</TooltipContent>
        </Tooltip>
    );
};

export default ComposerAskAside;
