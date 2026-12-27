"use client";

/**
 * McpAppView — renders an MCP App (interactive iframe) for a tool result.
 *
 * Uses the `@mcp-ui/client` AppRenderer, which handles the full lifecycle:
 * - Fetches the ui:// resource HTML via the Lunora proxy (auth stays server-side)
 * - Renders it inside a double-sandboxed iframe: the host app's own frame page (`framePath`), which holds the document
 * - Provides bidirectional JSON-RPC communication over postMessage
 *
 * The bridge belongs to the document the server sent. The frame page refuses every navigation of it, and says so should another
 * document load all the same: the view then drops the app and its bridge. An app never opens a page by itself: the person sees the whole
 * address first and decides.
 *
 * The `lunoraSiteUrl` prop is required — pass VITE_LUNORA_URL from your app's env.
 *
 * Spec: https://modelcontextprotocol.io/extensions/apps/overview
 */

import { useLingui } from "@lingui/react/macro";
import type { AppRendererProps } from "@mcp-ui/client";
import { AppRenderer } from "@mcp-ui/client";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { WarningCircleIcon } from "@phosphor-icons/react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ToolPart } from "../types/message";
import cn from "../utils/cn";
import type { McpAppDocument } from "./mcp-app-resource";
import { openableLink, readMcpAppDocument } from "./mcp-app-resource";
import { mcpToolCallBody } from "./mcp-tool-call";

type OnReadResource = NonNullable<AppRendererProps["onReadResource"]>;
type OnCallTool = NonNullable<AppRendererProps["onCallTool"]>;
type OnOpenLink = NonNullable<AppRendererProps["onOpenLink"]>;
type OnSizeChanged = NonNullable<AppRendererProps["onSizeChanged"]>;

type OpenLinkResult = Awaited<ReturnType<OnOpenLink>>;

export interface McpAppViewProps {
    /** The path of the page of the host app that an app's document runs in (the web app's `mcp-app-frame/frame.ts`). */
    framePath: string;
    /** The `source` of that page's message that the app's document is gone. */
    frameSource: string;
    /** Base URL of the Lunora HTTP actions site (VITE_LUNORA_URL). */
    lunoraSiteUrl: string;
    part: ToolPart;
    resourceUri: string;
    serverName: string;
    /** The thread the app is shown in: its permission mode applies to the app's tool calls. */
    threadId?: string;
    toolName: string;
}

/** What an app may ask of the chat. Fixed, or the client would make a new bridge at every render. */
const HOST_CAPABILITIES: NonNullable<AppRendererProps["hostCapabilities"]> = { openLinks: {}, serverResources: {}, serverTools: {} };

const REFUSED: OpenLinkResult = { isError: true };

