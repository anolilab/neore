import { useEffect, useRef, useState } from "react";

import { useAuth } from "@/auth/auth-state";
import { getClient } from "@/lib/lunora";
import { useLive } from "@/lib/use-live";
import { useOffline } from "@/offline/offline-context";

import { confirmOnTick } from "./confirm-project";
import type { Live } from "./live-follow";
import type { ProjectRow, ProjectThreadRow } from "./projects-api";
import { watchProject, watchProjects, watchProjectThreads } from "./projects-api";

export const useProjects = (): Live<ProjectRow> => useLive((onRows, onError) => watchProjects(getClient(), onRows, onError), "projects");

/** One project by id, so its model is known even past the first page of the list. `rows` is `[]` once it is known to be missing. */
export const useProject = (projectId: string): Live<ProjectRow> =>
    useLive((onRows, onError) => watchProject(getClient(), projectId, onRows, onError), `project:${projectId}`);

export const useProjectThreads = (projectId: string): Live<ProjectThreadRow> =>
    useLive((onRows, onError) => watchProjectThreads(getClient(), projectId, onRows, onError), `threads:${projectId}`);

export interface ProjectConfirmState {
    /** The server says the project is gone or not shared, while the live rows still show it. Its new-chat control stays off. */
    gone: boolean;
    /** The server's refusal of the last read, while the connection is still unconfirmed. */
    refusal: string | undefined;
}

/** What the last reads showed: a missing project, kept against the live rows it was read with, and the latest refusal. */
interface ConfirmShown {
    gone?: { rows: unknown; scope: string };
    refusal?: { epoch: string; message: string; scope: string };
}

/**
 * Write controls wait while a reconnect is unconfirmed. A reconnect that only resumes the project's subscription never
 * answers it, so the screen asks the server about its own project once per refresh tick while it waits, and again when a
 * new token is minted (a tick can come before the renewal lands). What a read showed is kept with the scope it was read
 * for, and a "gone" answer holds only for the live rows it was read against: a newer live answer replaces it.
 */
export const useProjectConfirm = (projectId: string, liveRows: unknown): ProjectConfirmState => {
    const { hasToken, status, tokenSerial, user } = useAuth();
    const { isChecking, isOffline, refreshTick, reportRead } = useOffline();
    const scope = status === "signed-in" && hasToken && user ? `${user.id}:confirm:${projectId}` : undefined;
    const [shown, setShown] = useState<ConfirmShown>({});
    // The read decides from the state at the tick it runs on; the tick's own render is the one that holds it.
    const connection = useRef({ isChecking, isOffline, liveRows });
    // The abort of the read in flight: the connection dropping while it is out aborts it.
    const readAbortRef = useRef<AbortController | undefined>(undefined);
    // One reconnect (a refresh tick) or one minted token. A refusal describes only the epoch it was read in.
    const epoch = `${refreshTick}:${tokenSerial}`;

    useEffect(() => {
        connection.current = { isChecking, isOffline, liveRows };
    });

    useEffect(() => {
        const { isChecking: checking, isOffline: offline, liveRows: startRows } = connection.current;

        if (scope === undefined || !checking || offline) {
            return undefined;
        }

        // The rows are those on screen when the read starts: rows that arrive while it runs are newer than its answer.
        // Going offline aborts this read (`readAbortRef`), so a late answer cannot clear the offline state.
        const readAbort = new AbortController();

        readAbortRef.current = readAbort;
        const reading = confirmOnTick({
            client: getClient(),
            interrupt: readAbort.signal,
            projectId,
            reportRead,
            show: (view) => {
                setShown((current) => {
                    if (view === undefined) {
                        return {};
                    }

                    // A refusal leaves a "gone" result alone: it is evidence about the rows, not about the connection.
                    if (view.kind === "refused") {
                        return { ...current, refusal: { epoch, message: view.message, scope } };
                    }

                    return { gone: { rows: startRows, scope }, refusal: undefined };
                });
            },
        });

        return reading;
    }, [epoch, projectId, reportRead, scope]);

    useEffect(() => {
        if (isOffline) {
            readAbortRef.current?.abort();
        }
    }, [isOffline]);

    // "Gone" holds for the live rows it was read against: newer live rows supersede it, a refusal does not.
    const isGone = shown.gone !== undefined && shown.gone.scope === scope && shown.gone.rows === liveRows;
    // A refusal stops describing the connection once it is confirmed, or once a later reconnect or token starts a new epoch.
    const isRefusalCurrent = shown.refusal !== undefined && shown.refusal.scope === scope && isChecking && shown.refusal.epoch === epoch;

    return { gone: isGone, refusal: isRefusalCurrent ? shown.refusal?.message : undefined };
};
