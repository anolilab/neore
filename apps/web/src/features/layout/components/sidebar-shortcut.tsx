"use client";

import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { Avatar, AvatarFallback, AvatarImage } from "@neore/ui/components/avatar";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@neore/ui/components/hover-card";
import { Tooltip, TooltipContent, TooltipTrigger } from "@neore/ui/components/tooltip";
import cn from "@neore/ui/utils/cn";
import { Link, useLocation } from "@tanstack/react-router";
import {
    Cog,
    File,
    FileText,
    FlaskConical,
    GitPullRequest,
    HelpCircle,
    House,
    Keyboard,
    ListChecks,
    MessageSquare,
    NotebookText,
    ShieldCheck,
    Sparkles,
    UserRound,
    Workflow,
    Zap,
} from "lucide-react";
import type { ComponentType, FC, ReactNode } from "react";
import { useEffect, useMemo, useRef, useState } from "react";

import Neore from "@/assets/logo/neore.svg?react";
import { preloadSettingsTabs } from "@/components/settings/settings-modal";
import { useIsAdmin } from "@/features/admin/hooks/use-admin";
import { useSession } from "@/features/auth/hooks/session-user-management";
import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import useChangelog from "@/features/changelog/hooks/use-changelog";
import useChangelogStore from "@/features/changelog/stores/changelog-store";
import UsageCard from "@/features/chat/sidebar/usage-card";
import { useThreadListUIStore } from "@/features/chat/thread-list/stores/thread-list-ui-store";
import NavUser from "@/features/layout/components/nav-user";
import { RAIL_NAV_ITEM, RAIL_NAV_NAME } from "@/features/layout/components/rail-nav-item";
import { useModalState, useUserPreferences } from "@/features/layout/hooks/use-ui-state";
import NotificationBell from "@/features/notifications/components/notification-bell";
import useAfterFirstPaint from "@/hooks/use-after-first-paint";
import { useFeatureFlagReader } from "@/lib/analytics/posthog-client";

// ---------------------------------------------------------------------------
// Static nav configuration — add / remove / reorder entries here only.
// `to` may be overridden at runtime (see `useChatLink`).
// `requiresAuth`: link is hidden for anonymous/guest users.
// ---------------------------------------------------------------------------
type NavLinkDef = {
    /** PostHog feature flag that must be enabled to show this link. */
    featureFlag?: string;
    icon: ComponentType<{ className?: string; strokeWidth?: number }>;
    matcher: (pathname: string) => boolean;
    /** Hide this link for anonymous / guest users. */
    requiresAuth?: boolean;
    /** The link's visible text and its one accessible name (the rail's name under the icon, the phone sheet's row), and its tooltip. */
    shortLabelKey: MessageDescriptor;
    to: string;
    /** Replace `to` with the user's last-opened chat URL at runtime. */
    useChatLink?: boolean;
};

export const NAV_LINK_DEFS: NavLinkDef[] = [
    {
        icon: House,
        shortLabelKey: msg`Home`,
        matcher: (p) => p === "/dashboard" || p === "/dashboard/",
        requiresAuth: true,
        to: "/dashboard",
    },
    {
        icon: MessageSquare,
        shortLabelKey: msg`Chat`,
        matcher: (p) => p.startsWith("/chat"),
        to: "/chat",
        useChatLink: true,
    },
    {
        icon: FileText,
        shortLabelKey: msg`Prompts`,
        matcher: (p) => p.startsWith("/prompts"),
        to: "/prompts",
    },
    {
        icon: Zap,
        shortLabelKey: msg`Skills`,
        matcher: (p) => p.startsWith("/skills"),
        to: "/skills",
    },
    {
        icon: ListChecks,
        shortLabelKey: msg`Tasks`,
        matcher: (p) => p.startsWith("/tasks"),
        requiresAuth: true,
        to: "/tasks",
    },
    {
        icon: FlaskConical,
        shortLabelKey: msg`Evals`,
        matcher: (p) => p.startsWith("/evals"),
        requiresAuth: true,
        to: "/evals",
    },
    {
        icon: GitPullRequest,
        shortLabelKey: msg`Develop`,
        matcher: (p) => p.startsWith("/develop"),
        requiresAuth: true,
        to: "/develop",
    },
    {
        icon: NotebookText,
        shortLabelKey: msg`Pages`,
        matcher: (p) => p.startsWith("/pages"),
        requiresAuth: true,
        to: "/pages",
    },
    {
        featureFlag: "workflow",
        icon: Workflow,
        shortLabelKey: msg`Workflows`,
        matcher: (p) => p.startsWith("/workflow"),
        to: "/workflow",
    },
    {
        icon: File,
        shortLabelKey: msg`Vault`,
        matcher: (p) => p.startsWith("/vault"),
        requiresAuth: true,
        to: "/vault",
    },
];

