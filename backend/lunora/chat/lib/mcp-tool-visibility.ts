/**
 * Who a server offers a tool to: the model, the server's own app (an MCP App), or both. A server declares it in `_meta.ui.visibility`. A tool
 * that declares none, or something that is not a list, is offered to both.
 */
export const isMcpToolVisibleTo = (audience: "app" | "model", tool: unknown): boolean => {
    const visibility = (tool as { _meta?: { ui?: { visibility?: unknown } } } | undefined)?._meta?.ui?.visibility;

    return !Array.isArray(visibility) || visibility.includes(audience);
};
