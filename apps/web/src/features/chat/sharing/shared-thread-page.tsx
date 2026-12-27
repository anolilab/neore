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
import { FetchableOriginsProvider } from "@neore/ui/components/file-renderers/fetchable-origins-provider";
import { originsOf } from "@neore/ui/hooks/use-fetchable-origins";
import cn from "@neore/ui/utils/cn";
import { PaperclipIcon, WrenchIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import type { FC, ReactNode } from "react";
import { useMemo } from "react";

import { PLAIN_TITLE, PlainMessage, PlainPage, WRAPPING_BUTTON } from "@/components/plain-page";
import { SpeakerChip } from "@/features/chat/group/speaker-label";
import env from "@/lib/env";

import { CopyPublicChatButton, CopySnapshotButton } from "./copy-shared-chat-button";
import type { ShownThread, ToolDetail } from "./public-thread-message";
import { toolLabel, toPublicThreadRenderable } from "./public-thread-message";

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

const StartChatLink: FC<{ className?: string; variant?: "outline" }> = ({ className, variant }) => (
    <Link className={cn(buttonVariants({ size: "xl", variant }), WRAPPING_BUTTON, className)} to="/chat">
        <Trans>Start your own chat</Trans>
    </Link>
);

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
        <PlainMessage action={<StartChatLink />} title={title}>
            {description}
        </PlainMessage>
    );
};

const PlaceholderChips: FC<{ attachments: (string | undefined)[]; tools: string[] }> = ({ attachments, tools }) => {
    const { t } = useLingui();

    if (attachments.length === 0 && tools.length === 0) {
        return null;
    }

    const removedLabel = t`Tool`;

    return (
        <ul className="flex flex-wrap gap-1.5">
            {tools.map((tool, index) => (
                <li key={`tool-${String(index)}`}>
                    <Badge variant="outline">
                        <WrenchIcon aria-hidden="true" />
                        {t`Used ${toolLabel(tool, removedLabel)}`}
                    </Badge>
                </li>
            ))}
            {attachments.map((mediaType, index) => (
                <li key={`attachment-${String(index)}`}>
                    <Badge variant="outline">
                        <PaperclipIcon aria-hidden="true" />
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

    const removedLabel = t`Tool`;

    return (
        <details className="bg-muted/40 w-full rounded-md border px-3 py-2 text-sm">
            <summary className="cursor-pointer font-medium">{t`Tool details`}</summary>
            <ul className="mt-2 flex flex-col gap-3">
                {details.map((detail, index) => (
                    <li className="flex flex-col gap-1" key={`detail-${String(index)}`}>
                        <span className="font-medium">{toolLabel(detail.toolName, removedLabel)}</span>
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
            <div className="flex flex-col gap-4 border-b pb-8">
                <p className="font-medium">{isSnapshot ? <Trans>Read-only snapshot</Trans> : <Trans>Read-only shared conversation</Trans>}</p>
                <h1 className={PLAIN_TITLE}>{thread.title ?? t`Shared conversation`}</h1>
                {/* The expiry date is formatted in the reader's time zone, which the server's is not: its text may differ on hydration. */}
                <p className="text-muted-foreground text-pretty" suppressHydrationWarning>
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
                <p className="text-muted-foreground">
                    <Trans>This conversation is long, so only its most recent messages are shown.</Trans>
                </p>
            )}

            {renderables.length === 0 ? (
                <p className="text-muted-foreground py-12">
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

            <aside aria-labelledby="shared-thread-cta" className="mt-6 flex flex-col items-start gap-2 border-t pt-8">
                <h2 className="text-2xl font-semibold tracking-[-0.03em]" id="shared-thread-cta">
                    <Trans>Want to continue from here?</Trans>
                </h2>
                <p className="text-muted-foreground">
                    <Trans>Start a conversation of your own with the latest AI models.</Trans>
                </p>
                <div className="mt-4 flex flex-wrap items-center gap-2">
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
        <PlainPage action={<StartChatLink className="max-sm:hidden" variant="outline" />}>
            {status === "ok" && thread && view ? (
                <div className="flex flex-col gap-8">
                    <SharedThread thread={thread} token={token} view={view} />
                </div>
            ) : (
                <Unavailable isSnapshot={snapshot !== undefined} status={status === "error" ? "error" : "unavailable"} />
            )}
        </PlainPage>
    );
};

export default SharedThreadPage;