/** The nav entries a signed-in or guest user may see, with the chat entry pointing at their last chat. */
export const useNavLinks = () => {
    const { isAnonymous } = useIsAnonymous();
    const userSettings = useUserSettings();
    const isFlagEnabled = useFeatureFlagReader();
    const chatLink = userSettings?.data?.lastChatId ? `/chat/${userSettings.data.lastChatId}` : "/chat";

    return useMemo(
        () =>
            NAV_LINK_DEFS.filter((def) => {
                if (def.requiresAuth && isAnonymous) {
                    return false;
                }

                if (def.featureFlag && !isFlagEnabled(def.featureFlag)) {
                    return false;
                }

                return true;
            }).map((def) => {
                return {
                    ...def,
                    to: def.useChatLink ? chatLink : def.to,
                };
            }),
        [isAnonymous, chatLink, isFlagEnabled],
    );
};

// ---------------------------------------------------------------------------

const RAIL_ITEM = "group relative flex size-10 shrink-0 items-center justify-center rounded-[10px] transition-colors duration-150";
const RAIL_ITEM_IDLE = "text-muted-foreground hover:bg-surface-row-hover hover:text-foreground";
const RAIL_ITEM_CURRENT = "bg-surface-row-active surface-hairline [--hairline-color:var(--surface-edge)] text-foreground";

/**
 * The rail's one spacing system, all on the 4px grid: every control is a `size-10` square in one centred column, 4px (`gap-1`) apart
 * inside a cluster, and the clusters are 16px (`h-4`) apart with a hairline centred in the gap (8px on a window under 700px high).
 */
const CLUSTER = "flex flex-col items-center gap-1";

/**
 * The rail's middle cluster. On a window too short for every link it scrolls, and says so: a thin scrollbar sits in the rail's own
 * edge (it bleeds into the rail's side padding, and the links stay centred in the column), and the edge that has more behind it fades. The fade and the scrollbar are there only
 * while something is clipped.
 */
const RailScroller: FC<{ children: ReactNode }> = ({ children }) => {
    const reference = useRef<HTMLDivElement>(null);
    const [edges, setEdges] = useState({ above: false, below: false });

    useEffect(() => {
        const element = reference.current;

        if (!element) {
            return undefined;
        }

        // The observer reports once as it starts, and again whenever the box or what it holds changes size.
        const measure = () => {
            const above = element.scrollTop > 1;
            const below = element.scrollTop + element.clientHeight < element.scrollHeight - 1;

            setEdges((previous) => (previous.above === above && previous.below === below ? previous : { above, below }));
        };
        const observer = new ResizeObserver(measure);

        observer.observe(element);

        for (const child of element.children) {
            observer.observe(child);
        }

        element.addEventListener("scroll", measure, { passive: true });

        return () => {
            observer.disconnect();
            element.removeEventListener("scroll", measure);
        };
    }, []);

    const isScrolling = edges.above || edges.below;
    let fade = "";

    if (edges.above && edges.below) {
        fade = "[mask-image:linear-gradient(to_bottom,transparent,#000_1.25rem,#000_calc(100%-1.25rem),transparent)]";
    } else if (edges.below) {
        fade = "[mask-image:linear-gradient(to_bottom,#000_calc(100%-1.25rem),transparent)]";
    } else if (edges.above) {
        fade = "[mask-image:linear-gradient(to_bottom,transparent,#000_1.25rem)]";
    }

    return (
        <div
            className={cn(
                CLUSTER,
                "-mx-2 min-h-0 w-[calc(100%+1rem)] overflow-y-auto overscroll-y-contain rail-names:mx-0 rail-names:w-full",
                // Scrolling: a thin bar with a gutter on both edges, so the 40px links stay on the rail's centre line whatever width the
                // platform draws the bar at. Not scrolling: no bar at all.
                isScrolling ? "[scrollbar-gutter:stable_both-edges] [scrollbar-width:thin]" : "[scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
                fade,
            )}
            data-rail-scroller=""
            ref={reference}
        >
            {children}
        </div>
    );
};

