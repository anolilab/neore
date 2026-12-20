"use client";

/**
 * SharedThreadPage — the anonymous, read-only view behind `/thread/$token`.
 *
 * Deliberately outside the `(chat)` layout: that layout mints a guest session
 * for unauthenticated visitors and mounts the composer, sidebar and chat
 * context, none of which a read-only viewer should get. Messages are drawn by
 * the context-free chat-ui renderer, with no action callbacks, so nothing on the
 * page can write.
 */

import { Trans, useLingui } from "@lingui/react/macro";
import MessageItem from "@neore/chat-ui/chat/message-item";
import { Badge } from "@neore/ui/components/badge";
import { buttonVariants } from "@neore/ui/components/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@neore/ui/components/empty";
import { FetchableOriginsProvider } from "@neore/ui/components/file-renderers/fetchable-origins-provider";
import { originsOf } from "@neore/ui/hooks/use-fetchable-origins";
import cn from "@neore/ui/utils/cn";
import { Link } from "@tanstack/react-router";
import { Eye, LinkIcon, MessageSquarePlus, Paperclip, Wrench } from "lucide-react";
import type { FC, ReactNode } from "react";
import { useMemo } from "react";

import { SpeakerChip } from "@/features/chat/group/speaker-label";
import env from "@/lib/env";

import { CopyPublicChatButton, CopySnapshotButton } from "./copy-shared-chat-button";
import type { ShownThread, ToolDetail } from "./public-thread-message";
import { formatToolName, toPublicThreadRenderable } from "./public-thread-message";

/** A shared thread's file parts carry signed URLs on the backend, which its previews may fetch. */
const FETCHABLE_ORIGINS = originsOf(env.VITE_LUNORA_URL);

export type SharedThreadStatus = "error" | "ok" | "unavailable";

interface SharedThreadPageProps {
    /**
     * Set for a snapshot link: when it expires. The page then says it is a frozen snapshot and shows any tool details it holds. Its
     * `token` (the link's own, which names the snapshot to copy) is NOT the `token` prop below: that one names a live public chat.
     */
    snapshot?: { expiresAt?: number; ownThreadId?: string; token?: string };
    status: SharedThreadStatus;
    thread: ShownThread | null;
    /** The link's token, which names the chat when a signed-in viewer makes their own copy. */
    token?: string;
}

const StartChatLink: FC<{ className?: string }> = ({ className }) => (
    <Link className={cn(buttonVariants({ size: "sm" }), className)} to="/chat">
        <MessageSquarePlus aria-hidden="true" className="size-4" />
        <Trans>Start your own chat</Trans>
    </Link>
);

const Header: FC = () => {
    const appTitle = env.VITE_APP_TITLE ?? "Neore Chat";

    return (
        <header className="bg-background/90 sticky top-0 z-10 border-b backdrop-blur">
            <div className="mx-auto flex h-14 max-w-3xl items-center justify-between gap-3 px-4">
                <Link className="text-sm font-semibold" to="/">
                    {appTitle}
                </Link>
                <StartChatLink />
            </div>
        </header>
    );
};

/** What the page says when there is nothing to show, by the kind of link and whether the load failed. */
const unavailableCopy = (isSnapshot: boolean, status: "error" | "unavailable"): { description: ReactNode; title: ReactNode } => {
    if (status === "error") {
        return {
            description: <Trans>Something went wrong on our side. Please try again in a moment.</Trans>,
            title: <Trans>This conversation could not be loaded</Trans>,
        };
    }

    if (isSnapshot) {
        return {
            description: (
                <Trans>
                    The link may be wrong, expired or revoked, or limited to people signed in to an organization. If it is, sign in and open it again.
                </Trans>
            ),
            title: <Trans>This snapshot is not available</Trans>,
        };
    }

    return {
        description: <Trans>The link may be wrong, or its owner has made the conversation private or deleted it.</Trans>,
        title: <Trans>This conversation is not available</Trans>,
    };
};

