"use client";

import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import { COPY_REFUSAL_CODES } from "@neore/backend/chat/shared-chat-copy-codes";
import type { Id } from "@neore/backend/dataModel";
import { Button, buttonVariants } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { CopyIcon, GitBranchIcon, SignInIcon } from "@phosphor-icons/react";
import { skipToken, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { FC } from "react";
import { useState } from "react";
import { toast } from "sonner";

import { WRAPPING_BUTTON } from "@/components/plain-page";
import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useThreadManager } from "@/features/chat/core/hooks/use-thread-manager";
import { errorCode } from "@/features/chat/guest-links/error-code";
import { useAction, useCRPC } from "@/lib/lunora/crpc";

/** Runs one copy and opens the new chat; every refusal is worded for the person, in their language. */
const useCopyChat = () => {
    const { t } = useLingui();
    const navigate = useNavigate();
    const copySharedChat = useAction(api.chat.copy_shared_chat.copySharedChat);
    const copySnapshot = useAction(api.chat.copy_shared_chat.copySnapshot);
    const [isCopying, setIsCopying] = useState(false);

    const wording = (error: unknown): string => {
        switch (errorCode(error)) {
            case COPY_REFUSAL_CODES.empty: {
                return t`This chat has no messages to copy.`;
            }
            case COPY_REFUSAL_CODES.own: {
                return t`This is your own chat. Use Create branch to copy it.`;
            }
            case COPY_REFUSAL_CODES.unsupported: {
                return t`This kind of chat cannot be copied.`;
            }
            case COPY_REFUSAL_CODES["not-found"]: {
                return t`This chat is not available to you.`;
            }
            case COPY_REFUSAL_CODES["too-long"]: {
                return t`This chat is too long to copy.`;
            }
            default: {
                return t`The chat could not be copied`;
            }
        }
    };

    const run = async (start: () => Promise<{ threadId: string }>) => {
        setIsCopying(true);

        try {
            const made = await start();

            toast.success(t`Copied to your chats`);
            await navigate({ params: { threadId: made.threadId }, to: "/chat/$threadId" });
        } catch (error: unknown) {
            toast.error(wording(error));
        }

        setIsCopying(false);
    };

    const copy = async (input: { publicAccessToken?: string; threadId?: Id<"threads"> }) => {
        await run(async () => await copySharedChat(input));
    };

    /** A snapshot link is named by its token alone, which is only ever sent to this call. */
    const copyFromSnapshot = async (token: string) => {
        await run(async () => await copySnapshot({ token }));
    };

    return { copy, copyFromSnapshot, isCopying };
};

/** What a person with no account sees instead of the copy button: the sign-in page, which returns here (a bearer address, see `lib/snapshot-link.ts`). */
const SignInToCopyLink: FC<{ returnTo: string }> = ({ returnTo }) => {
    const { t } = useLingui();

    return (
        <a
            className={cn(buttonVariants({ size: "xl", variant: "outline" }), WRAPPING_BUTTON)}
            href={`/auth/sign-in?redirectTo=${encodeURIComponent(returnTo)}`}
        >
            <SignInIcon aria-hidden="true" className="size-4" />
            {t`Sign in to make your own copy`}
        </a>
    );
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
    // The header names the chat by a plain string; it is a thread id once the chat is another person's and loaded.
    const sharedThreadId = isOthers ? (threadId as Id<"threads">) : undefined;
    const { data: access } = useQuery(
        crpc.chat.sharing.getMyThreadAccess.queryOptions(sharedThreadId === undefined ? skipToken : { threadId: sharedThreadId }, { live: false }),
    );

    if (sharedThreadId === undefined || !access) {
        return null;
    }

    const label = t`Make my own copy`;

    const handleCopy = () => {
        copy({ threadId: sharedThreadId }).catch(() => {});
    };

    return (
        <Button aria-label={label} disabled={isCopying} onClick={handleCopy} size="sm" variant="outline">
            <CopyIcon aria-hidden="true" className="size-4" />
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
        return <SignInToCopyLink returnTo={`/thread/${token}`} />;
    }

    const handleCopy = () => {
        copy({ publicAccessToken: token }).catch(() => {});
    };

    return (
        <Button className={WRAPPING_BUTTON} disabled={isCopying} onClick={handleCopy} size="xl" variant="outline">
            <CopyIcon aria-hidden="true" className="size-4" />
            {t`Make my own copy`}
        </Button>
    );
};

/** What the chat's own owner is offered on their own snapshot instead of a copy: the same Create branch as the chat list's. */
const CreateBranchOfOwnChat: FC<{ threadId: string }> = ({ threadId }) => {
    const { t } = useLingui();
    // Disabled: no thread queries, only the branch call.
    const { createBranch } = useThreadManager(false);
    const [isBranching, setIsBranching] = useState(false);
    const label = isBranching ? t`Creating branch...` : t`Create branch`;

    const handleBranch = async () => {
        setIsBranching(true);

        try {
            await createBranch(threadId, undefined);
        } catch {
            toast.error(t`Failed to create branch`);
        }

        setIsBranching(false);
    };

    const handleClick = () => {
        handleBranch().catch(() => {});
    };

    return (
        <Button className={WRAPPING_BUTTON} disabled={isBranching} onClick={handleClick} size="xl" variant="outline">
            <GitBranchIcon aria-hidden="true" className="size-4" />
            {label}
        </Button>
    );
};

/**
 * The same on a snapshot link (`/snapshot/<token>`): the copy holds what the page shows, as it was taken. A person with no account is
 * sent to sign in and back to this same address; the token goes nowhere but that return path and the one call, never an analytics
 * event or a referrer (`lib/snapshot-link.ts`). The chat's owner is told so by the page's own read (`ownThreadId`, answered only for a
 * live link) and is offered Create branch up front, never a copy that would be refused.
 */
export const CopySnapshotButton: FC<{ ownThreadId?: string; token: string }> = ({ ownThreadId, token }) => {
    const { t } = useLingui();
    const { data: session } = useAuthSession();
    const { copyFromSnapshot, isCopying } = useCopyChat();

    if (!session?.user) {
        return <SignInToCopyLink returnTo={`/snapshot/${token}`} />;
    }

    if (ownThreadId !== undefined) {
        return <CreateBranchOfOwnChat threadId={ownThreadId} />;
    }

    const handleCopy = () => {
        copyFromSnapshot(token).catch(() => {});
    };

    return (
        <Button className={WRAPPING_BUTTON} disabled={isCopying} onClick={handleCopy} size="xl" variant="outline">
            <CopyIcon aria-hidden="true" className="size-4" />
            {t`Make my own copy`}
        </Button>
    );
};

export default CopySharedChatButton;
