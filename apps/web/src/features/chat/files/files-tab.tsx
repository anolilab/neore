import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { skipToken, useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import type { FC } from "react";
import { useEffect, useRef, useState } from "react";

import { isDocumentOpen, isHostPreviewFile, useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { BLOCKED_PDF_NOTICE_ID } from "@/features/chat/use-blocked-pdf-notice";
import { isDeviceOnline } from "@/features/devices/lib/device-relay";
import { useCRPC } from "@/lib/lunora/crpc";
import { supportsHostFiles } from "@/lib/native/device-bridge";
import { showWarning } from "@/lib/toast";

import { attempt, useFilesClient } from "./files-client";
import { bumpFilesEpoch, useFilesEpoch } from "./files-epoch";
import type { FilesBlock } from "./files-model";
import { baseName } from "./files-model";
import { FilesBlockedCard, FilesCard } from "./files-notice";
import FilesTree from "./files-tree";

/** Letters typed before a search starts, and the pause after the last one: the core serves one search at a time. */
const MIN_QUERY_LENGTH = 2;
const SEARCH_DEBOUNCE_MS = 250;
const ONLINE_RECHECK_MS = 30_000;

const useNow = (): number => {
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), ONLINE_RECHECK_MS);

        return () => clearInterval(timer);
    }, []);

    return now;
};

interface Hits {
    paths: string[];
    /** The search these paths answer: a result for an older one is never shown. */
    query: string;
    truncated: boolean;
}

/**
 * The Files tab of a coding thread: a tree of the agent's folder, a search by file name, and a button that reads the folder again. The
 * files are on the person's computer and come only from the desktop app (`files-client.ts`); every other place shows why not. A path
 * and a result stay in this component's state, and a chosen file is shown by the canvas panel (`host-file-panel.tsx`).
 */