const Unavailable: FC<{ isSnapshot: boolean; status: Exclude<SharedThreadStatus, "ok"> }> = ({ isSnapshot, status }) => {
    const { description, title } = unavailableCopy(isSnapshot, status);

    return (
        <Empty className="py-24">
            <EmptyHeader>
                <EmptyMedia variant="icon">
                    <LinkIcon aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>
                    <h1>{title}</h1>
                </EmptyTitle>
                <EmptyDescription>{description}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
                <StartChatLink />
            </EmptyContent>
        </Empty>
    );
};

const PlaceholderChips: FC<{ attachments: (string | undefined)[]; tools: string[] }> = ({ attachments, tools }) => {
    const { t } = useLingui();

    if (attachments.length === 0 && tools.length === 0) {
        return null;
    }

    return (
        <ul className="flex flex-wrap gap-1.5">
            {tools.map((tool, index) => (
                <li key={`tool-${String(index)}`}>
                    <Badge variant="outline">
                        <Wrench aria-hidden="true" />
                        {t`Used ${formatToolName(tool)}`}
                    </Badge>
                </li>
            ))}
            {attachments.map((mediaType, index) => (
                <li key={`attachment-${String(index)}`}>
                    <Badge variant="outline">
                        <Paperclip aria-hidden="true" />
                        {mediaType?.startsWith("image/") ? t`Image attachment (hidden)` : t`Attachment (hidden)`}
                    </Badge>
                </li>
            ))}
        </ul>
    );
};

const ToolDetails: FC<{ details: ToolDetail[] }> = ({ details }) => {
    const { t } = useLingui();

    if (details.length === 0) {
        return null;
    }

    return (
        <details className="bg-muted/40 w-full rounded-md border px-3 py-2 text-sm">
            <summary className="cursor-pointer font-medium">{t`Tool details`}</summary>
            <ul className="mt-2 flex flex-col gap-3">
                {details.map((detail, index) => (
                    <li className="flex flex-col gap-1" key={`detail-${String(index)}`}>
                        <span className="font-medium">{formatToolName(detail.toolName)}</span>
                        {detail.input !== undefined && (
                            <pre aria-label={t`Input`} className="overflow-x-auto text-xs whitespace-pre-wrap">
                                {detail.input}
                            </pre>
                        )}
                        {detail.output !== undefined && (
                            <pre aria-label={t`Output`} className="overflow-x-auto text-xs whitespace-pre-wrap">
                                {detail.output}
                            </pre>
                        )}
                    </li>
                ))}
            </ul>
        </details>
    );
};

/** What the page shows a thread as: the live public link, or a snapshot, which always knows when it expires. */
type ThreadView = { kind: "live" } | { expiresAt: number; kind: "snapshot"; ownThreadId?: string; token?: string };

