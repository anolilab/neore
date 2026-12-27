"use client";

/**
 * SentSecretCard — a `sendSecret` tool call: the agent hands the person a secret it made in its sandbox
 * (`backend/lunora/chat/tools/send-secret.ts`). The chat holds the label and an id; the value comes from the server only when the
 * chat's owner presses Show or Copy, and lives in this component's state while it is shown.
 *
 * It is hidden again after {@link HIDE_AFTER_MS}, when the page goes to the background and when the card unmounts. Copy does not
 * show it, unless it is more than one plain line. No cache holds the call's result, and `ph-no-capture` keeps it out of recordings.
 * Anyone but the owner sees that a secret was sent, and nothing more.
 */
import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import type { SendSecretInput, SendSecretOutput } from "@neore/backend/sent-secret-limits";
import type { ToolPart } from "@neore/chat-ui/types";
import { Button } from "@neore/ui/components/button";
import { CheckIcon, CopyIcon, EyeIcon, EyeSlashIcon, KeyIcon, TrashIcon } from "@phosphor-icons/react";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect, useId, useRef, useState } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useChatThread } from "@/features/chat/core/context/chat-context";
import { useAction, useCRPC } from "@/lib/lunora/crpc";

/** How long a shown value stays on screen. */
export const HIDE_AFTER_MS = 60_000;
const COPIED_MS = 2000;
/** No line break and no other control character. */
const ONE_PLAIN_LINE = /^[^\p{Cc}\p{Cf}\u{2028}\u{2029}]*$/u;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** `undefined` for a call that is still running or that sent nothing. */
const sentOf = (output: unknown): Extract<SendSecretOutput, { status: "sent" }> | undefined =>
    isRecord(output) && output.status === "sent" && typeof output.id === "string" && typeof output.expiresAt === "number"
        ? { expiresAt: output.expiresAt, id: output.id, status: "sent" }
        : undefined;