const FilesTab: FC<{ threadId: string }> = ({ threadId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const client = useFilesClient(threadId);
    const epoch = useFilesEpoch(threadId);
    const now = useNow();
    const { data: hostSession, isSuccess: hasHostAnswer } = useQuery(crpc.acp.functions.getHostSession.queryOptions({ threadId }));
    const devices = useQuery(crpc.devices.functions.listDevices.queryOptions(hostSession ? {} : skipToken));
    const [block, setBlock] = useState<FilesBlock | undefined>(undefined);
    const [query, setQuery] = useState("");
    const [hits, setHits] = useState<Hits | undefined>(undefined);
    const openRel = useChatUIStore((state) =>
        state.previewFile !== null && isHostPreviewFile(state.previewFile) && state.previewFile.threadId === threadId ? state.previewFile.rel : undefined,
    );
    const liveStream = hostSession?.liveStreamId;
    const lastLiveStream = useRef<string | undefined>(undefined);
    const trimmed = query.trim();

    // A turn's end reads the folder again: the agent has just written to it.
    useEffect(() => {
        if (lastLiveStream.current !== undefined && liveStream === undefined) {
            bumpFilesEpoch(threadId);
        }

        lastLiveStream.current = liveStream;
    }, [liveStream, threadId]);

    // The search waits for a pause in typing; an answer to an older query is dropped.
    useEffect(() => {
        if (trimmed.length < MIN_QUERY_LENGTH) {
            return undefined;
        }

        let cancelled = false;
        const timer = setTimeout(async () => {
            const result = await attempt(async () => await client.search(trimmed));

            if (cancelled) {
                return;
            }

            if (result.block !== undefined) {
                setBlock(result.block);

                return;
            }

            setHits({ paths: result.value.paths ?? [], query: trimmed, truncated: result.value.truncated === true });
        }, SEARCH_DEBOUNCE_MS);

        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [client, epoch, trimmed]);

    const openFile = (rel: string, opener: HTMLElement) => {
        const state = useChatUIStore.getState();

        // Its editor may hold edits that are not saved yet, and nothing reports them: the panel does not replace it.
        if (isDocumentOpen(state)) {
            showWarning(t`Close the open document to view this file in the panel.`, { duration: Infinity, id: BLOCKED_PDF_NOTICE_ID });

            return;
        }

        state.openPreviewFile({ opener, rel, threadId });
    };

    const device = devices.data?.find((candidate) => candidate._id === hostSession?.deviceId);
    let shown: FilesBlock | undefined = block;

    if (!supportsHostFiles()) {
        shown = "not_desktop";
    } else if (hasHostAnswer && hostSession === null) {
        shown = "ended";
    } else if (device !== undefined && !isDeviceOnline(device.lastSeenAt, now)) {
        shown = "offline";
    }

    // Nothing asks the computer until the session and the computer are known: a tab for an offline computer or an ended session shows that,
    // and the first-read question never appears for it.
    if (supportsHostFiles() && (!hasHostAnswer || (hostSession && devices.isPending))) {
        return <p className="text-muted-foreground p-3 text-xs">{t`Loading…`}</p>;
    }

    // A rate limit passes by itself: it is said above the tree, which stays.
    const blocking = shown === "rate_limited" ? undefined : shown;

    if (blocking !== undefined) {
        return (
            <div className="flex flex-col gap-2 p-1">
                <FilesBlockedCard block={blocking} />
                {blocking !== "not_desktop" && (
                    <Button
                        onClick={() => {
                            setBlock(undefined);
                            bumpFilesEpoch(threadId);
                        }}
                        size="sm"
                        variant="ghost"
                    >
                        {t`Try again`}
                    </Button>
                )}
            </div>
        );
    }

    const current = hits?.query === trimmed && trimmed.length >= MIN_QUERY_LENGTH ? hits : undefined;

    return (
        <div className="flex h-full min-h-0 flex-col gap-2 p-1">
            <div className="flex items-center gap-1.5">
                <Input
                    aria-label={t`Search files by name`}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder={t`Search files by name`}
                    size="sm"
                    spellCheck={false}
                    type="search"
                    value={query}
                />
                <Button
                    aria-label={t`Reload the files`}
                    onClick={() => {
                        setBlock(undefined);
                        bumpFilesEpoch(threadId);
                    }}
                    size="icon"
                    variant="ghost"
                >
                    <RefreshCw aria-hidden="true" />
                </Button>
            </div>
            {shown === "rate_limited" && <p className="text-muted-foreground px-1 text-xs">{t`Too many requests. Wait a moment, then reload.`}</p>}
            <div className="min-h-0 flex-1 overflow-y-auto">
                {trimmed.length >= MIN_QUERY_LENGTH ? (
                    <div>
                        {current === undefined && <p className="text-muted-foreground px-2 py-1 text-xs">{t`Searching…`}</p>}
                        {current !== undefined && current.paths.length === 0 && (
                            <FilesCard detail={t`Try part of the name, in order.`} title={t`No file matches`} />
                        )}
                        {current !== undefined && current.paths.length > 0 && (
                            <ul aria-label={t`Search results`}>
                                {current.paths.map((rel) => (
                                    <li key={rel}>
                                        <button
                                            className="hover:bg-accent focus-visible:ring-ring flex min-h-8 w-full flex-col items-start rounded-md px-2 py-1 text-start text-xs outline-none focus-visible:ring-2 pointer-coarse:min-h-11"
                                            onClick={(event) => openFile(rel, event.currentTarget)}
                                            type="button"
                                        >
                                            <span className="max-w-full truncate font-medium">{baseName(rel)}</span>
                                            <span className="text-muted-foreground max-w-full truncate">{rel}</span>
                                        </button>
                                    </li>
                                ))}
                            </ul>
                        )}
                        {current?.truncated === true && (
                            <p className="text-muted-foreground px-2 py-1 text-xs">{t`More files match. Type more of the name to narrow the list.`}</p>
                        )}
                    </div>
                ) : (
                    <FilesTree client={client} epoch={epoch} onBlock={setBlock} onOpen={openFile} openRel={openRel} />
                )}
            </div>
        </div>
    );
};

export default FilesTab;