const ClusterDivider: FC = () => (
    <div aria-hidden="true" className="flex h-4 w-full shrink-0 items-center justify-center [@media(max-height:700px)]:h-2">
        <div className="bg-border h-px w-6" />
    </div>
);

interface SidebarShortcutProps {
    /**
     * The chat shell's top cluster (the sidebar toggle and New Thread), which sits under the window's top bar. Given, the rail starts
     * under that bar, has no logo of its own (the bar carries it) and fills the height left. Absent, the rail is the full-height
     * launcher of the pages that have no bar, with the logo first. The slot is passed in, not built here: the rail also mounts on
     * pages with no sidebar provider.
     */
    top?: ReactNode;

    /**
     * When true, clicking the user avatar opens the full user dropdown menu
     * (same as NavUser in the full sidebar footer). Use this when there is no
     * collapsible sidebar panel — e.g. vault, workflow, prompts, skills pages.
     *
     * When false (default), the avatar is rendered as a static display; the
     * full sidebar panel is expected to contain a NavUser footer instead.
     */
    userDropdown?: boolean;
}

const SidebarShortcut: FC<SidebarShortcutProps> = ({ top, userDropdown = false }) => {
    const helpTriggerRef = useRef<HTMLButtonElement>(null);
    const location = useLocation();
    const isAdminActive = location.pathname.startsWith("/admin");
    const { t } = useLingui();
    const { isAnonymous } = useIsAnonymous();
    const { hidePersonalInfo } = useUserPreferences();
    const { authClient } = useAuth();
    const { data: sessionData } = useSession(authClient);
    const user = sessionData?.user;

    const { isOpen: isSettingsOpen, open: openSettingsModal } = useModalState("settings");
    // The admin link is not something first paint has to draw.
    const afterFirstPaint = useAfterFirstPaint();
    const { data: adminStatus } = useIsAdmin({ enabled: afterFirstPaint });
    const isAdmin = adminStatus?.isAdmin ?? false;
    const { unreadCount } = useChangelog();
    const openChangelogPanel = useChangelogStore((s) => s.open);

    const navLinks = useNavLinks();

    const avatarElement = (
        <Avatar className={cn("size-8", hidePersonalInfo && "blur-sm")}>
            {user?.image && <AvatarImage alt={user?.name || t`User`} src={user.image} />}
            <AvatarFallback name={user?.name || user?.email || undefined} />
        </Avatar>
    );

    const userTrigger = userDropdown ? (
        <NavUser
            trigger={
                <button aria-label={t`Open user menu`} className={cn(RAIL_ITEM, RAIL_ITEM_IDLE)} type="button">
                    {avatarElement}
                </button>
            }
        />
    ) : (
        <div className="flex size-10 items-center justify-center">{avatarElement}</div>
    );

    return (
        <div className={cn("z-20 hidden w-(--rail-width) shrink-0 md:block", top ? "h-full pb-(--shell-gap)" : "h-dvh")} id="sidebar-shortcut">
            {/* Under the bar the rail is a surface of its own: the panel's corners on its outer edge and the panel's gap below it, told
                from the page by its tint alone. Elsewhere it is the full-height launcher with its hairline edge. */}
            <div
                className={cn(
                    "bg-surface-rail text-foreground flex h-full flex-col items-center px-2 pb-2 rail-names:px-1",
                    top ? "rounded-e-(--shell-panel-radius) dark:bg-surface-panel" : "shadow-[inset_-1px_0_0_var(--surface-edge)]",
                )}
            >
                {/* The top cluster. Its first row is the panel header's height, so the first control sits on the header's line;
                    the 1px is the panel's own border. */}
                <div className={cn(CLUSTER, "shrink-0", top ? "pt-px" : "pt-2")}>
                    {top ?? (
                        <div className="flex h-10 items-center">
                            <Neore
                                className="fill-foreground size-7 opacity-90 transition-opacity hover:opacity-70"
                                title={t`Neore - AI Text & Video & Audio & Image & Documents Generation Platform`}
                            />
                        </div>
                    )}
                </div>

                <ClusterDivider />

                {/* The middle cluster scrolls on a short window, so the bottom one never lands on it. */}
                <RailScroller>
                    <UsageCard className="mb-1" />

                    {navLinks.map(({ icon: Icon, matcher, shortLabelKey, to }) => {
                        const isActive = matcher(location.pathname);
                        const name = t(shortLabelKey);

                        return (
                            <Tooltip key={to}>
                                <TooltipTrigger
                                    render={
                                        <Link
                                            aria-current={isActive ? "page" : undefined}
                                            className={cn(RAIL_ITEM, RAIL_NAV_ITEM, isActive ? RAIL_ITEM_CURRENT : RAIL_ITEM_IDLE)}
                                            to={to}
                                        >
                                            <Icon aria-hidden="true" className="size-5 shrink-0" strokeWidth={1.5} />
                                            <span className={RAIL_NAV_NAME}>{name}</span>
                                        </Link>
                                    }
                                />
                                <TooltipContent side="right">{name}</TooltipContent>
                            </Tooltip>
                        );
                    })}
                </RailScroller>

                <div className="min-h-0 flex-1" />

                <ClusterDivider />

                <div className={cn(CLUSTER, "shrink-0")}>
                    {isAdmin && (
                        <Link
                            aria-current={isAdminActive ? "page" : undefined}
                            aria-label={t`Admin`}
                            className={cn(RAIL_ITEM, isAdminActive ? RAIL_ITEM_CURRENT : RAIL_ITEM_IDLE)}
                            to="/admin"
                        >
                            <ShieldCheck className="size-5" strokeWidth={1.5} />
                        </Link>
                    )}
                    {!isAnonymous && <NotificationBell />}
                    <button
                        aria-label={t`Open Settings`}
                        className={cn(RAIL_ITEM, isSettingsOpen ? RAIL_ITEM_CURRENT : RAIL_ITEM_IDLE)}
                        onClick={(e) => {
                            e.currentTarget.blur();
                            openSettingsModal();
                        }}
                        onMouseEnter={preloadSettingsTabs}
                        type="button"
                    >
                        <Cog className="size-5" strokeWidth={1.5} />
                    </button>
                    <HoverCard>
                        <HoverCardTrigger className={cn(RAIL_ITEM, RAIL_ITEM_IDLE)} render={<button aria-label={t`Help`} ref={helpTriggerRef} type="button" />}>
                            <HelpCircle className="size-5" strokeWidth={1.5} />
                            {unreadCount > 0 && <span className="bg-destructive absolute top-1 right-1 flex size-2 rounded-full" />}
                        </HoverCardTrigger>
                        <HoverCardContent align="end" side="right" sideOffset={8}>
                            <p className="mb-2 text-xs font-medium opacity-60">{t`Updates`}</p>
                            <button
                                className="hover:bg-accent flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors"
                                onClick={openChangelogPanel}
                                type="button"
                            >
                                <Sparkles className="size-3.5 shrink-0 opacity-70" strokeWidth={1.5} />
                                <span className="flex-1 text-left">{t`What's New`}</span>
                                {unreadCount > 0 && (
                                    <span className="bg-destructive text-destructive-foreground flex size-4 items-center justify-center rounded-full text-[10px] font-semibold tabular-nums">
                                        {unreadCount > 9 ? "9+" : unreadCount}
                                    </span>
                                )}
                            </button>
                            <p className="mt-2 mb-2 text-xs font-medium opacity-60">{t`Help`}</p>
                            <button
                                className="hover:bg-accent flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors"
                                onClick={() => {
                                    // The card goes away while the sheet is open: focus its Help button first, so the sheet hands focus back there.
                                    helpTriggerRef.current?.focus();
                                    useThreadListUIStore.getState().setShowKeyboardHelp(true);
                                }}
                                type="button"
                            >
                                <Keyboard className="size-3.5 shrink-0 opacity-70" strokeWidth={1.5} />
                                <span className="flex-1 text-left">{t`Keyboard shortcuts`}</span>
                                <kbd className="surface-edge rounded px-1.5 py-px font-mono text-[10px] font-medium">?</kbd>
                            </button>
                        </HoverCardContent>
                    </HoverCard>

                    {isAnonymous ? (
                        <NavUser
                            trigger={
                                <button aria-label={t`Open user menu`} className={cn(RAIL_ITEM, RAIL_ITEM_IDLE)} type="button">
                                    <UserRound className="size-5" strokeWidth={1.5} />
                                </button>
                            }
                        />
                    ) : (
                        userTrigger
                    )}
                </div>
            </div>
        </div>
    );
};

export default SidebarShortcut;
