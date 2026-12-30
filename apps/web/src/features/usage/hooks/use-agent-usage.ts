import { skipToken, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { keepAcrossDayTurn, useUsageToday } from "@/features/settings/hooks/use-usage-today";
import { periodStart } from "@/features/settings/lib/usage-activity";
import { useCRPC } from "@/lib/lunora/crpc";

/** Asked for from this day on, the backend has no row to read: the answer is only which computers report. */
const NO_DAYS = "9999-12-31";

/** One-shot reads: a computer writes to its row and to the days every few minutes, and a live query would run again each time. */
const REFRESH = { refetchInterval: 5 * 60_000, staleTime: 2 * 60_000 } as const;

/**
 * What the person's coding agents used on their own computers over the last `days` days, on all of them or on the picked one. Whether any computer reports
 * is a small question of its own, asked as the page opens; the days are read only while the tab is open (`isOpen`).
 */
export const useAgentUsage = (days: number, isOpen: boolean) => {
    const { getAgentUsage } = useCRPC().agent_usage.functions;
    const { failed, today, zone } = useUsageToday();
    const { refetch: refetchSettings } = useUserSettings();
    const [picked, setPicked] = useState<string | undefined>();
    const { data: known, isError: isUnknown } = useQuery({ ...getAgentUsage.queryOptions({ fromDate: NO_DAYS }, { live: false }), ...REFRESH });
    const computers = known?.computers ?? [];
    // A computer that no longer reports leaves the choice, and with it the picked place.
    const deviceId = computers.find((computer) => computer.deviceId === picked)?.deviceId;
    const fromDate = isOpen && today !== undefined ? periodStart(today, days) : undefined;
    const daysQuery = getAgentUsage.queryOptions(fromDate === undefined ? skipToken : { fromDate, ...(deviceId !== undefined && { deviceId }) }, {
        live: false,
    });
    const query = useQuery({ ...keepAcrossDayTurn(daysQuery, `agents:${zone}:${String(days)}:${deviceId ?? ""}`), ...REFRESH });

    return {
        computers,
        data: query.data,
        deviceId,
        isError: failed || query.isError,
        pickComputer: setPicked,
        /** Reads again what failed: the account's settings, which hold the time zone of its days, or the days. */
        refetch: today === undefined ? refetchSettings : query.refetch,
        /** Whether a computer reports; `undefined` until that is known. An answer that failed counts as none. */
        reports: known === undefined && !isUnknown ? undefined : computers.length > 0,
        today,
    };
};
