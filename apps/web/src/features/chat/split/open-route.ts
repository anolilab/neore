import type { PaneOpenResult } from "./split-layout-store";

/**
 * Whether opening a chat in the split view must also move the address to it. Always when the layout could not be read, and when the
 * page shows no chat. A chat that was brought forward (`"focused"`: it was a background tab, or another pane's chat) is the focused
 * pane's chat now, and the address follows the focused pane's chat, so it moves unless it already names that chat. A chat that got a
 * pane of its own (`"opened"`) leaves the page on the chat it was on.
 */
export const opensWithNavigation = (result: PaneOpenResult | undefined, routedThreadId: string | undefined, threadId: string): boolean =>
    result === undefined || routedThreadId === undefined || (result === "focused" && routedThreadId !== threadId);
