"use client";

/**
 * McpAppView - Web app re-export that injects the Lunora site URL and the page of ours an app runs in.
 */

import type { McpAppViewProps as BaseProps } from "@neore/chat-ui/chat/mcp-app-view";
import McpAppViewUI from "@neore/chat-ui/chat/mcp-app-view";
import type { FC } from "react";
import { use } from "react";

import { ChatThreadContext } from "@/features/chat/core/context/chat-context-hooks";
import { MCP_APP_FRAME_PATH, MCP_APP_FRAME_SOURCE } from "@/features/chat/mcp-app-frame/frame";
import env from "@/lib/env";

type McpAppViewProps = Omit<BaseProps, "framePath" | "frameSource" | "lunoraSiteUrl" | "threadId">;

const McpAppView: FC<McpAppViewProps> = (props) => {
    // Read without the provider's guard: a view outside a chat has no thread, and its calls then carry none.
    const thread = use(ChatThreadContext);

    return (
        <McpAppViewUI
            lunoraSiteUrl={env.VITE_LUNORA_URL}
            {...props}
            framePath={MCP_APP_FRAME_PATH}
            frameSource={MCP_APP_FRAME_SOURCE}
            threadId={thread?.threadId}
        />
    );
};

McpAppView.displayName = "McpAppView";
export default McpAppView;
