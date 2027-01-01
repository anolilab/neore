"use client";

/**
 * A dev server the person's own computer shares with their other devices, as a card in its chat: until when, the page itself in a frame, or in a tab of its
 * own, and "Stop sharing". Only the owner is told of one (`getPreviewShare`), and only a person at that computer begins one.
 *
 * The frame holds a page that is not Neore's. It may keep `allow-same-origin` because it comes from another registrable domain: without it the page would
 * have no storage, no cookies and no sockets. What it is not given is every way out of the frame: no top navigation, no popups, no downloads,
 * and no dialogs, which would hold up the app around it.
 */

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { StatusMessage } from "@neore/ui/components/status-message";
import { DevicesIcon } from "@phosphor-icons/react";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect, useId, useRef, useState } from "react";

import { useCRPC } from "@/lib/lunora/crpc";
import { hasNativeCapability, isNativeShell, openNativeSharedPreview } from "@/lib/native/bridge";

import { enterPreview, isPreviewEntry, openPreviewTab, PREVIEW_DOMAIN } from "./host-preview-entry";
import useKeepFocus from "./use-keep-focus";

const FRAME_SANDBOX = "allow-scripts allow-same-origin allow-forms";
/** The computer says that it is there every 15 seconds, and the backend writes it down once a minute: after this it is said to be silent. */
const SILENT_MS = 150_000;
const CLOCK_MS = 15_000;

interface PreviewShare {
    port: number;
    seenAt: number;
    until: number;
}

const useNow = (): number => {
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), CLOCK_MS);

        return () => clearInterval(timer);
    }, []);

    return now;
};

/** The page in its frame. Asks to be let in once the frame is there, and never again by itself: a ticket is for one look. */
const PreviewFrame: FC<{ onEnter: (target: string, isThere: () => boolean) => void; port: number }> = ({ onEnter, port }) => {
    const { t } = useLingui();
    const name = useId();
    const hasEntered = useRef(false);
    const frame = useRef<HTMLIFrameElement>(null);

    useKeepFocus(frame);

    useEffect(() => {
        if (hasEntered.current) {
            return;
        }

        hasEntered.current = true;
        onEnter(name, () => frame.current !== null);
    }, [name, onEnter]);

    return (
        <div>
            <iframe
                allow=""
                className="h-[min(65dvh,42rem)] w-full rounded-lg border bg-white"
                name={name}
                ref={frame}
                sandbox={FRAME_SANDBOX}
                title={t`Preview of port ${port} on your computer`}
            />
        </div>
    );
};

