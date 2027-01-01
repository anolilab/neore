import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { Authenticated } from "@lunora/react";
import { api } from "@neore/backend/api";
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from "@neore/ui/components/breadcrumb";
import { ScrollArea } from "@neore/ui/components/scroll-area";
import { SidebarInset, SidebarTrigger } from "@neore/ui/components/sidebar";
import ModeToggle from "@neore/ui/components/theme-toggle";
import { ChatCircleIcon, ChatCircleTextIcon, ClipboardTextIcon, LayoutIcon, ShieldWarningIcon, TrashIcon, UsersIcon } from "@phosphor-icons/react";
import { createFileRoute, Outlet, redirect, useLocation } from "@tanstack/react-router";
import { Fragment } from "react";

import AppSidebar from "@/features/layout/components/app-sidebar";
import DashboardSidebarProvider from "@/features/layout/components/dashboard-sidebar-provider";
import NavItems from "@/features/layout/components/nav-items";
import SiteHeader from "@/features/layout/components/site-header";
import { settingsLocation } from "@/features/settings/lib/settings-link";
import { requireSession } from "@/lib/auth/route-guard";

/** Descriptors, not strings: module scope — the component translates them (`i18n._`). */
const ADMIN_NAV_ITEMS: { icon: typeof LayoutIcon; name: MessageDescriptor; url: string }[] = [
    {
        icon: LayoutIcon,
        name: msg`Dashboard`,
        url: "/admin",
    },
    {
        icon: UsersIcon,
        name: msg`Users`,
        url: "/admin/users",
    },
    {
        icon: ClipboardTextIcon,
        name: msg`Audit Log`,
        url: "/admin/audit-log",
    },
    {
        icon: ChatCircleTextIcon,
        name: msg`Feedback`,
        url: "/admin/feedback",
    },
    {
        icon: ShieldWarningIcon,
        name: msg`NSFW Review`,
        url: "/admin/nsfw-review",
    },
    {
        icon: TrashIcon,
        name: msg`Cleanup`,
        url: "/admin/cleanup",
    },
];

/** Breadcrumb names of the admin path segments; any other segment is shown capitalised, as it is. */
const ADMIN_SEGMENT_NAMES: Record<string, MessageDescriptor> = {
    admin: msg`Admin`,
    "audit-log": msg`Audit Log`,
    cleanup: msg`Cleanup`,
    feedback: msg`Feedback`,
    gateway: msg`Gateway`,
    keys: msg`API Keys`,
    "nsfw-review": msg`NSFW Review`,
    users: msg`Users`,
};

const sidebarHeader = (
    <div className="flex items-center gap-2.5 px-2 py-1">
        <div className="surface-well text-foreground flex aspect-square size-8 items-center justify-center rounded-lg">
            <ChatCircleIcon aria-hidden="true" className="size-4" />
        </div>
        <div className="grid flex-1 text-left text-sm leading-tight">
            <span className="truncate font-medium">
                <Trans>AI Chat</Trans>
            </span>
            <span className="text-muted-foreground truncate font-mono text-xs">
                <Trans>Admin</Trans>
            </span>
        </div>
    </div>
);

/**
 * The rows look like the settings modal's navigation: flat, the open page in a soft well (a pressed-in fill in light, a
 * lifted row in dark), no edge or shadow.
 */
const NAV_CLASSES = {
    button: "h-8 gap-2.5 rounded-lg px-2 text-sm",
    buttonActive: "bg-surface-well dark:bg-surface-row-active text-foreground shadow-none!",
    group: "px-2",
};

const RouteComponent = () => {
    const { i18n, t } = useLingui();
    const adminNavItems = ADMIN_NAV_ITEMS.map((item) => {
        return { ...item, name: i18n._(item.name) };
    });
    const sidebarContent = <NavItems classes={NAV_CLASSES} items={adminNavItems} label={i18n._(msg`Admin`)} />;
    const location = useLocation();
    const { pathname } = location;

    const pathSegments = pathname.split("/").filter(Boolean);

    const breadcrumbItems = pathSegments.map((segment, index) => {
        const href = `/${pathSegments.slice(0, index + 1).join("/")}`;

        return {
            href,
            isLast: index === pathSegments.length - 1,
            label: Object.hasOwn(ADMIN_SEGMENT_NAMES, segment)
                ? i18n._(ADMIN_SEGMENT_NAMES[segment] as MessageDescriptor)
                : segment.charAt(0).toUpperCase() + segment.slice(1),
        };
    });

    return (
        <Authenticated>
            <DashboardSidebarProvider
                sidebarNames={["left", "right"]}
                style={
                    {
                        "--header-height": "calc(var(--spacing) * 8.5)",
                        "--sidebar-width": "calc(var(--spacing) * 66)",
                    } as React.CSSProperties
                }
            >
                {/* The inset's margins sit inside the viewport height; clip them so the page does not scroll. */}
                <div className="flex h-dvh w-full overflow-hidden">
                    <AppSidebar content={sidebarContent} header={sidebarHeader} railLabel={t`Toggle admin menu`} />
                    <SidebarInset className="bg-surface-main">
                        <SiteHeader
                            themeToggle={<ModeToggle className="text-foreground" />}
                            trigger={<SidebarTrigger className="ml-2" label={t`Toggle admin menu`} name="left" />}
                        >
                            <Breadcrumb>
                                <BreadcrumbList className="gap-1 text-sm">
                                    {breadcrumbItems.map((item, index) => (
                                        <Fragment key={item.href}>
                                            <BreadcrumbItem>
                                                {item.isLast ? (
                                                    <BreadcrumbPage className="font-medium">{item.label}</BreadcrumbPage>
                                                ) : (
                                                    <BreadcrumbLink href={item.href}>{item.label}</BreadcrumbLink>
                                                )}
                                            </BreadcrumbItem>
                                            {index < breadcrumbItems.length - 1 && (
                                                <BreadcrumbSeparator className="text-muted-foreground/60 mx-0.5 [&>svg]:size-3" />
                                            )}
                                        </Fragment>
                                    ))}
                                </BreadcrumbList>
                            </Breadcrumb>
                        </SiteHeader>

                        <ScrollArea className="h-full w-full overflow-hidden p-4">
                            <Outlet />
                        </ScrollArea>
                    </SidebarInset>
                </div>
            </DashboardSidebarProvider>
        </Authenticated>
    );
};

export const Route = createFileRoute("/admin")({
    beforeLoad: async ({ context, location }) => {
        requireSession(context, location);

        // A failed check throws and is not turned into a redirect: it says nothing about the
        // user's role, and an admin sent to the account page during an outage would be wrong.
        const result = await context.lunoraClient.query(api.auth.admin.isCurrentUserAdmin, {});

        if (!result?.isAdmin) {
            throw redirect(settingsLocation("auth-account"));
        }
    },
    component: RouteComponent,
});
