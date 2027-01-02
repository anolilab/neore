import cn from "@neore/ui/utils/cn";
import { ChatCircleDotsIcon, InfoIcon, WarningCircleIcon, WarningIcon } from "@phosphor-icons/react";

import type { Severity } from "../lib/findings";

/** How severe a finding is, as an icon; the word stands with it or is read out in its place. `null` is a comment, which has no severity. */
const SeverityIcon = ({ className, severity }: { className?: string; severity: Severity | null }) => {
    const shape = cn("size-4 shrink-0", className);

    switch (severity) {
        case "minor": {
            return <InfoIcon aria-hidden className={cn(shape, "text-muted-foreground")} />;
        }
        case "must_fix": {
            return <WarningCircleIcon aria-hidden className={cn(shape, "text-destructive")} />;
        }
        case "should_fix": {
            return <WarningIcon aria-hidden className={cn(shape, "text-warning-foreground")} />;
        }
        default: {
            return <ChatCircleDotsIcon aria-hidden className={cn(shape, "text-muted-foreground")} />;
        }
    }
};

export default SeverityIcon;
