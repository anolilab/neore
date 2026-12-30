import { SidebarGroup, SidebarGroupLabel, SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "@neore/ui/components/sidebar";
import cn from "@neore/ui/utils/cn";
import type { Icon } from "@phosphor-icons/react";
import { Link, useRouter } from "@tanstack/react-router";

import type { FileRouteTypes } from "@/routeTree.gen";

const colorModeClasses = {
    dark: {
        button: "text-white/80 hover:text-white hover:bg-white/10 data-[state=open]:bg-white/10",
        buttonActive: "bg-white/20 text-white",
        group: "group-data-[collapsible=icon]:hidden",
        icon: "text-white/70",
        iconActive: "text-white",
        label: "text-white/90",
    },
    // On the app's canvas, in either theme: rows like the thread list's, the current page lifted as a raised row.
    light: {
        button: "h-9 rounded-[10px] text-muted-foreground hover:bg-surface-row-hover hover:text-foreground",
        buttonActive: "bg-surface-row-active text-foreground surface-edge",
        group: "group-data-[collapsible=icon]:hidden",
        icon: "text-muted-foreground",
        iconActive: "text-foreground",
        label: "self-stretch font-mono text-xs text-muted-foreground",
    },
};

export interface NavItem {
    icon: Icon;
    name: string;
    url: string;
}

export type ColorMode = "light" | "dark";

const NavItems = ({
    classes: classNames,
    colorMode = "light",
    items,
    label,
}: {
    classes?: { button?: string; buttonActive?: string; group?: string; icon?: string; iconActive?: string; label?: string };
    colorMode?: ColorMode;
    items: NavItem[];
    label: string;
}) => {
    const classes = colorModeClasses[colorMode];
    const router = useRouter();

    /** The page's code, ahead of the click. */
    const preload = (url: string) => {
        // `url` comes from the runtime `NavItem` list, so it has to be narrowed to the generated route-path union before the router will accept it.
        router.preloadRoute({ to: url as FileRouteTypes["to"] }).catch(() => {
            // The click loads it again, and shows the failure.
        });
    };

    return (
        <SidebarGroup className={cn(classes.group, classNames?.group)}>
            <SidebarGroupLabel className={cn(classes.label, classNames?.label)}>{label}</SidebarGroupLabel>
            <SidebarMenu>
                {items.map((item) => (
                    <SidebarMenuItem key={item.name}>
                        <SidebarMenuButton
                            className={cn(classes.button, classNames?.button)}
                            name={item.name}
                            onMouseEnter={() => preload(item.url)}
                            render={
                                <Link
                                    activeOptions={{ exact: true }}
                                    activeProps={{
                                        className: cn(classes.buttonActive, classNames?.buttonActive),
                                    }}
                                    to={item.url}
                                >
                                    {({ isActive }) => (
                                        <>
                                            <item.icon className={cn(isActive ? classes.iconActive : classes.icon, classNames?.icon)} />
                                            <span>{item.name}</span>
                                        </>
                                    )}
                                </Link>
                            }
                        />
                    </SidebarMenuItem>
                ))}
            </SidebarMenu>
        </SidebarGroup>
    );
};

export default NavItems;
