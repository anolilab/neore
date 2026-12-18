"use client";

import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import { Button, buttonVariants } from "@neore/ui/components/button";
import { skipToken, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Copy, LogIn } from "lucide-react";
import type { FC } from "react";
import { useState } from "react";
import { toast } from "sonner";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useAction, useCRPC } from "@/lib/lunora/crpc";

/** The code the backend puts in `error.data.code` when it refuses a copy (`chat/copy-shared-chat.ts#COPY_REFUSAL_CODES`). */
const refusalCodeOf = (error: unknown): string | undefined => {
    const { data } = (typeof error === "object" && error !== null ? error : {}) as { data?: { code?: unknown } };

    return typeof data?.code === "string" ? data.code : undefined;
};

type CopyChat = (input: { publicAccessToken?: string; threadId?: string }) => Promise<{ threadId: string }>;

/** Runs one copy and opens the new chat; every refusal is worded for the person, in their language. */
const useCopyChat = () => {
    const { t } = useLingui();
    const navigate = useNavigate();
    const copySharedChat = useAction(api.chat.copy_shared_chat.copySharedChat) as CopyChat;
    const [isCopying, setIsCopying] = useState(false);

    const wording = (error: unknown): string => {
        switch (refusalCodeOf(error)) {
            case "SHARED_CHAT_COPY_EMPTY": {
                return t`This chat has no messages to copy.`;
            }
            case "SHARED_CHAT_COPY_NOT_FOUND": {
                return t`This chat is not available to you.`;
            }
            case "SHARED_CHAT_COPY_OWN": {
                return t`This is your own chat. Use Create branch to copy it.`;
            }
            case "SHARED_CHAT_COPY_TOO_LONG": {
                return t`This chat is too long to copy.`;
            }
            case "SHARED_CHAT_COPY_UNSUPPORTED": {
                return t`This kind of chat cannot be copied.`;
            }
            default: {
                return t`The chat could not be copied`;
            }
        }
    };

    const copy = async (input: Parameters<CopyChat>[0]) => {
        setIsCopying(true);

        try {
            const made = await copySharedChat(input);

            toast.success(t`Copied to your chats`);
            await navigate({ params: { threadId: made.threadId }, to: "/chat/$threadId" });
        } catch (error: unknown) {
            toast.error(wording(error));
        }

        setIsCopying(false);
    };

    return { copy, isCopying };
};

/**
 * Starts a new chat of the reader's own from a chat someone else shared with them (a grant or an organization share), holding the
 * text of the chat as it is now. The owner, and a chat the caller cannot open, see nothing; a person's own chats ask nothing at all.
 */
const CopySharedChatButton: FC<{ ownerId?: string; threadId?: string }> = ({ ownerId, threadId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { data: session } = useAuthSession();
    const { copy, isCopying } = useCopyChat();
    const userId = session?.user?.id;
    // Only a chat another person owns is asked about: a person's own chats cost no extra read.
    const isOthers = threadId !== undefined && ownerId !== undefined && userId !== undefined && ownerId !== userId;
    const { data: access } = useQuery(
        crpc.chat.sharing.getMyThreadAccess.queryOptions(isOthers ? { threadId: threadId as never } : skipToken, { live: false }),
    );

    if (!isOthers || !access || access.via === "owner") {
        return null;
    }

    const label = t`Make my own copy`;

    const handleCopy = () => {
        copy({ threadId }).catch(() => {});
    };

    return (
        <Button aria-label={label} disabled={isCopying} onClick={handleCopy} size="sm" variant="outline">
            <Copy aria-hidden="true" className="size-4" />
            <span className="hidden sm:inline">{label}</span>
        </Button>
    );
};

/** The same on the public page of a shared chat, named by its link's token: a person with an account (a guest account too) copies it, anyone else is asked to sign in. */
export const CopyPublicChatButton: FC<{ token: string }> = ({ token }) => {
    const { t } = useLingui();
    const { data: session } = useAuthSession();
    const { copy, isCopying } = useCopyChat();

    if (!session?.user) {
        return (
            <Link className={buttonVariants({ size: "sm", variant: "outline" })} to="/auth/sign-in">
                <LogIn aria-hidden="true" className="size-4" />
                {t`Sign in to make your own copy`}
            </Link>
        );
    }

    const handleCopy = () => {
        copy({ publicAccessToken: token }).catch(() => {});
    };

    return (
        <Button disabled={isCopying} onClick={handleCopy} size="sm" variant="outline">
            <Copy aria-hidden="true" className="size-4" />
            {t`Make my own copy`}
        </Button>
    );
};

export default CopySharedChatButton;
