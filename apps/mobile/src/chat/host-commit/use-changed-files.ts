import { useEffect, useState } from "react";

import { withCatch } from "@/lib/guarded";
import { settleQuietly } from "@/offline/quietly";

import type { CommitClient } from "./api";
import { readChangedFiles } from "./api";

export type FilesState = { kind: "failed" } | { kind: "reading" } | { kind: "ready"; olderUnread: boolean; paths: string[] };

/**
 * The files the chat's turns changed, read when `isActive` (the sheet is open) and again on `reread`. Kept in the screen's state only: a path is the person's
 * repository's, so it never reaches the offline copy, a draft or a notification. A read for another chat or an earlier try is dropped.
 */
export const useChangedFiles = (client: () => CommitClient, threadId: string, isActive: boolean): { files: FilesState; reread: () => void } => {
    const [files, setFiles] = useState<FilesState>({ kind: "reading" });
    const [tick, setTick] = useState(0);

    useEffect(() => {
        if (!isActive) {
            return undefined;
        }

        let isCurrent = true;

        const read = async () => {
            const answer = await withCatch(
                async () => await readChangedFiles(client(), threadId),
                () => undefined,
            );

            if (isCurrent) {
                setFiles(answer === undefined ? { kind: "failed" } : { kind: "ready", olderUnread: answer.olderUnread, paths: answer.paths });
            }
        };

        setFiles({ kind: "reading" });
        settleQuietly(read());

        return () => {
            isCurrent = false;
        };
        // `client` answers the one client of the app.
    }, [isActive, tick, threadId]);

    return { files, reread: () => setTick((before) => before + 1) };
};
