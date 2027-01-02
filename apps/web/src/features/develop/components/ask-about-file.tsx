"use client";

import { useLingui } from "@lingui/react/macro";
import type { DiffLineRange } from "@neore/client-runtime";
import { quotePullRequestLines } from "@neore/client-runtime";
import { useNavigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { lazy, Suspense, useMemo, useState } from "react";

import type { AskTarget } from "@/features/chat/thread/ask-about-lines";
import { prefillComposer } from "@/features/chat/thread/composer-prefill";

import { safeExternalUrl } from "../lib/format";
import type { PullRequestAddress } from "../lib/use-develop";
import { usePullRequestThreads } from "../lib/use-develop";
import { useStartWork } from "../lib/use-start-work";
import type { AskedFile } from "./ask-about-file-button";
import { AskAboutFileContext } from "./ask-about-file-button";

const AskAboutFileDialog = lazy(async () => await import("./ask-about-file-dialog"));

const NEW_CHAT = "new";

/**
 * Asking about lines of the change in a chat: one that works on the pull request already, or a new one. The lines go into its message box with the
 * focus after them, and nothing is sent.
 */
const AskAboutPullRequest = ({
    address,
    baseBranch,
    baseSha,
    children,
    headBranch,
    headSha,
    hostLabel,
    isOpen,
    pullUrl,
    requestNoun,
    stale,
}: {
    address: PullRequestAddress;
    baseBranch: string;
    baseSha: string;
    children: ReactNode;
    headBranch: string;
    headSha: string;
    hostLabel: string;
    /** Only an open pull request starts a chat. */
    isOpen: boolean;
    pullUrl: string;
    requestNoun: string;
    stale: boolean;
}) => {
    const { t } = useLingui();
    const navigate = useNavigate();
    const { data: chats } = usePullRequestThreads(address);
    const work = useStartWork({ address, baseBranch, baseSha, headBranch, headSha, hostLabel, requestNoun, stale });
    const [file, setFile] = useState<AskedFile | null>(null);
    const [isShown, setIsShown] = useState(false);
    const url = safeExternalUrl(pullUrl);
    const rows = chats ?? [];
    // A pull request has one chat that was started from here: while it is there, it is among the others.
    const startsNew = isOpen && chats !== undefined && rows.every((row) => row.kind !== "attached");
    const targets: AskTarget[] = [
        // A chat can be linked in two ways.
        ...new Map(rows.map(({ threadId, title }) => [threadId, { id: threadId, label: title }])).values(),
        ...(startsNew ? [{ id: NEW_CHAT, isDisabled: stale || work.isPending, label: t`New chat` }] : []),
    ];
    const canAsk = url !== undefined && targets.length > 0;
    const open = useMemo(
        () =>
            canAsk
                ? (next: AskedFile) => {
                      setFile(next);
                      setIsShown(true);
                  }
                : undefined,
        [canAsk],
    );

    return (
        <AskAboutFileContext value={open}>
            {children}
            {file !== null && url !== undefined && (
                <Suspense fallback={null}>
                    <AskAboutFileDialog
                        asking={{
                            ask: ({ label, text }, target) => {
                                if (target === NEW_CHAT) {
                                    void work.run((threadId) => prefillComposer(threadId, text, label));
                                } else if (target !== undefined) {
                                    prefillComposer(target, text, label);
                                    void navigate({ params: { threadId: target }, to: "/chat/$threadId" });
                                }
                            },
                            quote: (path: string, range: DiffLineRange) => quotePullRequestLines({ sha: file.sha, url }, path, range),
                            targets,
                        }}
                        error={work.error}
                        isOpening={work.isPending}
                        onOpenChange={setIsShown}
                        open={isShown}
                        patch={file.patch}
                        path={file.path}
                    />
                </Suspense>
            )}
        </AskAboutFileContext>
    );
};

export default AskAboutPullRequest;
