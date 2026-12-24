import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { skipToken, useIsMutating, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useMemo } from "react";

import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import type { RunnerMatch } from "../lib/runner-filter";
import { CLOUD_RUNNER } from "../lib/runner-filter";
import { useThreadListUIStore } from "../stores/thread-list-ui-store";

/** How long an answer is shown before a new look at the computer's chats asks again. */
const STALE_MS = 30_000;

export interface RunnerFilterResult extends RunnerMatch {
    /** The computer's chats are on their way: an empty list says nothing yet. */
    isPending: boolean;
    /** The computer's chats as list rows: some lie past the sidebar's page. */
    threads: ReadonlyArray<{ _id: string }>;
}

/**
 * The sidebar's "Runs on" filter, with the chosen computer's chats. The read is not live (a running agent's reports would re-run it
 * all day), so it is made again when a chat starts running on a computer or stops (`hostThreadKey`), after anything this window
 * changes (a chat past the sidebar's page, archived, renamed or locked, is in no live read), and every half minute.
 */
export const useRunnerFilter = (hostThreadKey: string): RunnerFilterResult => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const filter = useThreadListUIStore((state) => state.selectedRunner);
    const setSelectedRunner = useThreadListUIStore((state) => state.setSelectedRunner);
    const deviceId = filter === undefined || filter === CLOUD_RUNNER ? undefined : filter;
    const queryClient = useQueryClient();
    const isChanging = useIsMutating() > 0;
    const options = crpc.acp.computer_threads.listComputerThreads.queryOptions(deviceId === undefined ? skipToken : { deviceId: deviceId as Id<"devices"> });
    const { data, isError, refetch } = useQuery({
        ...options,
        refetchInterval: STALE_MS,
        staleTime: STALE_MS,
    });

    useEffect(() => {
        if (deviceId !== undefined && !isChanging) {
            void refetch();
        }
    }, [deviceId, hostThreadKey, isChanging, refetch]);

    const forget = useEffectEvent(() => {
        queryClient.removeQueries({ exact: true, queryKey: options.queryKey });
    });

    // A filter that cannot be answered is taken off, not left to show another computer's chats as this one's.
    useEffect(() => {
        if (!isError || deviceId === undefined) {
            return;
        }

        showError(t`This computer's chats could not be loaded, so the filter was removed.`);
        setSelectedRunner(undefined);
        // The failure goes with it, or choosing the same computer again would read as failed before it was asked.
        forget();
    }, [deviceId, isError, setSelectedRunner, t]);

    return useMemo(() => {
        const threads = deviceId === undefined ? [] : (data?.threads ?? []);

        return {
            filter,
            isPending: deviceId !== undefined && data === undefined,
            threadIds: deviceId === undefined || data === undefined ? undefined : new Set(threads.map((thread) => String(thread._id))),
            threads,
        };
    }, [data, deviceId, filter]);
};
