import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { getClient } from "@/lib/lunora";
import { useLive } from "@/lib/use-live";
import { useOffline, useWriteControl } from "@/offline/offline-context";
import { settleQuietly } from "@/offline/quietly";

import type { SkillRow, SkillsWatch } from "./skills-api";
import { applyPending, setSkillEnabled, settlePending, watchSkills } from "./skills-api";

export interface SkillsState {
    /** The server's refusal of the last switch, until the next one. */
    actionError: string | undefined;
    /** Why the switches are off (offline or checking the connection), or `undefined` when they work. */
    disabledReason: string | undefined;
    /** The live list's own error. */
    error: string | undefined;
    /** Skills with a switch in flight: their switch waits for the server. */
    pendingIds: ReadonlySet<string>;
    /** Every skill, with a switch just flipped held in its new position. `undefined` until the first answer. */
    rows: SkillRow[] | undefined;
    toggle: (skill: SkillRow, isEnabled: boolean) => void;
}

/** Every skill of this account, live, and the switch that turns one on or off. */
export const useSkills = (): SkillsState => {
    const watchRef = useRef<SkillsWatch | undefined>(undefined);
    const { error, rows } = useLive<SkillRow>((onRows, onError) => {
        const watch = watchSkills(getClient(), onRows, onError);

        watchRef.current = watch;

        return () => {
            watch();

            if (watchRef.current === watch) {
                watchRef.current = undefined;
            }
        };
    }, "skills:all");
    const { refreshTick } = useOffline();
    const control = useWriteControl("control");
    const [pending, setPending] = useState<Readonly<Record<string, boolean>>>({});
    const [actionError, setActionError] = useState<string | undefined>(undefined);

    // A skill created or deleted while off moves no live frame, so a reconnect reads the list again.
    useEffect(() => {
        watchRef.current?.refresh();
    }, [refreshTick]);

    useEffect(() => {
        if (rows !== undefined) {
            setPending((current) => settlePending(rows, current));
        }
    }, [rows]);

    const shown = useMemo(() => {
        if (rows === undefined) {
            return undefined;
        }

        return applyPending(rows, pending);
    }, [pending, rows]);

    const toggle = useCallback(
        (skill: SkillRow, isEnabled: boolean) => {
            if (control.disabled || pending[skill.id] !== undefined) {
                return;
            }

            setActionError(undefined);
            setPending((current) => {
                return { ...current, [skill.id]: isEnabled };
            });
            settleQuietly(async () => {
                const message = await setSkillEnabled(getClient(), skill.id, isEnabled);

                if (message === undefined) {
                    watchRef.current?.refresh();

                    return;
                }

                setPending(({ [skill.id]: _dropped, ...rest }) => rest);
                setActionError(message);
            });
        },
        [control.disabled, pending],
    );

    const pendingIds = useMemo(() => new Set(Object.keys(pending)), [pending]);

    return { actionError, disabledReason: control.reason, error, pendingIds, rows: shown, toggle };
};
