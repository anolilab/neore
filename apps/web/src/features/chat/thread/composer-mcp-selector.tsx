"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { projectChoiceKeepsServer, sharedServerKeys } from "@neore/backend/projects/tool-choice-rules";
import { Avatar, AvatarFallback, AvatarGroup, AvatarGroupCount, AvatarImage } from "@neore/ui/components/avatar";
import { Button } from "@neore/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@neore/ui/components/responsive-dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@neore/ui/components/tooltip";
import MCPIcon from "@neore/ui/icons/mcp";
import { CheckIcon } from "@phosphor-icons/react";
import { skipToken, useQuery } from "@tanstack/react-query";
import { clsx } from "clsx";
import type { FC } from "react";

import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { useChatThread } from "@/features/chat/core/context/chat-context";
import { selectPendingSettings, useModelStore } from "@/features/chat/core/stores/model-store";
import { getServerFaviconUrl, getServerInitials } from "@/features/chat/core/utils/mcp";
import { newChatTemporaryFields } from "@/features/chat/core/utils/new-chat-temporary";
import { useCRPC } from "@/lib/lunora/crpc";

import useThreadConnectorOff from "./use-thread-connector-off";

interface MCPServer {
    enabled: boolean;
    icon?: string;
    name: string;
    protocol: "sse" | "http";
    url: string;
}

/** Max avatars shown in the trigger before collapsing to "+N" */
const MAX_VISIBLE_AVATARS = 3;

