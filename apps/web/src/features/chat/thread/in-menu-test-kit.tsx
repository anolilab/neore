import { DropdownMenu, DropdownMenuContent } from "@neore/ui/components/dropdown-menu";
import type { FC, ReactNode } from "react";

/** An entry of a message's menu needs an open menu around it to be drawn. */
const InMenu: FC<{ children: ReactNode }> = ({ children }) => (
    <DropdownMenu open>
        <DropdownMenuContent>{children}</DropdownMenuContent>
    </DropdownMenu>
);

export default InMenu;
