import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { getClient } from "@/lib/lunora";
import { useLive } from "@/lib/use-live";
import { useOffline, useWriteControl } from "@/offline/offline-context";
import { settleQuietly } from "@/offline/quietly";

import type { PendingSwitches } from "./pending-switches";
import { applyPending, dropPending, settlePending } from "./pending-switches";
import type { SkillRow, SkillsWatch } from "./skills-api";
import { setSkillEnabled, watchSkills } from "./skills-api";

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
    const { refreshTick, reportRead } = useOffline();
    const watchRef = useRef<SkillsWatch | undefined>(undefined);
    const { error, rows } = useLive<SkillRow>((onRows, onError) => {
        const watch = watchSkills(getClient(), onRows, onError, reportRead);

        watchRef.current = watch;

        return () => {
            watch();

            if (watchRef.current === watch) {
                watchRef.current = undefined;
            }
        };
    }, "skills:all");
    const control = useWriteControl("control");
    const [pending, setPending] = useState<PendingSwitches>({});
    const [actionError, setActionError] = useState<string | undefined>(undefined);

    // A skill created or deleted while off moves no live frame, so a reconnect reads the list again. The tick the screen
    // opened on is not one: the subscription's first frame reads the list.
    const seenTick = useRef(refreshTick);

    useEffect(() => {
        if (seenTick.current === refreshTick) {
            return;
        }

        seenTick.current = refreshTick;
        settleQuietly(watchRef.current?.refresh());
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
                    // The list read after the write is the truth either way: when it fails, the switch is released
                    // instead of waiting for a frame that may not come.
                    await watchRef.current?.refresh();
                } else {
                    setActionError(message);
                }

                setPending((current) => dropPending(current, skill.id));
            });
        },
        [control.disabled, pending],
    );

    const pendingIds = useMemo(() => new Set(Object.keys(pending)), [pending]);

    return { actionError, disabledReason: control.reason, error, pendingIds, rows: shown, toggle };
};
