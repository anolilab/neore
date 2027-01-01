import type { FC, ReactNode } from "react";

import MenuTrigger from "@/features/layout/components/menu-trigger";

/**
 * The title row of a split pane's chat: the content of the single chat's header, left of its actions. Below the desktop width the
 * rail and the window's top bar are hidden, so this row carries the toggle of the thread-list sheet (`md:hidden`), as the single
 * chat's header does.
 */
const TitleRow: FC<{ children: ReactNode }> = ({ children }) => (
    <div className="flex min-h-(--header-height) min-w-0 items-center gap-2 px-4 pb-2">
        <MenuTrigger className="-ms-2 md:hidden" />
        {children}
    </div>
);

export default TitleRow;
