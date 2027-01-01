"use client";

import { useLingui } from "@lingui/react/macro";
import { useSidebar } from "@neore/ui/components/sidebar";
import cn from "@neore/ui/utils/cn";
import { BellIcon, GearIcon, SparkleIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import useChangelog from "@/features/changelog/hooks/use-changelog";
import useChangelogStore from "@/features/changelog/stores/changelog-store";
import { useNavPlaces } from "@/features/layout/hooks/use-nav-places";
import { useModalState } from "@/features/layout/hooks/use-ui-state";
import UnreadBadge from "@/features/notifications/components/unread-badge";
import useUnreadNotifications from "@/features/notifications/hooks/use-unread-notifications";
import useNotificationSheetStore from "@/features/notifications/stores/notification-sheet-store";

const TILE =
    "flex h-14 w-full flex-col items-center justify-center gap-1 rounded-[10px] px-1 text-xs font-medium transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden";
const TILE_IDLE = "text-muted-foreground hover:bg-surface-row-hover hover:text-foreground";
const ROW =
    "text-muted-foreground hover:bg-surface-row-hover hover:text-foreground focus-visible:ring-ring flex h-11 w-full items-center gap-2 rounded-[10px] px-3 text-sm transition-colors duration-150 focus-visible:ring-2 focus-visible:outline-hidden";
const NAME = "w-full truncate text-center";

/**
 * The app's places on a phone, where the rail is hidden: the same ones in the same order as tiles on top of the menu, then Settings, the
 * notifications and what is new.
 */
const MobilePlaces: FC = () => {
    const { t } = useLingui();
    const places = useNavPlaces();
    const { setState } = useSidebar("left");
    const closeMenu = () => setState({ isMobileOpen: false });
    const { open: openSettings } = useModalState("settings");
    const { unreadCount } = useChangelog();
    const { isAnonymous } = useIsAnonymous();
    const { badge, label: notificationsLabel } = useUnreadNotifications();
    const openNotifications = useNotificationSheetStore((state) => state.open);
    const openChangelogPanel = useChangelogStore((state) => state.open);

    return (
        <nav aria-label={t`Places`} className="px-3 pb-2">
            <ul className="grid grid-cols-3 gap-1">
                {places.map(({ icon: Icon, id, currentPage, label, to }) => (
                    <li key={id}>
                        {/* Closes the menu here as well: the place that is open already changes no address. */}
                        <Link
                            aria-current={currentPage ? "page" : undefined}
                            className={cn(TILE, currentPage ? "bg-surface-row-active surface-edge text-foreground" : TILE_IDLE)}
                            onClick={closeMenu}
                            to={to}
                        >
                            <Icon aria-hidden="true" className="size-5 shrink-0" weight={currentPage ? "fill" : "regular"} />
                            <span className={NAME}>{t(label)}</span>
                        </Link>
                    </li>
                ))}
                <li>
                    <button
                        className={cn(TILE, TILE_IDLE)}
                        onClick={() => {
                            closeMenu();
                            openSettings();
                        }}
                        type="button"
                    >
                        <GearIcon aria-hidden="true" className="size-5 shrink-0" />
                        <span className={NAME}>{t`Settings`}</span>
                    </button>
                </li>
            </ul>
            {!isAnonymous && (
                <button
                    aria-label={notificationsLabel}
                    className={cn(ROW, "mt-1")}
                    onClick={() => {
                        closeMenu();
                        openNotifications();
                    }}
                    type="button"
                >
                    <BellIcon aria-hidden="true" className="size-4 shrink-0" />
                    {t`Notifications`}
                    <UnreadBadge badge={badge} className="ms-auto" />
                </button>
            )}
            <button
                className={cn(ROW, isAnonymous && "mt-1")}
                onClick={() => {
                    closeMenu();
                    openChangelogPanel();
                }}
                type="button"
            >
                <SparkleIcon aria-hidden="true" className="size-4 shrink-0" />
                {t`What's New`}
                {unreadCount > 0 && <span aria-hidden="true" className="bg-destructive ms-auto size-2 rounded-full" />}
            </button>
        </nav>
    );
};

export default MobilePlaces;
