import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@neore/ui/components/responsive-dropdown-menu";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@neore/ui/components/tooltip";
import { DotsThreeVerticalIcon } from "@phosphor-icons/react";
import type { FC } from "react";

import { useImpersonating } from "@/features/admin/hooks/use-is-impersonating";
import type { CollectionSummary } from "@/features/chat/thread-list/types";

import CollectionMenuItems from "./collection-menu-items";

interface CollectionHeaderMenuProps {
    collection: CollectionSummary;
    hasSnoozed: boolean;
    shown: number;
    title: string;
}

/** A collection header's actions menu. None while an admin acts as the person: the server refuses every collection write then. */
const CollectionHeaderMenu: FC<CollectionHeaderMenuProps> = ({ collection, hasSnoozed, shown, title }) => {
    const { t } = useLingui();
    const isImpersonating = useImpersonating();

    if (isImpersonating) {
        return null;
    }

    return (
        <div className="ml-auto">
            <DropdownMenu>
                <TooltipProvider>
                    <Tooltip>
                        <TooltipTrigger
                            render={
                                <DropdownMenuTrigger
                                    render={
                                        <Button
                                            aria-label={t`Actions for collection ${title}`}
                                            className="text-muted-foreground hover:text-foreground h-6 w-6 shrink-0 p-0"
                                            variant="ghost"
                                        >
                                            <DotsThreeVerticalIcon aria-hidden="true" className="size-3" />
                                        </Button>
                                    }
                                />
                            }
                        />
                        <TooltipContent>{t`Collection actions`}</TooltipContent>
                    </Tooltip>
                </TooltipProvider>
                <DropdownMenuContent align="end">
                    <CollectionMenuItems collection={collection} hasSnoozed={hasSnoozed} shown={shown} />
                </DropdownMenuContent>
            </DropdownMenu>
        </div>
    );
};

export default CollectionHeaderMenu;
