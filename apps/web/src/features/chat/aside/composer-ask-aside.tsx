"use client";

import { useLingui } from "@lingui/react/macro";
import { Tooltip, TooltipContent, TooltipTrigger } from "@neore/ui/components/tooltip";
import { MessageCircleQuestionIcon } from "lucide-react";
import type { FC } from "react";

import { COMPOSER_MENU_ACTION } from "@/features/chat/thread/composer-menu";

import useOpenAside from "./open-aside";

interface ComposerAskAsideProps {
    /** Called once the panel is opening, so a menu holding this button can close. */
    onOpened?: () => void;
}

/**
 * The More menu's row for a side question: opens the panel beside the thread. It
 * stays enabled while a reply streams, which is the point of it.
 */
const ComposerAskAside: FC<ComposerAskAsideProps> = ({ onOpened }) => {
    const { t } = useLingui();
    const openAside = useOpenAside();

    return (
        <Tooltip>
            <TooltipTrigger
                render={
                    <button
                        className={COMPOSER_MENU_ACTION}
                        onClick={() => {
                            openAside();
                            onOpened?.();
                        }}
                        type="button"
                    >
                        <MessageCircleQuestionIcon aria-hidden="true" className="size-3.5" />
                        {t`Ask a side question`}
                    </button>
                }
            />
            <TooltipContent>{t`Ask a side question without interrupting the reply`}</TooltipContent>
        </Tooltip>
    );
};

export default ComposerAskAside;
