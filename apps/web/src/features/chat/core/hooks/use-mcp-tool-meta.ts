"use client";

/**
 * Hook to fetch and cache MCP tool metadata (_meta.ui.resourceUri) for all
 * enabled MCP servers configured by the user.
 *
 * Returns a Map with the original server name and resourceUri for tools that
 * have an MCP App UI, keyed by `mcpToolMetaKey(serverName, toolName)` — what a
 * labelled tool part resolves to — and, for older unlabelled parts, by the
 * guessed runtime name (e.g. "mcp_Brave_Search__web_search").
 *
 * React Query deduplicates the fetch so all DefaultToolCall instances share
 * a single network request per session. It runs only for a message with an MCP
 * tool part, since each run connects to every enabled server.
 */

import { api } from "@neore/backend/api";
import { mcpBaseToolName } from "@neore/backend/chat/mcp-tool-name";
import { mcpToolMetaKey } from "@neore/chat-ui/utils/mcp-tool-name";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { useCurrentThreadId } from "@/features/chat/core/stores/thread-store-hooks";
import { useAction } from "@/lib/lunora/crpc";

const STALE_TIME = 5 * 60 * 1000; // 5 minutes
const GC_TIME = 10 * 60 * 1000; // 10 minutes

export interface MCPToolMeta {
    resourceUri: string;
    /** Original server name from aiUserPreferences — used for Lunora proxy lookups. */
    serverName: string;
}

const useMCPToolMeta = (enabled: boolean): Map<string, MCPToolMeta> => {
    const listMeta = useAction(api.chat.functions.listMCPToolsMeta);
    // The chat's own project choice of servers narrows what the server connects to, so the answer is per chat.
    const threadId = useCurrentThreadId();

    const { data } = useQuery({
        enabled,
        gcTime: GC_TIME,
        queryFn: () => listMeta(threadId === undefined ? {} : { threadId }),
        queryKey: ["mcp-tool-meta", threadId ?? null],
        retry: 1,
        staleTime: STALE_TIME,
    });

    // One Map per fetched result: every message's content reads it, and a new Map
    // per render would invalidate each one.
    return useMemo(() => {
        const map = new Map<string, MCPToolMeta>();
        const servers = data?.servers ?? [];

        for (const server of servers) {
            for (const tool of server.tools) {
                if (!tool.resourceUri) {
                    continue;
                }

                const meta = { resourceUri: tool.resourceUri, serverName: server.name };

                map.set(mcpToolMetaKey(server.name, tool.name), meta);
                map.set(mcpBaseToolName(server.name, tool.name), meta);
            }
        }

        return map;
    }, [data]);
};

export default useMCPToolMeta;