const ComposerMCPSelector: FC<{ disabled?: boolean }> = ({ disabled }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { data: aiPreferences } = useQuery(crpc.auth.functions.getAIUserPreferences.queryOptions({}));

    const mcpServerNames = useModelStore((state) => state.mcpServerNames);
    const setMCPServerNames = useModelStore((state) => state.setMCPServerNames);

    // The project the chat is in, or the one a new chat's draft is for: the person's own choice of servers for it leaves out the rest
    // (the run applies it too, whatever this list shows). Unknown while it loads, or when it cannot be read: every server shows, and the
    // run still narrows.
    const { isNewThread, thread } = useChatThread();
    const pendingSettings = useModelStore(selectPendingSettings);
    const { data: userSettings } = useUserSettings();
    // A temporary new chat is filed in no project, so none narrows it (as `ComposerContext` offers none).
    const temporary = newChatTemporaryFields(pendingSettings, userSettings?.newChatsTemporary === true) !== undefined;
    const newChatProjectId = temporary ? undefined : pendingSettings?.projectId;
    const projectId = isNewThread ? newChatProjectId : thread?.projectId;
    const { data: projectChoice } = useQuery(
        crpc.projects.tool_choice.getProjectToolChoice.queryOptions(projectId ? { projectId: projectId as Id<"projects"> } : skipToken, { live: false }),
    );

    // The connected apps the owner turned off for this chat: the chat's own list on the server, which every later run follows.
    const connectorOff = useThreadConnectorOff({ withCatalog: true });
    const connectorRows = connectorOff.available ? connectorOff.connectors : [];

    const servers: MCPServer[] = (aiPreferences?.mcpServers ?? []) as MCPServer[];
    // A server sharing its address with another saved one is left out of a project's choice (the run does the same).
    const sharedKeys = sharedServerKeys(servers.map((s) => s.url));
    const enabledServers = servers.filter((s) => s.enabled && projectChoiceKeepsServer(projectChoice, { url: s.url }, sharedKeys));

    // Don't render if no MCP servers are configured and no connected app can be turned off for this chat
    if (enabledServers.length === 0 && connectorRows.length === 0) {
        return null;
    }

    // If nothing explicitly selected, all enabled servers are active
    const isAllSelected = mcpServerNames.length === 0;
    const selectedNames = new Set(mcpServerNames);
    // A server the owner turned off for this chat (from the card of a reply that could not use it) is left out by every run, whatever is picked here.
    const isServerOff = (name: string) => connectorOff.available && connectorOff.isOff(name, "server");
    const activeServers = enabledServers.filter((s) => (isAllSelected || selectedNames.has(s.name)) && !isServerOff(s.name));
    // A connected app is an MCP server its provider hosts, so the trigger counts the apps used in this chat with the saved servers.
    const usedConnectors = connectorRows.filter((connector) => !connectorOff.isOff(connector.slug));
    const activeItems = [
        ...activeServers.map((server) => {
            return { icon: server.icon || getServerFaviconUrl(server.url), key: `server:${server.name}`, name: server.name };
        }),
        ...usedConnectors.map((connector) => {
            return { icon: connector.icon, key: `connector:${connector.slug}`, name: connector.name };
        }),
    ];
    const activeCount = activeItems.length;
    const totalCount = enabledServers.length + connectorRows.length;
    const allActive = activeServers.length === enabledServers.length && usedConnectors.length === connectorRows.length;
    const overflowCount = activeCount - MAX_VISIBLE_AVATARS;

    const toggleServer = (name: string) => {
        if (isServerOff(name)) {
            // Back on for the chat, and picked again where the pick had left it out.
            connectorOff.setOff(name, false, "server");

            if (!isAllSelected && !mcpServerNames.includes(name)) {
                setMCPServerNames([...mcpServerNames, name]);
            }
        } else if (isAllSelected) {
            // Switching from "all" to specific: select everything except this one
            const remaining = enabledServers.flatMap((s) => (s.name === name ? [] : [s.name]));

            setMCPServerNames(remaining);
        } else if (mcpServerNames.includes(name)) {
            // Deselect this server
            const remaining = mcpServerNames.filter((n) => n !== name);

            // If nothing left, go back to "all" (empty array = all selected)
            if (remaining.length === 0) {
                setMCPServerNames([]);
            } else {
                setMCPServerNames(remaining);
            }
        } else {
            // Select this server
            const updated = [...mcpServerNames, name];

            // If every server shown is selected now, reset to empty (= all). A name saved for a server this project hides is not
            // counted: comparing the sizes would take it for one of the visible ones and activate the servers left unselected.
            if (enabledServers.every((server) => updated.includes(server.name))) {
                setMCPServerNames([]);
            } else {
                setMCPServerNames(updated);
            }
        }
    };

    const selectAll = () => {
        setMCPServerNames([]);
    };

    const isServerSelected = (name: string) => (isAllSelected || mcpServerNames.includes(name)) && !isServerOff(name);

    return (
        <DropdownMenu>
            <Tooltip>
                <TooltipTrigger
                    render={
                        <DropdownMenuTrigger
                            disabled={disabled}
                            render={
                                <Button
                                    className={clsx(
                                        "bg-transparent hover:bg-surface-row-hover dark:hover:bg-surface-row-hover rounded-lg text-muted-foreground hover:text-foreground h-7 gap-1.5 px-1.5",
                                        !allActive &&
                                            "border-purple-500/30 bg-purple-500/10 text-purple-700 hover:border-purple-500/40 hover:bg-purple-500/20 dark:text-purple-300",
                                    )}
                                    variant="ghost"
                                >
                                    <AvatarGroup className="-space-x-1.5">
                                        {activeItems.slice(0, MAX_VISIBLE_AVATARS).map((item) => (
                                            <Avatar className="size-4" key={item.key} size="sm">
                                                {item.icon && <AvatarImage src={item.icon} />}
                                                <AvatarFallback className="text-[6px]">{getServerInitials(item.name)}</AvatarFallback>
                                            </Avatar>
                                        ))}
                                        {overflowCount > 0 && <AvatarGroupCount className="size-4 text-[7px] ring-1">+{overflowCount}</AvatarGroupCount>}
                                    </AvatarGroup>
                                    <span className="text-foreground hidden text-xs sm:inline">{allActive ? t`MCP` : `${activeCount}/${totalCount}`}</span>
                                </Button>
                            }
                        />
                    }
                />
                <TooltipContent side="top" sideOffset={8}>
                    <p>{allActive ? t`All MCP servers active` : t`${activeCount} of ${enabledServers.length + connectorRows.length} MCP servers active`}</p>
                    {activeItems.length > MAX_VISIBLE_AVATARS && (
                        <ul className="mt-1.5 space-y-1">
                            {activeItems.slice(MAX_VISIBLE_AVATARS).map((item) => (
                                <li className="flex items-center gap-1.5 text-xs" key={item.key}>
                                    <Avatar className="size-3.5" size="sm">
                                        {item.icon && <AvatarImage src={item.icon} />}
                                        <AvatarFallback className="text-[5px]">{getServerInitials(item.name)}</AvatarFallback>
                                    </Avatar>
                                    {item.name}
                                </li>
                            ))}
                        </ul>
                    )}
                </TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="start" className="min-w-[260px]" sideOffset={6}>
                {enabledServers.length > 0 && (
                    <>
                        <div className="text-muted-foreground px-2 py-1.5 text-xs font-semibold">{t`MCP Servers`}</div>
                        <DropdownMenuItem className="flex flex-row items-center gap-2.5 py-2" onClick={selectAll}>
                            <div className="flex size-6 shrink-0 items-center justify-center rounded-full bg-purple-100 dark:bg-purple-900/40">
                                <MCPIcon className="size-3.5 text-purple-600 dark:text-purple-300" />
                            </div>
                            <div className="flex grow flex-col items-start gap-0.5">
                                <span className="font-medium">{t`All Servers`}</span>
                                <span className="text-muted-foreground text-xs">{t`Use all enabled MCP servers`}</span>
                            </div>
                            {isAllSelected && <CheckIcon className="text-primary-text size-4 shrink-0" />}
                        </DropdownMenuItem>
                        <div className="bg-border mx-2 my-1 h-px" />
                        {enabledServers.map((server) => {
                            const selected = isServerSelected(server.name);
                            const faviconUrl = server.icon || getServerFaviconUrl(server.url);

                            return (
                                <DropdownMenuItem
                                    className={clsx("flex flex-row items-center gap-2.5 py-2", !selected && "opacity-50")}
                                    disabled={isServerOff(server.name) && connectorOff.pending}
                                    key={server.name}
                                    onClick={() => toggleServer(server.name)}
                                >
                                    <Avatar className="size-6" size="sm">
                                        {faviconUrl && <AvatarImage src={faviconUrl} />}
                                        <AvatarFallback className="text-[8px]">{getServerInitials(server.name)}</AvatarFallback>
                                    </Avatar>
                                    <div className="flex grow flex-col items-start gap-0.5">
                                        <span className="font-medium">{server.name}</span>
                                        <span className="text-muted-foreground max-w-[160px] truncate text-xs">
                                            {isServerOff(server.name) ? t`Turned off for this chat` : server.url}
                                        </span>
                                    </div>
                                    {selected && <CheckIcon className="text-primary-text size-4 shrink-0" />}
                                </DropdownMenuItem>
                            );
                        })}
                    </>
                )}
                {connectorRows.length > 0 && (
                    <>
                        {enabledServers.length > 0 && <div className="bg-border mx-2 my-1 h-px" />}
                        <div className="text-muted-foreground px-2 py-1.5 text-xs font-semibold">{t`Connected apps`}</div>
                        {connectorRows.map((connector) => {
                            const { name, slug } = connector;
                            const used = !connectorOff.isOff(slug);

                            return (
                                <DropdownMenuItem
                                    aria-label={used ? t`Turn off ${name} for this chat` : t`Turn ${name} back on for this chat`}
                                    className={clsx("flex flex-row items-center gap-2.5 py-2", !used && "opacity-50")}
                                    disabled={connectorOff.pending}
                                    key={slug}
                                    onClick={() => connectorOff.setOff(slug, used)}
                                >
                                    <Avatar className="size-6" size="sm">
                                        {connector.icon && <AvatarImage src={connector.icon} />}
                                        <AvatarFallback className="text-[8px]">{getServerInitials(name)}</AvatarFallback>
                                    </Avatar>
                                    <div className="flex grow flex-col items-start gap-0.5">
                                        <span className="font-medium">{name}</span>
                                        <span className="text-muted-foreground text-xs">{used ? t`Used in this chat` : t`Turned off for this chat`}</span>
                                    </div>
                                    {used && <CheckIcon className="text-primary-text size-4 shrink-0" />}
                                </DropdownMenuItem>
                            );
                        })}
                    </>
                )}
            </DropdownMenuContent>
        </DropdownMenu>
    );
};

export default ComposerMCPSelector;
