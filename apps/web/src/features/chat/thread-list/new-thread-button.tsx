import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Kbd } from "@neore/ui/components/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@neore/ui/components/tooltip";
import cn from "@neore/ui/utils/cn";
import { useNavigate } from "@tanstack/react-router";
import { SquarePen } from "lucide-react";
import type { FC } from "react";

import { NEW_THREAD_ATTRIBUTE } from "@/features/chat/shared/focus-handoff";
import { RAIL_CONTROL, RAIL_ICON } from "@/features/layout/components/rail-nav-item";

import useShortcutHint from "./hooks/use-shortcut-hint";

interface NewThreadButtonProperties {
    className?: string;
    /** Prints the name beside the icon (the dock, the phone sheet). Without it the button is the icon alone (the rail). */
    labelled?: boolean;
    tooltipSide?: "bottom" | "left" | "right" | "top";
}

/** Goes to a new, empty chat. Marked `data-new-thread`: the last place focus can go when the row that had it leaves. */
const NewThreadButton: FC<NewThreadButtonProperties> = ({ className, labelled = false, tooltipSide = "top" }) => {
    const { t } = useLingui();
    const navigate = useNavigate();
    // An unbound shortcut is "": the tooltip then names the action alone.
    const shortcut = useShortcutHint("newChat", "+");

    return (
        <Tooltip>
            <TooltipTrigger
                render={
                    <Button
                        {...{ [NEW_THREAD_ATTRIBUTE]: "" }}
                        aria-label={labelled ? undefined : t`New chat`}
                        className={cn(
                            "text-foreground",
                            labelled ? "h-[34px] flex-1 justify-start gap-2 px-2.5 text-[13.5px] font-medium" : cn("p-0", RAIL_CONTROL),
                            className,
                        )}
                        onClick={() => {
                            void navigate({ search: {}, to: "/chat" });
                        }}
                        size="sm"
                        variant="ghost"
                    >
                        <SquarePen aria-hidden="true" className={labelled ? "size-4" : RAIL_ICON} strokeWidth={labelled ? undefined : 1.5} />
                        {labelled && t`New chat`}
                    </Button>
                }
            />
            <TooltipContent className="flex items-center gap-2" side={tooltipSide}>
                {t`New chat`}
                {shortcut && <Kbd>{shortcut}</Kbd>}
            </TooltipContent>
        </Tooltip>
    );
};

export default NewThreadButton;
