import cn from "@neore/ui/utils/cn";
import type { FC, ReactNode } from "react";

/** A row of the composer's More menu that does something: an icon and what it does. */
export const COMPOSER_MENU_ACTION = cn(
    "text-foreground hover:bg-accent flex h-8 w-full cursor-pointer items-center justify-start gap-2 rounded-md px-2.5 text-xs font-medium outline-none",
    "focus-visible:ring-ring focus-visible:ring-2 disabled:cursor-default disabled:opacity-60 max-sm:h-11 pointer-coarse:min-h-11",
);

/** The value of a row that opens a list of its own. */
export const COMPOSER_MENU_VALUE = cn(
    "text-foreground hover:bg-accent flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs font-medium outline-none",
    "focus-visible:ring-ring focus-visible:ring-2 disabled:cursor-default disabled:opacity-60 max-sm:h-11 pointer-coarse:min-h-11",
);

/** A row of the More menu that holds a setting: its name, and the control with its value. */
export const ComposerMenuRow: FC<{ children: ReactNode; label: string }> = ({ children, label }) => (
    <div className="flex min-h-8 w-full items-center justify-between gap-3 ps-2.5 pe-0.5 max-sm:min-h-11 pointer-coarse:min-h-11">
        {/* The control names itself: this is the same name, for the eye. */}
        <span aria-hidden="true" className="text-muted-foreground shrink-0 text-xs">
            {label}
        </span>
        {children}
    </div>
);
