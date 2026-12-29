import { useEffect, useRef, useState } from "react";

import { useAuth } from "@/auth/auth-state";
import { withCatch, withFinally } from "@/lib/guarded";
import { getClient } from "@/lib/lunora";
import { useOffline, useWriteControl } from "@/offline/offline-context";

import type { ChoiceRead, ChoiceSource, SaveFailure } from "./api";
import { saveFailureOf } from "./api";
import type { ServerOption } from "./catalog";
import { choosableKeys, withToggled } from "./catalog";

type View = { kind: "error"; scope: string } | { kind: "ready"; read: ChoiceRead; saved: string[] | undefined; scope: string };

export interface ToolChoiceState {
    /** Switch between "every server" (no list) and "only these" (every server a key can name alone, to start from). */
    changeMode: (mode: "all" | "only") => void;
    /** Why the last save failed; cleared by the next one. */
    failure: SaveFailure | undefined;
    /** The controls are off: offline, checking the connection, or a save in flight (a second change is built on the list being saved). */
    isBlocked: boolean;
    options: ServerOption[];
    reason: string | undefined;
    retry: () => void;
    /** What the screen shows: the list being saved while a save is out, else the saved one. `undefined` = every server. */
    shown: string[] | undefined;
    status: "error" | "loading" | "ready";
    toggle: (key: string, isOn: boolean) => void;
}

/** One read of the choice and what it could name, as the view it makes: a failed read is an error view, never "everything". */
const readView = async (source: ChoiceSource, projectId: string, userId: string, scope: string): Promise<View> =>
    await withCatch(
        async (): Promise<View> => {
            const read = await source.read(getClient(), projectId, userId);

            return { kind: "ready", read, saved: read.saved, scope };
        },
        (): View => { return { kind: "error", scope }; },
    );

/**
 * One of the signed-in person's choices for a project (`source`: its servers and apps, or its skills): read from the server on open and again after each reconnect (`refreshTick`), so a
 * change is built on what the server holds now (choice, saved servers, connected apps; any failed first read is an error with a
 * retry, never "every server"), saved at every change as one online-only call. A change waits for the one before it
 * to answer, so it is always built on the list that was saved. Nothing is kept on the phone: a key holds a server's address.
 */
export const useToolChoice = (projectId: string, source: ChoiceSource): ToolChoiceState => {
    const { hasToken, status, user } = useAuth();
    const { refreshTick, reportRead } = useOffline();
    const control = useWriteControl("manage");
    const userId = status === "signed-in" && hasToken ? user?.id : undefined;
    const scope = userId ? `${userId}:${projectId}` : undefined;
    const [view, setView] = useState<View | undefined>(undefined);
    const [attempt, setAttempt] = useState(0);
    const [target, setTarget] = useState<{ keys: string[] | undefined } | undefined>(undefined);
    const [failure, setFailure] = useState<SaveFailure | undefined>(undefined);
    // Set at the press itself: `target` is state, so two presses in one frame would both read it unset and send two saves from the same list.
    const isSaving = useRef(false);
    // Saves that have ended. A read that began before one ended, or while one was out, may hold the list from before it: it paints nothing.
    const savesEnded = useRef(0);

    useEffect(() => {
        if (scope === undefined || userId === undefined) {
            return undefined;
        }

        let isCancelled = false;
        const load = async () => {
            const endedAtStart = savesEnded.current;
            const wasSaving = isSaving.current;
            const next = await readView(source, projectId, userId, scope);

            if (isCancelled) {
                return;
            }

            // The read answered, so the connection is proven even when its list is not used.
            if (wasSaving || isSaving.current || savesEnded.current !== endedAtStart) {
                if (next.kind === "ready") {
                    reportRead("succeeded");
                }

                return;
            }

            // A read that fails after a good one (a reconnect's) leaves what is shown: its refusal is not a choice.
            setView((previous) => {
                if (next.kind === "error" && previous?.kind === "ready" && previous.scope === next.scope) {
                    return previous;
                }

                return next;
            });

            // An answered read proves the connection, which lets the write controls back on after a reconnect.
            if (next.kind === "ready") {
                reportRead("succeeded");
            }
        };

        load();

        return () => {
            isCancelled = true;
        };
    }, [attempt, projectId, refreshTick, reportRead, scope, source, userId]);

    const current = view !== undefined && view.scope === scope ? view : undefined;
    const isBlocked = control.disabled || target !== undefined || current?.kind !== "ready";
    const options = current?.kind === "ready" ? current.read.options : [];

    const save = async (keys: string[] | undefined) => {
        if (target !== undefined || control.disabled || isSaving.current || current?.kind !== "ready") {
            return;
        }

        const savedScope = current.scope;

        isSaving.current = true;
        setTarget({ keys });
        setFailure(undefined);

        await withFinally(
            async () => {
                await withCatch(
                    async () => {
                        await source.save(getClient(), projectId, keys);
                        setView((previous) => {
                            if (previous?.kind === "ready" && previous.scope === savedScope) {
                                return { ...previous, saved: keys };
                            }

                            return previous;
                        });
                    },
                    (error) => setFailure(saveFailureOf(error)),
                );
            },
            () => {
                isSaving.current = false;
                savesEnded.current += 1;
                setTarget(undefined);
            },
        );
    };

    const saved = current?.kind === "ready" ? current.saved : undefined;
    const shown = target === undefined ? saved : target.keys;

    return {
        changeMode: (mode) => {
            if ((mode === "only") === (shown === undefined)) {
                save(mode === "all" ? undefined : choosableKeys(options));
            }
        },
        failure,
        isBlocked,
        options,
        reason: control.reason,
        retry: () => {
            setView(undefined);
            setAttempt((count) => count + 1);
        },
        shown,
        status: current === undefined ? "loading" : current.kind,
        toggle: (key, isOn) => {
            save(withToggled(shown, key, isOn));
        },
    };
};
