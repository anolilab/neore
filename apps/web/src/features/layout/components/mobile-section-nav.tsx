"use client";

import { useLingui } from "@lingui/react/macro";
import { useSidebar } from "@neore/ui/components/sidebar";
import cn from "@neore/ui/utils/cn";
import { CaretDownIcon, GearIcon, QuestionIcon, SquaresFourIcon } from "@phosphor-icons/react";
import { Link, useLocation } from "@tanstack/react-router";
import type { FC } from "react";
import { useId, useState } from "react";

import useChangelog from "@/features/changelog/hooks/use-changelog";
import useChangelogStore from "@/features/changelog/stores/changelog-store";
import { useNavLinks } from "@/features/layout/components/sidebar-shortcut";
import { useModalState } from "@/features/layout/hooks/use-ui-state";

const ROW =
    "flex min-h-11 w-full items-center gap-3 rounded-md px-3 text-sm transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden";

/**
 * Section navigation for phones, where the icon rail is hidden. Mirrors the rail's entries. They sit behind one row (a disclosure
 * that names the current section), so the thread list below is on the screen without scrolling past eleven rows. Every destination
 * stays a link or a button in the page's order once the row is open, reachable by keyboard and by a screen reader.
 */
const MobileSectionNav: FC = () => {
    const { t } = useLingui();
    const location = useLocation();
    const navLinks = useNavLinks();
    const { setState } = useSidebar("left");
    const closeSheet = () => setState({ isMobileOpen: false });
    const { open: openSettings } = useModalState("settings");
    const { unreadCount } = useChangelog();
    const openChangelogPanel = useChangelogStore((s) => s.open);
    const [isOpen, setIsOpen] = useState(false);
    const listId = useId();
    const current = navLinks.find(({ matcher }) => matcher(location.pathname));

    return (
        <nav aria-label={t`Sections`} className="border-sidebar-border border-b px-2 pb-2">
            <button
                aria-controls={isOpen ? listId : undefined}
                aria-expanded={isOpen}
                className={cn(ROW, "hover:bg-sidebar-accent/50")}
                onClick={() => {
                    setIsOpen((previous) => !previous);
                }}
                type="button"
            >
                <SquaresFourIcon aria-hidden="true" className="size-5 shrink-0" />
                <span>{t`Sections`}</span>
                <span className="text-muted-foreground ms-auto truncate">{current ? t(current.shortLabelKey) : ""}</span>
                <CaretDownIcon aria-hidden="true" className={cn("text-muted-foreground size-4 shrink-0", isOpen && "rotate-180")} />
            </button>
            {isOpen && (
                <ul className="flex flex-col gap-0.5" id={listId}>
                    {navLinks.map(({ icon: Icon, matcher, shortLabelKey, to }) => {
                        const isActive = matcher(location.pathname);

                        return (
                            <li key={to}>
                                <Link
                                    aria-current={isActive ? "page" : undefined}
                                    className={cn(ROW, isActive ? "bg-sidebar-accent text-sidebar-accent-foreground" : "hover:bg-sidebar-accent/50")}
                                    onClick={closeSheet}
                                    to={to}
                                >
                                    <Icon aria-hidden="true" className="size-5 shrink-0" weight={isActive ? "fill" : "regular"} />
                                    <span>{t(shortLabelKey)}</span>
                                </Link>
                            </li>
                        );
                    })}
                    <li>
                        <button
                            className={cn(ROW, "hover:bg-sidebar-accent/50")}
                            onClick={() => {
                                closeSheet();
                                openSettings();
                            }}
                            type="button"
                        >
                            <GearIcon aria-hidden="true" className="size-5 shrink-0" />
                            <span>{t`Settings`}</span>
                        </button>
                    </li>
                    <li>
                        <button
                            className={cn(ROW, "hover:bg-sidebar-accent/50")}
                            onClick={() => {
                                closeSheet();
                                openChangelogPanel();
                            }}
                            type="button"
                        >
                            <QuestionIcon aria-hidden="true" className="size-5 shrink-0" />
                            <span>{t`Help`}</span>
                            {unreadCount > 0 && <span aria-hidden="true" className="bg-destructive ml-auto size-2 rounded-full" />}
                        </button>
                    </li>
                </ul>
            )}
        </nav>
    );
};

export default MobileSectionNav;
