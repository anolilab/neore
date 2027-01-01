import { useLingui } from "@lingui/react/macro";
import { SidebarTrigger } from "@neore/ui/components/sidebar";
import type { FC, ReactNode } from "react";

/**
 * The title row of a split pane's chat: the content of the single chat's header, left of its actions. Below the desktop width the
 * rail and the window's top bar are hidden, so this row carries the toggle of the thread-list sheet (`md:hidden`), as the single
 * chat's header does.
 */
const TitleRow: FC<{ children: ReactNode }> = ({ children }) => {
    const { t } = useLingui();

    return (
        <div className="flex min-h-(--header-height) min-w-0 items-center gap-2 px-4 pb-2">
            <SidebarTrigger className="-ms-2 shrink-0 md:hidden" label={t`Toggle chat list`} name="left" />
            {children}
        </div>
    );
};

export default TitleRow;
