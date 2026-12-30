import cn from "@neore/ui/utils/cn";
import type { ComponentProps, FC } from "react";

/** The look of one tab in a `TabRow`. */
export const tabRowItem = (isCurrent: boolean): string =>
    cn(
        "focus-visible:ring-ring flex h-7 items-center gap-1.5 rounded-lg px-3 text-sm whitespace-nowrap outline-none focus-visible:ring-2 pointer-coarse:h-11",
        isCurrent ? "bg-surface-row-active surface-hairline text-foreground font-medium" : "text-muted-foreground hover:text-foreground",
    );

/** A row of tabs that lead to pages: links or buttons with `tabRowItem`, each in an `<li>`, inside a named `<nav>`. It scrolls when it is too narrow. */
const TabRow: FC<ComponentProps<"ul">> = ({ className, ...properties }) => (
    <ul className={cn("surface-well flex w-fit max-w-full gap-0.5 overflow-x-auto rounded-[11px] p-[3px] [scrollbar-width:none]", className)} {...properties} />
);

export default TabRow;
