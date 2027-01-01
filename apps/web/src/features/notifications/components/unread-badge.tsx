import cn from "@neore/ui/utils/cn";
import type { FC } from "react";

/** The unread number. The name of the control it sits on says it too, so it is not read out twice. */
const UnreadBadge: FC<{ badge: string | undefined; className?: string }> = ({ badge, className }) =>
    badge === undefined ? null : (
        <span
            aria-hidden="true"
            className={cn(
                "bg-destructive text-background flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-xs font-semibold tabular-nums",
                className,
            )}
        >
            {badge}
        </span>
    );

export default UnreadBadge;
