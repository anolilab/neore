import { useLingui } from "@lingui/react/macro";
import cn from "@neore/ui/utils/cn";
import { ChatCircleIcon, CodeIcon } from "@phosphor-icons/react";
import { Link, useLocation, useRouter } from "@tanstack/react-router";
import type { FC } from "react";
import { useEffect } from "react";

import { useCodeModeEnabled } from "@/features/code/hooks/use-code-mode-enabled";
import type { WorkspaceMode } from "@/features/layout/lib/workspace-memory";
import { rememberWorkspaceRoute, workspaceOf, workspaceTarget } from "@/features/layout/lib/workspace-memory";

const ITEM =
    "inline-flex h-[26px] items-center gap-1.5 rounded-[7px] border border-transparent px-2.5 text-[12.5px] font-medium whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ring/50";

const ROOT_LINKS = { chat: "/chat", code: "/code" } as const satisfies Record<WorkspaceMode, string>;

// Reading the `sessionStorage` getter itself throws when the browser blocks storage.
const store = (): Storage | undefined => {
    try {
        return typeof sessionStorage === "undefined" ? undefined : sessionStorage;
    } catch {
        return undefined;
    }
};

/** Chat | Code: route navigation, so two links with `aria-current`, not a tablist. Makes no backend query. */
const WorkspaceSwitch: FC = () => {
    const { t } = useLingui();
    const enabled = useCodeModeEnabled();
    const router = useRouter();
    const { pathname } = useLocation();
    const active = workspaceOf(pathname);

    useEffect(() => {
        const sessionStore = store();

        if (sessionStore) {
            rememberWorkspaceRoute(sessionStore, pathname);
        }
    }, [pathname]);

    if (enabled !== true) {
        return null;
    }

    const items = [
        { icon: ChatCircleIcon, label: t`Chat`, mode: "chat" as const },
        { icon: CodeIcon, label: t`Code`, mode: "code" as const },
    ];

    return (
        <nav aria-label={t`Workspace`} className="bg-surface-well text-muted-foreground inline-flex items-center gap-0.5 rounded-[9px] p-0.5">
            {items.map(({ icon: Icon, label, mode }) => {
                const isActive = active === mode;

                return (
                    <Link
                        aria-current={isActive ? "page" : undefined}
                        className={cn(ITEM, isActive ? "bg-surface-row-active border-surface-edge text-foreground" : "hover:text-foreground")}
                        key={mode}
                        // Server and first client render both link to the root; the remembered page is read on click.
                        onClick={(event) => {
                            const target = workspaceTarget(store(), mode);

                            if (
                                target === ROOT_LINKS[mode] ||
                                event.defaultPrevented ||
                                event.button !== 0 ||
                                event.metaKey ||
                                event.ctrlKey ||
                                event.shiftKey ||
                                event.altKey
                            ) {
                                return;
                            }

                            event.preventDefault();
                            router.history.push(target);
                        }}
                        to={ROOT_LINKS[mode]}
                    >
                        <Icon aria-hidden="true" className="size-3.5" />
                        {label}
                    </Link>
                );
            })}
        </nav>
    );
};

export default WorkspaceSwitch;
