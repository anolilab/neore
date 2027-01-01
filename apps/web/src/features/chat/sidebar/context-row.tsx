import type { Icon } from "@phosphor-icons/react";
import type { FC, ReactNode } from "react";

/** One fact of the details panel's Context box: an icon, its name and what it says. */
const ContextRow: FC<{ children: ReactNode; icon: Icon; label: string }> = ({ children, icon: Icon, label }) => (
    <div className="not-first:border-border/50 flex min-w-0 items-start gap-2.5 px-3 py-2 not-first:border-t">
        <Icon aria-hidden="true" className="text-muted-foreground mt-0.5 size-4 shrink-0" />
        <div className="min-w-0 flex-1">
            <div className="text-muted-foreground text-xs">{label}</div>
            <div className="min-w-0 text-sm break-words">{children}</div>
        </div>
    </div>
);

export default ContextRow;