const SentSecretCard: FC<{ part: ToolPart }> = ({ part }) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const { thread, threadId } = useChatThread();
    const { data: sessionData } = useAuthSession();
    const headingId = useId();
    const [value, setValue] = useState<string | null>(null);
    const [copied, setCopied] = useState(false);
    const [confirming, setConfirming] = useState(false);
    const [error, setError] = useState<string | null>(null);
    // Focus lands here once the buttons are gone.
    const groupRef = useRef<HTMLDivElement>(null);
    // Moves whenever the value must not appear any more: an answer that comes after is dropped.
    const generation = useRef(0);

    const input = (isRecord(part.input) ? part.input : {}) as Partial<SendSecretInput>;
    const sent = sentOf(part.output);
    // A public viewer's thread copy has no `userId`, so it never matches.
    const isOwner = !!thread?.userId && thread.userId === sessionData?.user?.id;
    const target = sent && threadId ? { id: sent.id as Id<"sentSecrets">, threadId: threadId as Id<"threads"> } : undefined;
    const { data: state, isError: isStateFailed } = useQuery({
        ...crpc.chat.sent_secrets.getSentSecret.queryOptions(isOwner && target ? target : skipToken),
    });
    // Called directly, not through TanStack Query: its answer is the value, and no cache is to hold it.
    const reveal = useAction(api.chat.sent_secrets.revealSentSecret);
    const [isReading, setIsReading] = useState(false);
    // Never parked for the reconnect, by TanStack Query (`always`) or by the Lunora client (`onlineOnly`): a secret that could not be
    // deleted now says so.
    const remove = useMutation({
        ...crpc.chat.sent_secrets.deleteSentSecret.mutationOptions(undefined, { onlineOnly: true }),
        networkMode: "always",
        retry: 0,
    });

    const isShown = value !== null;
    const status = state?.status;
    const canRead = target !== undefined && status === "ready";

    useEffect(() => {
        if (!isShown) {
            return undefined;
        }

        const hide = (): void => setValue(null);
        const onVisibility = (): void => {
            if (document.visibilityState === "hidden") {
                hide();
            }
        };
        const timer = setTimeout(hide, HIDE_AFTER_MS);

        document.addEventListener("visibilitychange", onVisibility);

        return () => {
            clearTimeout(timer);
            document.removeEventListener("visibilitychange", onVisibility);
        };
    }, [isShown]);

    useEffect(() => {
        if (!copied) {
            return undefined;
        }

        const timer = setTimeout(setCopied, COPIED_MS, false);

        return () => clearTimeout(timer);
    }, [copied]);

    useEffect(
        () => () => {
            generation.current += 1;
        },
        [],
    );

    /** The value, or `undefined` when it could not be read; the reason is on the card then. */
    const read = async (): Promise<string | undefined> => {
        if (!target) {
            return undefined;
        }

        const asked = generation.current;

        setError(null);

        setIsReading(true);

        const answer = await reveal(target).catch((error_: unknown) => {
            const code = (error_ as { data?: { code?: string } }).data?.code;

            setError(code === "SENT_SECRET_GONE" ? t`This secret is no longer available.` : t`The secret could not be read. Try again.`);

            return undefined;
        });

        setIsReading(false);

        // Deleted, left or put in the background while it was on its way: nobody is looking for it any more.
        return asked === generation.current && document.visibilityState !== "hidden" ? answer?.value : undefined;
    };

    const hideValue = (): void => setValue(null);

    const show = async (): Promise<void> => {
        const secret = await read();

        if (secret !== undefined) {
            setValue(secret);
        }
    };

    const copy = async (): Promise<void> => {
        const secret = value ?? (await read());

        if (secret === undefined) {
            return;
        }

        // The agent wrote it, and a terminal runs a pasted line break: what is more than one plain line is looked at first.
        if (value === null && !ONE_PLAIN_LINE.test(secret)) {
            setValue(secret);
            setError(t`This is more than one plain line. Check it before you copy it, above all for a terminal.`);

            return;
        }

        const isCopied = await navigator.clipboard
            .writeText(secret)
            .then(() => true)
            .catch(() => false);

        if (isCopied) {
            setCopied(true);
        } else {
            setError(t`Copying was not allowed. Show the secret and select it instead.`);
        }
    };

    const deleteNow = async (): Promise<void> => {
        if (!target) {
            return;
        }

        generation.current += 1;
        setValue(null);
        setConfirming(false);
        setError(null);
        groupRef.current?.focus();
        await remove.mutateAsync(target).catch(() => setError(t`The secret could not be deleted. Try again.`));
    };

    const until = sent ? new Intl.DateTimeFormat(i18n.locale, { dateStyle: "medium", timeStyle: "short" }).format(sent.expiresAt) : "";
    let statusText: string;

    if (part.state === "input-streaming" || part.state === "input-available") {
        statusText = t`Preparing a secret for you…`;
    } else if (sent === undefined) {
        statusText = t`No secret was sent.`;
    } else if (!isOwner) {
        statusText = t`Only the owner of this chat can read it.`;
    } else if (isStateFailed) {
        statusText = t`The secret could not be checked. Reload the page to try again.`;
    } else if (status === "ready") {
        statusText = t`Only you can read it, until ${until}. It is not in the chat.`;
    } else if (status === "deleted") {
        statusText = t`Deleted.`;
    } else {
        statusText = state === undefined ? t`Loading…` : t`Expired. Ask the assistant for a new one.`;
    }

    return (
        <div
            aria-labelledby={headingId}
            className="not-prose surface-flat focus-visible:ring-ring mb-4 rounded-xl p-3 outline-none focus-visible:ring-2"
            data-testid="sent-secret-card"
            ref={groupRef}
            role="group"
            tabIndex={-1}
        >
            <div className="flex items-start gap-2">
                <KeyIcon aria-hidden="true" className="text-primary-text mt-0.5 size-4 shrink-0" />
                <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium wrap-break-word" id={headingId}>
                        {input.label ?? t`A secret for you`}
                    </p>
                    {input.note && <p className="text-muted-foreground text-sm wrap-break-word">{input.note}</p>}
                    <p aria-live="polite" className="text-muted-foreground text-xs" role="status">
                        {statusText}
                    </p>
                </div>
            </div>
            {canRead && (
                <div className="ph-no-capture mt-3 flex flex-col gap-3">
                    {isShown && (
                        <pre className="bg-muted max-h-60 overflow-auto rounded-md p-2 font-mono text-xs break-all whitespace-pre-wrap select-all">{value}</pre>
                    )}
                    <div className="flex flex-wrap gap-2">
                        <Button
                            aria-pressed={isShown}
                            className="max-sm:min-h-11"
                            disabled={isReading}
                            onClick={isShown ? hideValue : show}
                            size="sm"
                            type="button"
                            variant="outline"
                        >
                            {isShown ? <EyeSlashIcon aria-hidden="true" /> : <EyeIcon aria-hidden="true" />}
                            {isShown ? t`Hide` : t`Show`}
                        </Button>
                        <Button className="max-sm:min-h-11" disabled={isReading} onClick={copy} size="sm" type="button" variant="outline">
                            {copied ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
                            {copied ? t`Copied` : t`Copy`}
                        </Button>
                        {confirming ? (
                            <>
                                <Button className="max-sm:min-h-11" onClick={deleteNow} size="sm" type="button" variant="destructive">
                                    <TrashIcon aria-hidden="true" />
                                    {t`Delete for good`}
                                </Button>
                                <Button className="max-sm:min-h-11" onClick={() => setConfirming(false)} size="sm" type="button" variant="ghost">
                                    {t`Cancel`}
                                </Button>
                            </>
                        ) : (
                            <Button className="max-sm:min-h-11" onClick={() => setConfirming(true)} size="sm" type="button" variant="ghost">
                                <TrashIcon aria-hidden="true" />
                                {t`Delete`}
                            </Button>
                        )}
                    </div>
                </div>
            )}
            {error && (
                <p className="text-destructive mt-2 text-xs" role="alert">
                    {error}
                </p>
            )}
        </div>
    );
};

export default SentSecretCard;
