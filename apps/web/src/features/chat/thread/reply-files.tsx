"use client";

import type { TextPart } from "@neore/chat-ui/types";
import { isHostRunText } from "@neore/chat-ui/utils/host-run-text";
import type { RenderFileReference } from "@neore/ui/utils/file-reference";
import { FileReferenceContext, filesMeant } from "@neore/ui/utils/file-reference";
import { skipToken, useQuery } from "@tanstack/react-query";
import type { FC, ReactNode } from "react";
import { use, useMemo } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { ChatThreadContext } from "@/features/chat/core/context/chat-context-hooks";
import type { UIMessage } from "@/lib/agent";
import { useCRPC } from "@/lib/lunora/crpc";
import { supportsHostFiles } from "@/lib/native/device-bridge";

import ReplyFileLink from "./reply-file-link";

const NONE: ReadonlyArray<string> = [];

/**
 * How the file names in one reply are drawn: as something to open where there is something to show, `null` where there is not. The files
 * themselves are on the owner's computer, so they open in the desktop app only; what the reply changed is in the message, and opens
 * everywhere. Only a coding agent's reply asks (`hostMarkdownComponents`).
 */
const HostReplyFiles: FC<{ children: ReactNode; message: Pick<UIMessage, "hostChanges" | "id"> }> = ({ children, message }) => {
    // Read without the provider's guard: a reply shown outside a chat has no folder.
    const context = use(ChatThreadContext);
    const { data: session } = useAuthSession();
    const viewerId = session?.user?.id;
    const { thread, threadId: openThreadId } = context ?? {};
    const ownerId = thread?.userId;
    const isOwner = ownerId !== undefined && ownerId === viewerId;
    const threadId = isOwner && supportsHostFiles() ? openThreadId : undefined;
    const { hostChanges, id } = message;
    const crpc = useCRPC();
    // The read the chat's header already makes, for its owner: the folder's name comes with it.
    const { data: folderName } = useQuery({
        ...crpc.acp.functions.getHostSession.queryOptions(isOwner && openThreadId !== undefined ? { threadId: openThreadId } : skipToken),
        select: (hostSession) => hostSession?.folderLabel,
    });

    const render = useMemo((): RenderFileReference | null => {
        const changed = typeof hostChanges?.patch === "string" ? hostChanges.files.map((file) => file.path) : NONE;

        if (threadId === undefined && changed.length === 0) {
            return null;
        }

        return (reference, name) => {
            const { path } = reference;

            return threadId === undefined && filesMeant(path, changed).length === 0 ? null : (
                <ReplyFileLink changed={changed} folderName={folderName} messageId={id} reference={reference} threadId={threadId}>
                    {name}
                </ReplyFileLink>
            );
        };
    }, [folderName, hostChanges, id, threadId]);

    return <FileReferenceContext value={render}>{children}</FileReferenceContext>;
};

/** Only a coding agent's reply follows the chat and the session for this: every other row is drawn as it was, whatever changes there. */
const ReplyFiles: FC<{ children: ReactNode; message: Pick<UIMessage, "hostChanges" | "id" | "parts" | "role"> }> = ({ children, message }) =>
    message.role === "assistant" && message.parts.some((part: UIMessage["parts"][number]) => isHostRunText(part as TextPart)) ? (
        <HostReplyFiles message={message}>{children}</HostReplyFiles>
    ) : (
        children
    );

export default ReplyFiles;
