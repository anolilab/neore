import { Separator } from "@neore/ui/components/separator";
import cn from "@neore/ui/utils/cn";
import type { FC, PropsWithChildren, ReactNode } from "react";
import { useMediaMatch } from "rooks";

import MobileHeaderActions from "@/features/layout/components/mobile-header-actions";
import WorkspaceSwitch from "@/features/layout/components/workspace-switch";

const PHONE_QUERY = "(max-width: 639px)";

/**
 * The header's actions: the overflow menu, the theme toggle and `menu`, in one cluster (a phone gets the single overflow button
 * instead). The chat shell's split view draws them in the focused pane's tab strip, so they are also exported on their own.
 */
export const SiteHeaderActions: FC<{ className?: string; menu?: ReactNode; notch?: boolean; overflow?: ReactNode; themeToggle?: ReactNode }> = ({
    className,
    menu,
    notch,
    overflow,
    themeToggle,
}) => {
    // Phones get the overflow button; everything else the cluster. Mounted once, never both.
    const isPhone = useMediaMatch(PHONE_QUERY);

    if (isPhone) {
        return themeToggle || menu || overflow ? (
            <MobileHeaderActions overflow={overflow}>
                {themeToggle}
                {menu}
            </MobileHeaderActions>
        ) : null;
    }

    if (notch === false) {
        return null;
    }

    return (
        <div
            className={cn(
                "[&_[data-slot=button]:hover]:bg-surface-row-hover flex shrink-0 items-center gap-0.5 [&_[data-slot=button]]:size-7 [&_[data-slot=button]]:rounded-lg",
                className,
            )}
        >
            {overflow && <MobileHeaderActions compact overflow={overflow} />}
            {themeToggle}
            {menu}
        </div>
    );
};

const SiteHeader: FC<
    PropsWithChildren<{
        anonymousUserBanner?: ReactNode;
        menu?: ReactNode;
        notch?: boolean;
        /** Actions listed by name in one overflow menu, after the few kept in `menu`. */
        overflow?: ReactNode;

        /**
         * The header is the first row of the chat panel under the window's top bar. From the desktop width up the bar carries the
         * sidebar toggle and Chat | Code, so `trigger` and `workspaceSwitch` show below it only (the phone, where there is no bar),
         * and a hairline closes the row.
         */
        panelRow?: boolean;
        themeToggle?: ReactNode;
        title?: string;
        trigger?: ReactNode;
        workspaceSwitch?: boolean;
    }>
> = ({ anonymousUserBanner, children, menu, notch, overflow, panelRow, themeToggle, title, trigger, workspaceSwitch }) => (
    <header
        className={cn(
            "text-foreground relative flex h-(--header-height) w-full shrink-0 items-center gap-2 transition-[width,height] ease-linear",
            panelRow && "md:border-border md:border-b",
        )}
        data-chrome=""
    >
        <div className={cn("relative z-20 flex h-full w-full items-center gap-1", !trigger && !workspaceSwitch && "ps-4", panelRow && "md:ps-4")}>
            <div className={cn("contents", panelRow && "md:hidden")}>
                {trigger}
                {trigger && <Separator className="mx-2 mt-2 data-[orientation=vertical]:h-6" orientation="vertical" />}
                {workspaceSwitch && <WorkspaceSwitch />}
            </div>
            {title && <h1 className="text-sm font-medium">{title}</h1>}
            {children}
            <div className="grow" />
            {anonymousUserBanner}
            <div className="grow" />
            <SiteHeaderActions className="pr-3" menu={menu} notch={notch} overflow={overflow} themeToggle={themeToggle} />
        </div>
    </header>
);

export default SiteHeader;
