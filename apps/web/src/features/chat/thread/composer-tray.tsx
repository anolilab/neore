import { useLingui } from "@lingui/react/macro";
import { buttonVariants } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import type { FC } from "react";

import { useComposerFold } from "./composer-fold";

/** The tray every message box lies on: what matters now on its top edge, how the message is answered on its bottom edge. */
export const COMPOSER_TRAY = "surface-well rounded-[26px] p-[5px]";

/** The card on the tray: what the person says. Its corners are the tray's, less the gap between them. */
export const COMPOSER_CARD = cn(
    "surface-raised rounded-[21px]",
    // Where the caret is, for someone who came by keyboard: the field itself has no edge of its own.
    "outline-input -outline-offset-1 has-[[data-focus-area=composer]:focus]:outline-1",
);

/** The tray's bottom edge. */
export const COMPOSER_STRIP = "group/strip @container/strip flex flex-row flex-wrap items-center gap-0.5 px-1 pt-1.5 pb-0.5 [&_button]:rounded-full";

/** The round controls in the card's own row. */
export const COMPOSER_ROUND_CONTROL = "size-9 rounded-full max-sm:size-11";

interface ComposerRunningProps {
    disabled?: boolean;
    onStop?: () => void;
    /** What the Stop button is called to a screen reader, where "Stop" alone would not say what ends. */
    stopName?: string;
}

/** On the tray's top edge while a reply runs, so what runs and its Stop are always in one place. */
export const ComposerRunning: FC<ComposerRunningProps> = ({ disabled, onStop, stopName }) => {
    const { t } = useLingui();
    const { isFolded, openAndFocus } = useComposerFold();

    return (
        <div className={cn("flex items-center gap-2.5 ps-3 pe-2 pt-0.5", isFolded ? "pb-0.5" : "pb-2")}>
            <span aria-hidden="true" className="bg-foreground size-2 shrink-0 rounded-full" />
            {isFolded ? (
                // The one line while a reply runs: the message field is folded away behind it.
                <button
                    aria-label={t`Replying. Open the message box`}
                    className="focus-visible:ring-ring min-w-0 flex-1 cursor-pointer truncate rounded-full py-1 text-start text-sm font-medium outline-none focus-visible:ring-2"
                    onClick={openAndFocus}
                    type="button"
                >
                    {t`Replying`}
                </button>
            ) : (
                <span className="min-w-0 flex-1 truncate text-sm font-medium">{t`Replying`}</span>
            )}
            <button
                aria-label={stopName ?? t`Stop`}
                className={cn(buttonVariants({ size: "sm", variant: "outline" }), "bg-surface-panel h-8 rounded-full px-3.5 max-sm:h-11")}
                disabled={disabled}
                onClick={onStop}
                type="button"
            >
                {t`Stop`}
            </button>
        </div>
    );
};