export const SharedPreviewCard: FC<{ share: PreviewShare; threadId: string }> = ({ share, threadId }) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const now = useNow();
    const { mutateAsync: ask } = useMutation(crpc.acp.preview.openPreviewView.mutationOptions());
    const stop = useMutation(crpc.acp.preview.stopPreviewShare.mutationOptions());
    const [isShown, setIsShown] = useState(false);
    const [isOpening, setIsOpening] = useState(false);
    const [failure, setFailure] = useState<"blocked" | "refused">();
    const headingId = useId();

    if (share.until <= now) {
        return null;
    }

    const { port } = share;
    const until = i18n.date(new Date(share.until), { hour: "2-digit", minute: "2-digit" });
    // The desktop app opens no tab for a page of its own, and only a build that knows of previews lets one into a frame.
    const isShell = isNativeShell();
    const canShow = !isShell || hasNativeCapability("preview-frames");

    /** `isThere` says whether the frame or tab still is: a form for one that is gone would open a new one. */
    const enter = async (target: string, isThere: () => boolean, onRefused: () => void): Promise<void> => {
        setFailure(undefined);

        // The server's own words are for a developer: a refusal and no answer read the same.
        const answer = await ask({ threadId: threadId as never }).catch(() => undefined);

        if (!isThere()) {
            return;
        }

        if (answer?.open === true && isPreviewEntry(answer.action)) {
            enterPreview(answer, target);
        } else {
            onRefused();
            setFailure("refused");
        }
    };

    /** The desktop app's own window, which goes straight to the other computer where the two reach each other. */
    const openWindow = async (): Promise<void> => {
        setFailure(undefined);
        setIsOpening(true);

        const answer = await ask({ direct: true, threadId: threadId as never }).catch(() => undefined);
        const isOpen =
            answer?.open === true &&
            isPreviewEntry(answer.action) &&
            (await openNativeSharedPreview({ action: answer.action, direct: answer.direct, port, ticket: answer.ticket }));

        setIsOpening(false);

        if (!isOpen) {
            setFailure("refused");
        }
    };

    const openTab = (): void => {
        const name = `neore-preview-${crypto.randomUUID()}`;
        const tab = openPreviewTab(name);

        if (tab === undefined) {
            setFailure("blocked");
        } else {
            void enter(
                name,
                () => !tab.closed,
                () => tab.close(),
            );
        }
    };

    return (
        <section aria-labelledby={headingId} className="surface-flat flex flex-col gap-2 rounded-xl p-3 text-sm">
            <div className="flex flex-wrap items-center gap-2">
                <DevicesIcon aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
                <h3 className="min-w-0 flex-1 basis-48 font-medium" id={headingId}>
                    {t`Port ${port} on your computer, shared with you until ${until}`}
                </h3>
                {canShow && (
                    <Button aria-expanded={isShown} onClick={() => setIsShown(!isShown)} size="sm" type="button" variant="outline">
                        {isShown ? t`Hide` : t`Show here`}
                    </Button>
                )}
                {hasNativeCapability("preview-window") && (
                    <Button disabled={isOpening} onClick={openWindow} size="sm" type="button" variant="outline">
                        {t`Open in a window`}
                    </Button>
                )}
                {!isShell && (
                    <Button onClick={openTab} size="sm" type="button" variant="outline">
                        {t`Open in a new tab`}
                    </Button>
                )}
                <Button disabled={stop.isPending} onClick={() => stop.mutate({ threadId: threadId as never })} size="sm" type="button" variant="ghost">
                    {t`Stop sharing`}
                </Button>
            </div>
            <p className="text-muted-foreground">
                {t`This is a page of your project, not of Neore. It loads only from your computer: what it tries to fetch from the internet is blocked.`}
            </p>
            <StatusMessage className="text-muted-foreground">
                {now - share.seenAt >= SILENT_MS && t`Your computer has not answered for a while. The page may not load until it is back.`}
            </StatusMessage>
            {!canShow && <p className="text-muted-foreground">{t`Update the desktop app to see it here, or open this chat in a browser.`}</p>}
            {failure === "blocked" && (
                <p className="text-destructive" role="alert">
                    {t`Your browser blocked the new tab. Allow pop-ups for this site and try again.`}
                </p>
            )}
            {failure === "refused" && (
                <p className="text-destructive" role="alert">
                    {t`The preview could not be opened. Try again in a moment.`}
                </p>
            )}
            {stop.isError && (
                <p className="text-destructive" role="alert">
                    {t`Could not stop sharing. Try again, or stop it on your computer.`}
                </p>
            )}
            {isShown && canShow && (
                <PreviewFrame
                    onEnter={(target, isThere) => {
                        void enter(target, isThere, () => setIsShown(false));
                    }}
                    port={port}
                />
            )}
        </section>
    );
};

const HostPreview: FC<{ threadId: string }> = ({ threadId }) => {
    const crpc = useCRPC();
    const { data: share } = useQuery(crpc.acp.preview.getPreviewShare.queryOptions(PREVIEW_DOMAIN === undefined ? skipToken : { threadId: threadId as never }));

    // Each share has an end of its own: another one is another card, whose page is entered anew.
    return share ? <SharedPreviewCard key={share.until} share={share} threadId={threadId} /> : null;
};

export default HostPreview;