const McpAppView = memo<McpAppViewProps>(({ framePath, frameSource, lunoraSiteUrl, part, resourceUri, serverName, threadId, toolName }) => {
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
    const containerRef = useRef<HTMLDivElement>(null);
    const [app, setApp] = useState<McpAppDocument>();
    const [hasFailed, setHasFailed] = useState(false);
    const [isClosed, setIsClosed] = useState(false);
    const [link, setLink] = useState<{ answer: (result: OpenLinkResult) => void; url: URL }>();
    const isAskingRef = useRef(false);

    // One object for one document: the client makes a new frame whenever it changes. Known only in the browser, where the document is read.
    const sandbox = useMemo(() => app && { csp: app.csp, url: new URL(framePath, document.baseURI) }, [app, framePath]);

    useEffect(() => {
        const onMessage = (event: MessageEvent<{ source?: unknown; type?: unknown } | null>): void => {
            const isOwnFrame = [...(containerRef.current?.querySelectorAll("iframe") ?? [])].some((frame) => frame.contentWindow === event.source);

            if (isOwnFrame && event.data?.source === frameSource && event.data.type === "closed") {
                setIsClosed(true);
            }
        };

        window.addEventListener("message", onMessage);

        return () => {
            window.removeEventListener("message", onMessage);
        };
    }, [frameSource]);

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

    // The document is read here and not by the client, which would leave out what its server declared for it: the frame's policy has to be
    // there before the frame is.
    useEffect(() => {
        let isCurrent = true;

        const load = async (): Promise<void> => {
            let read: McpAppDocument | undefined;

            try {
                read = readMcpAppDocument(await onReadResource({ uri: resourceUri }, {} as Parameters<OnReadResource>[1]));
            } catch (error) {
                console.warn("[McpAppView] could not read the app:", error);
            }

            if (isCurrent) {
                setApp(read);
                setHasFailed(read === undefined);
                setIsClosed(false);
                setReportedHeight(undefined);
            }
        };

        if (!isError) {
            // Its own failures are caught inside.
            load();
        }

        return () => {
            isCurrent = false;
        };
    }, [isError, onReadResource, resourceUri]);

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

    const onOpenLink = useCallback<OnOpenLink>(async (params) => {
        const url = openableLink(params.url);

        // One question at a time: an app that asks again and again cannot put the next one where the person was about to click.
        if (!url || isAskingRef.current) {
            return REFUSED;
        }

        isAskingRef.current = true;

        return await new Promise<OpenLinkResult>((resolve) => {
            setLink({ answer: resolve, url });
        });
    }, []);

    if (isError) {
        return (
            <div className="bg-destructive/10 text-destructive flex items-center gap-2 rounded-md p-3 text-sm">
                <WarningCircleIcon aria-hidden="true" className="size-4 shrink-0" />
                <span>{part.errorText ?? t`Tool call failed`}</span>
            </div>
        );
    }

    if (isClosed || hasFailed) {
        return (
            <div className="surface-hairline mt-2 flex items-center gap-2 rounded-xl p-3 text-sm" role="status">
                <WarningCircleIcon aria-hidden="true" className="size-4 shrink-0" />
                <span>{isClosed ? t`This app tried to load another page, so it was closed.` : t`This app could not be loaded.`}</span>
            </div>
        );
    }

    const answerLink = (isAllowed: boolean): void => {
        if (!link) {
            return;
        }

        if (isAllowed) {
            window.open(link.url.href, "_blank", "noopener,noreferrer");
        }

        link.answer(isAllowed ? {} : REFUSED);
        isAskingRef.current = false;
        setLink(undefined);
    };

    return (
        // An app with nothing to show collapses. The frame stays laid out, not `display: none`, so it can still report a height once it has
        // something; `inert` keeps the focus out of it meanwhile. `data-mcp-app-empty` lets the card around it drop its padding.
        <div
            className={cn("overflow-hidden", isEmpty ? "h-0" : "surface-hairline mt-2 rounded-xl", reportedHeight === undefined && "min-h-[200px]")}
            data-mcp-app-empty={isEmpty || undefined}
            inert={isEmpty}
            ref={containerRef}
        >
            {app && sandbox && (
                <AppRenderer
                    hostCapabilities={HOST_CAPABILITIES}
                    html={app.html}
                    onCallTool={onCallTool}
                    onOpenLink={onOpenLink}
                    onReadResource={onReadResource}
                    onSizeChanged={onSizeChanged}
                    sandbox={sandbox}
                    toolInput={part.input as AppRendererProps["toolInput"]}
                    toolName={toolName}
                    toolResult={part.output as AppRendererProps["toolResult"]}
                />
            )}
            <ConfirmDialog
                confirmLabel={t`Open page`}
                confirmShortcut="mod-enter"
                description={t`The app of ${serverName} wants to open this page in a new tab. Open it only if you expected that.`}
                onConfirm={() => {
                    answerLink(true);
                }}
                onOpenChange={(isOpen) => {
                    if (!isOpen) {
                        answerLink(false);
                    }
                }}
                open={link !== undefined}
                title={t`Open a page outside this chat?`}
            >
                <p className="bg-muted max-h-40 overflow-y-auto rounded-md p-2 text-sm break-all">
                    <strong className="block">{link?.url.host}</strong>
                    {link?.url.href}
                </p>
            </ConfirmDialog>
        </div>
    );
});

McpAppView.displayName = "McpAppView";

export default McpAppView;
