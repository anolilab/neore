import { useEffect, useState } from "react";

import { withCatch } from "@/lib/guarded";
import { getClient } from "@/lib/lunora";
import { useOffline } from "@/offline/offline-context";

import type { Computer } from "./api";
import { readComputers } from "./api";

/** A computer counts as online for 75 s after its heartbeat, so the list is read well within that. */
const REFRESH_MS = 15_000;

export interface ComputersRead {
    at: number;
    computers: Computer[];
}

/**
 * The person's computers, read now and every 15 s while `canRead`, and again when the connection returns (`refreshTick`). A good read is reported, which is what
 * lets the write controls on after a reconnect. `hasFailed` is true while the last read failed.
 */
export const useComputersRead = (canRead: boolean): { hasFailed: boolean; read: ComputersRead | undefined } => {
    const { refreshTick, reportRead } = useOffline();
    const [read, setRead] = useState<ComputersRead>();
    const [hasFailed, setHasFailed] = useState(false);

    useEffect(() => {
        if (!canRead) {
            return undefined;
        }

        let isActive = true;
        const refresh = async () => {
            const at = Date.now();
            const computers = await withCatch(
                async () => await readComputers(getClient()),
                () => undefined,
            );

            if (!isActive) {
                return;
            }

            setHasFailed(computers === undefined);

            if (computers !== undefined) {
                setRead({ at, computers });
                reportRead("succeeded");
            }
        };
        const timer = setInterval(refresh, REFRESH_MS);

        refresh();

        return () => {
            isActive = false;
            clearInterval(timer);
        };
    }, [canRead, refreshTick, reportRead]);

    return { hasFailed, read };
};
