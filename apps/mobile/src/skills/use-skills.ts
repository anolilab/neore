import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useAuth } from "@/auth/auth-state";
import { getClient } from "@/lib/lunora";
import { useLive } from "@/lib/use-live";
import { useOffline, useWriteControl } from "@/offline/offline-context";
import { settleQuietly } from "@/offline/quietly";

import type { PendingSwitches } from "./pending-switches";
import { applyPending, dropPending } from "./pending-switches";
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

interface ActionState {
    error?: string;
    pending: PendingSwitches;
    /** The account the switches and the refusal belong to. */
    userId: string | undefined;
}

const NO_PENDING: PendingSwitches = {};

/** One write is done: release its switch and keep its refusal, unless the account changed meanwhile and the state is another's. */
const settleSwitch = (current: ActionState, owner: string | undefined, skillId: string, message: string | undefined): ActionState => {
    if (current.userId !== owner) {
        return current;
    }

    return { error: message ?? current.error, pending: dropPending(current.pending, skillId), userId: owner };
};

/** Every skill of this account, live, and the switch that turns one on or off. */
export const useSkills = (): SkillsState => {
    const { refreshTick, reportRead } = useOffline();
    const watchRef = useRef<SkillsWatch | undefined>(undefined);
    const { error, rows } = useLive<SkillRow>((onRows, onError) => {
        const watch = watchSkills(getClient(), onRows, onError, () => reportRead("failed"));

        watchRef.current = watch;

        return () => {
            watch();

            if (watchRef.current === watch) {
                watchRef.current = undefined;
            }
        };
    }, "skills:all");
    const control = useWriteControl("control");
    const userId = useAuth().user?.id;
    // The switches in flight and the last refusal belong to the account that flipped them: another account signed in on
    // this screen sees none of them, and a write that finishes after the account changed does not touch the new one's.
    const [action, setAction] = useState<ActionState>({ pending: {}, userId });
    const isOwn = action.userId === userId;
    const pending = isOwn ? action.pending : NO_PENDING;
    const actionError = isOwn ? action.error : undefined;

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

    const shown = useMemo(() => {
        if (rows === undefined) {
            return undefined;
        }

        return applyPending(rows, pending);
    }, [pending, rows]);

    // The switches whose write is in flight, kept outside React state: two flips can reach `toggle` before the screen
    // re-renders, and both would read the same `pending`.
    const inFlight = useRef(new Set<string>());
    const toggle = useCallback(
        (skill: SkillRow, isEnabled: boolean) => {
            const key = `${userId ?? ""}:${skill.id}`;

            if (control.disabled || pending[skill.id] !== undefined || inFlight.current.has(key)) {
                return;
            }

            inFlight.current.add(key);

            // The list read that follows the write belongs to the watch the flip started on: after an account change the
            // watch is another account's, and a late answer must not read for it.
            const watch = watchRef.current;

            // The switch stays held until its own write is done, whatever lists arrive meanwhile: an older read that happens
            // to match must not free it for a second write that could finish first.
            setAction((current) => {
                return { pending: { ...current.userId === userId ? current.pending : NO_PENDING, [skill.id]: isEnabled }, userId };
            });
            const write = async () => {
                const message = await setSkillEnabled(getClient(), skill.id, isEnabled);

                if (message === undefined && watchRef.current === watch) {
                    // The list read after the write is the truth either way: when it fails, the switch is released
                    // instead of waiting for a frame that may not come.
                    await watch?.refresh();
                }

                setAction((current) => settleSwitch(current, userId, skill.id, message));
            };

            settleQuietly(
                // `finally` on the promise, not a `try` block: the React Compiler skips a hook that has one.
                // eslint-disable-next-line unicorn/prefer-await -- see above
                write().finally(() => {
                    inFlight.current.delete(key);
                }),
            );
        },
        [control.disabled, pending, userId],
    );

    const pendingIds = useMemo(() => new Set(Object.keys(pending)), [pending]);

    return { actionError, disabledReason: control.reason, error, pendingIds, rows: shown, toggle };
};