const SharedThread: FC<{ thread: ShownThread; token?: string; view: ThreadView }> = ({ thread, token, view }) => {
    const { i18n, t } = useLingui();
    const renderables = useMemo(() => thread.messages.map((message) => toPublicThreadRenderable(message)), [thread.messages]);
    const createdAt = new Date(thread.createdAt);
    const isSnapshot = view.kind === "snapshot";
    const expires = isSnapshot ? new Date(view.expiresAt).toLocaleDateString(i18n.locale, { dateStyle: "medium" }) : undefined;

    return (
        <>
            <div className="flex flex-col gap-3 border-b pb-6">
                <Badge className="w-fit" variant="secondary">
                    <Eye aria-hidden="true" />
                    {isSnapshot ? <Trans>Read-only snapshot</Trans> : <Trans>Read-only shared conversation</Trans>}
                </Badge>
                <h1 className="text-2xl font-semibold tracking-tight text-balance">{thread.title ?? t`Shared conversation`}</h1>
                {/* The expiry date is formatted in the reader's time zone, which the server's is not: its text may differ on hydration. */}
                <p className="text-muted-foreground text-sm" suppressHydrationWarning>
                    {isSnapshot ? (
                        <Trans>
                            Taken{" "}
                            <time dateTime={createdAt.toISOString()} suppressHydrationWarning>
                                {createdAt.toLocaleDateString(i18n.locale, { dateStyle: "medium" })}
                            </time>
                            . Later messages do not appear and attachments are not included. This link expires on {expires}.
                        </Trans>
                    ) : (
                        <Trans>
                            Started{" "}
                            <time dateTime={createdAt.toISOString()} suppressHydrationWarning>
                                {createdAt.toLocaleDateString(i18n.locale, { dateStyle: "medium" })}
                            </time>
                            . Tool details and attachments are hidden on shared conversations.
                        </Trans>
                    )}
                </p>
            </div>

            {thread.truncated && (
                <p className="text-muted-foreground bg-muted rounded-md px-3 py-2 text-sm">
                    <Trans>This conversation is long, so only its most recent messages are shown.</Trans>
                </p>
            )}

            {renderables.length === 0 ? (
                <p className="text-muted-foreground py-12 text-center text-sm">
                    <Trans>This conversation has no messages yet.</Trans>
                </p>
            ) : (
                <ol aria-label={t`Messages`} className="flex flex-col gap-6">
                    {renderables.map(({ attachments, message, speakerName, toolDetails, tools }) => (
                        <li className={cn("flex flex-col gap-2", message.role === "user" ? "items-end" : "items-start")} key={message.id}>
                            <span className="sr-only">{message.role === "user" ? t`User said:` : t`Assistant replied:`}</span>
                            {speakerName && <SpeakerChip name={speakerName} />}
                            <PlaceholderChips attachments={attachments} tools={tools} />
                            <ToolDetails details={toolDetails} />
                            {message.parts.length > 0 && (
                                <div
                                    className={cn(
                                        "message-text w-full",
                                        message.role === "assistant" && "text-[length:var(--assistant-body-size)] leading-(--assistant-body-leading)",
                                    )}
                                >
                                    <FetchableOriginsProvider origins={FETCHABLE_ORIGINS}>
                                        <MessageItem message={message} />
                                    </FetchableOriginsProvider>
                                </div>
                            )}
                        </li>
                    ))}
                </ol>
            )}

            <aside aria-labelledby="shared-thread-cta" className="bg-muted/50 flex flex-col items-center gap-3 rounded-lg border px-6 py-8 text-center">
                <h2 className="text-base font-semibold" id="shared-thread-cta">
                    <Trans>Want to continue from here?</Trans>
                </h2>
                <p className="text-muted-foreground max-w-md text-sm">
                    <Trans>Start a conversation of your own with the latest AI models.</Trans>
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2">
                    <StartChatLink />
                    {view.kind === "snapshot"
                        ? view.token && <CopySnapshotButton ownThreadId={view.ownThreadId} token={view.token} />
                        : token && <CopyPublicChatButton token={token} />}
                </div>
            </aside>
        </>
    );
};

/** The view a page shows its thread in; none for a snapshot that carries no expiry, which the page cannot describe. */
const viewOf = (snapshot: SharedThreadPageProps["snapshot"]): ThreadView | undefined => {
    if (snapshot === undefined) {
        return { kind: "live" };
    }

    return snapshot.expiresAt === undefined
        ? undefined
        : {
              expiresAt: snapshot.expiresAt,
              kind: "snapshot",
              ...(snapshot.ownThreadId && { ownThreadId: snapshot.ownThreadId }),
              ...(snapshot.token && { token: snapshot.token }),
          };
};

const SharedThreadPage: FC<SharedThreadPageProps> = ({ snapshot, status, thread, token }) => {
    const view = viewOf(snapshot);

    return (
        <div className="bg-background text-foreground min-h-screen">
            <Header />
            <main className="mx-auto flex max-w-3xl flex-col gap-8 px-4 py-8">
                {status === "ok" && thread && view ? (
                    <SharedThread thread={thread} token={token} view={view} />
                ) : (
                    <Unavailable isSnapshot={snapshot !== undefined} status={status === "error" ? "error" : "unavailable"} />
                )}
            </main>
        </div>
    );
};

export default SharedThreadPage;
