"use client";

import type { FC } from "react";
import { useEffect } from "react";

/** Selects the whole snippet when a word of inline code in a chat is double-clicked, so a command can be copied in one go. */
const selectInlineCode = (event: MouseEvent): void => {
    const code = event.target instanceof Element ? event.target.closest("code") : null;

    // A block keeps the browser's word selection, and so does code in a text being written.
    if (!code || code.closest("pre, [contenteditable='true']") || !code.closest("[data-message-id], [data-quotable]")) {
        return;
    }

    globalThis.getSelection()?.selectAllChildren(code);
};

/** Renders nothing. Mounted once beside the chat, whatever its layout. */
const InlineCodeSelection: FC = () => {
    useEffect(() => {
        document.addEventListener("dblclick", selectInlineCode);

        return () => document.removeEventListener("dblclick", selectInlineCode);
    }, []);

    return null;
};

export default InlineCodeSelection;
