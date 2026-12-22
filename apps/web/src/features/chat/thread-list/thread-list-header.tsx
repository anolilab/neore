"use client";

import MOBILE_BREAKPOINT_QUERY from "@neore/ui/utils/breakpoints";
import type { FC } from "react";
import { memo } from "react";
import { useMediaMatch } from "rooks";

import OrganizationSwitcher from "@/features/auth/components/organization/organization-switcher";
import TeamSwitcher from "@/features/auth/components/team/team-switcher";
import { useAuthActiveOrganization, useAuthOrganizationList } from "@/features/auth/hooks/use-auth-session";
import SharedViewSwitch from "@/features/chat/shared/shared-view-switch";
import { useSharedView } from "@/features/chat/shared/use-shared-threads";

import SheetSearch from "./sheet-search";

const SWITCHER_CLASS =
    "text-foreground hover:bg-surface-row-hover data-[active]:bg-surface-row-hover h-8 w-full justify-start gap-2 rounded-lg px-2 text-[13px] font-medium";

/**
 * The top of the thread sidebar: the organization and team switchers, for those who have more than one, and the Mine / Shared switch.
 * On a phone the sheet also carries the search and New Thread here (the computer has them in the top bar and the dock).
 */
const ThreadListHeader: FC = memo(() => {
    const { data: organizations } = useAuthOrganizationList();
    const { data: activeOrganization } = useAuthActiveOrganization();
    const hasMultipleOrganizations = organizations && organizations.length > 1;
    const hasActiveOrganization = !!activeOrganization;
    const { canShow: hasSharedView } = useSharedView();
    const isMobile = useMediaMatch(MOBILE_BREAKPOINT_QUERY);

    if (!hasMultipleOrganizations && !hasActiveOrganization && !hasSharedView && !isMobile) {
        return null;
    }

    return (
        <div className="flex flex-col gap-0.5">
            {hasMultipleOrganizations && <OrganizationSwitcher className={SWITCHER_CLASS} />}
            {hasActiveOrganization && <TeamSwitcher className={SWITCHER_CLASS} variant="ghost" />}
            {isMobile && <SheetSearch />}
            {hasSharedView && <SharedViewSwitch />}
        </div>
    );
});

export default ThreadListHeader;
