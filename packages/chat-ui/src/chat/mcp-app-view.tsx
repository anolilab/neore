"use client";

/**
 * McpAppView — renders an MCP App (interactive iframe) for a tool result.
 *
 * Uses the `@mcp-ui/client` AppRenderer, which handles the full lifecycle:
 * - Fetches the ui:// resource HTML via the Lunora proxy (auth stays server-side)
 * - Renders it inside a double-sandboxed iframe (proxy.mcpui.dev outer sandbox)
 * - Provides bidirectional JSON-RPC communication over postMessage
 *
 * The `lunoraSiteUrl` prop is required — pass VITE_LUNORA_URL from your app's env.
 *
 * Spec: https://modelcontextprotocol.io/extensions/apps/overview
 */

import { useLingui } from "@lingui/react/macro";
import type { AppRendererProps } from "@mcp-ui/client";
import { AppRenderer } from "@mcp-ui/client";
import { AlertCircle } from "lucide-react";
import { memo, useCallback, useState } from "react";

import type { ToolPart } from "../types/message";
import cn from "../utils/cn";
import { mcpToolCallBody } from "./mcp-tool-call";

type OnReadResource = NonNullable<AppRendererProps["onReadResource"]>;
type OnCallTool = NonNullable<AppRendererProps["onCallTool"]>;
type OnOpenLink = NonNullable<AppRendererProps["onOpenLink"]>;
type OnSizeChanged = NonNullable<AppRendererProps["onSizeChanged"]>;

export interface McpAppViewProps {
    /** Base URL of the Lunora HTTP actions site (VITE_LUNORA_URL). */
    lunoraSiteUrl: string;
    part: ToolPart;
    resourceUri: string;
    serverName: string;
    /** The thread the app is shown in: its permission mode applies to the app's tool calls. */
    threadId?: string;
    toolName: string;
}

const SANDBOX_URL = new URL("https://proxy.mcpui.dev");

const McpAppView = memo<McpAppViewProps>(({ lunoraSiteUrl, part, resourceUri, serverName, threadId, toolName }) => {
    const { t } = useLingui();
    const isError = part.state === "output-error";
    // What the app last said about its height. Until it says anything the card keeps room for it to load in.
    const [reportedHeight, setReportedHeight] = useState<number | undefined>(undefined);
    const isEmpty = reportedHeight !== undefined && reportedHeight <= 0;

    const onSizeChanged = useCallback<OnSizeChanged>(({ height }) => {
        if (typeof height === "number" && Number.isFinite(height)) {
            setReportedHeight(height);
        }
    }, []);

    const onReadResource = useCallback<OnReadResource>(
        async (params) => {
            const response = await fetch(`${lunoraSiteUrl}/mcp/resource`, {
                body: JSON.stringify({ serverName, uri: params.uri }),
                credentials: "include",
                headers: { "Content-Type": "application/json" },
                method: "POST",
            });

            if (!response.ok) {
                const { error } = (await response.json().catch(() => {
                    return {};
                })) as { error?: string };

                throw new Error(error ?? `Resource fetch failed (${response.status})`);
            }

            return response.json() as ReturnType<OnReadResource>;
        },
        [lunoraSiteUrl, serverName],
    );

    const onCallTool = useCallback<OnCallTool>(
        async (params) => {
            const response = await fetch(`${lunoraSiteUrl}/mcp/tool`, {
                body: mcpToolCallBody({ arguments: params.arguments, serverName, threadId, toolName: params.name }),
                credentials: "include",
                headers: { "Content-Type": "application/json" },
                method: "POST",
            });

            if (!response.ok) {
                const { error } = (await response.json().catch(() => {
                    return {};
                })) as { error?: string };

                throw new Error(error ?? `Tool call failed (${response.status})`);
            }

            return response.json() as ReturnType<OnCallTool>;
        },
        [lunoraSiteUrl, serverName, threadId],
    );

    const onOpenLink = useCallback<OnOpenLink>(({ url }) => {
        window.open(url, "_blank", "noopener,noreferrer");

        return Promise.resolve({}) as ReturnType<OnOpenLink>;
    }, []);

    if (isError) {
        return (
            <div className="flex items-center gap-2 rounded-md bg-red-50 p-3 text-sm text-red-700 dark:bg-red-950/50 dark:text-red-300">
                <AlertCircle aria-hidden="true" className="size-4 shrink-0" />
                <span>{part.errorText ?? t`Tool call failed`}</span>
            </div>
        );
    }

    return (
        // An app with nothing to show collapses. The frame stays laid out, not `display: none`, so it can still report a height once it has
        // something; `inert` keeps the focus out of it meanwhile. `data-mcp-app-empty` lets the card around it drop its padding.
        <div
            className={cn("overflow-hidden", isEmpty ? "h-0" : "surface-hairline mt-2 rounded-xl", reportedHeight === undefined && "min-h-[200px]")}
            data-mcp-app-empty={isEmpty || undefined}
            inert={isEmpty}
        >
            <AppRenderer
                onCallTool={onCallTool}
                onOpenLink={onOpenLink}
                onReadResource={onReadResource}
                onSizeChanged={onSizeChanged}
                sandbox={{ url: SANDBOX_URL }}
                toolInput={part.input as AppRendererProps["toolInput"]}
                toolName={toolName}
                toolResourceUri={resourceUri}
                toolResult={part.output as AppRendererProps["toolResult"]}
            />
        </div>
    );
});

McpAppView.displayName = "McpAppView";

export default McpAppView;
