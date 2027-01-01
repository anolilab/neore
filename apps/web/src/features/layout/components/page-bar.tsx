"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { useSidebar } from "@neore/ui/components/sidebar";
import cn from "@neore/ui/utils/cn";
import { ListIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";
import { useEffect, useRef } from "react";

import TabRow, { tabRowItem } from "@/components/tab-row";
import { useNavPlaces } from "@/features/layout/hooks/use-nav-places";
import UnreadBadge from "@/features/notifications/components/unread-badge";
import useUnreadNotifications from "@/features/notifications/hooks/use-unread-notifications";

/**
 * The row on top of a page outside the chat: on a phone the button that opens the menu, and in a place with more than one page
 * (Library, Develop) the tabs between them. On a computer a page that stands alone has no row.
 */
const PageBar: FC<{ hasMenu?: boolean; hasTabs?: boolean }> = ({ hasMenu = true, hasTabs = true }) => {
    const { t } = useLingui();
    const { isMobileOpen, setState } = useSidebar("left");
    const { badge, label } = useUnreadNotifications();
    const place = useNavPlaces().find((candidate) => candidate.currentPage);
    const currentPage = place?.currentPage;
    const pages = hasTabs && place && place.pages.length > 1 ? place.pages : [];
    const currentTab = useRef<HTMLLIElement>(null);
    const currentTo = currentPage?.to;

    // On a narrow phone, or with long names, the row scrolls: the open page's tab is the one to see.
    useEffect(() => {
        currentTab.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }, [currentTo]);

    if (!hasMenu && pages.length === 0) {
        return null;
    }

    return (
        <div
            className={cn(
                "border-border flex h-12 shrink-0 items-center gap-1 border-b px-1 pointer-coarse:h-14 md:px-6",
                pages.length === 0 && "md:hidden",
                !hasMenu && "px-4",
            )}
            data-chrome=""
        >
            {hasMenu && (
                <Button
                    aria-expanded={isMobileOpen}
                    aria-haspopup="dialog"
                    aria-label={badge === undefined ? t`Open menu` : `${t`Open menu`}. ${label}`}
                    className="relative size-11 shrink-0 md:hidden"
                    data-menu-button=""
                    onClick={() => {
                        setState({ isMobileOpen: true });
                    }}
                    size="icon"
                    variant="ghost"
                >
                    <ListIcon aria-hidden="true" className="size-5" />
                    <UnreadBadge badge={badge} className="absolute end-0 top-1" />
                </Button>
            )}
            {place && pages.length > 0 && (
                <nav aria-label={t(place.label)} className="min-w-0">
                    <TabRow>
                        {pages.map((page) => {
                            const isCurrent = page === currentPage;

                            return (
                                <li key={page.to} ref={isCurrent ? currentTab : undefined}>
                                    <Link aria-current={isCurrent ? "page" : undefined} className={tabRowItem(isCurrent)} to={page.to}>
                                        {t(page.label)}
                                    </Link>
                                </li>
                            );
                        })}
                    </TabRow>
                </nav>
            )}
        </div>
    );
};

export default PageBar;
