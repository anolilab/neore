import { skipToken, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import type { ComputerPlace } from "../lib/computer-places";
import { computerPlacesOf } from "../lib/computer-places";
import type { BoardTask } from "../lib/task-board";

export interface ComputerPlaces {
    hasFailed: boolean;
    isLoading: boolean;
    places: ComputerPlace[];
}

/** Where a task on a computer can go, read live: a switch that goes off while the form is open is seen there. `saved`: the task's own. */
export const useComputerPlaces = (isWanted: boolean, saved: BoardTask["computerAgent"]): ComputerPlaces => {
    const crpc = useCRPC();
    // Whether a computer is there is said as of the opening, as the rest of the form.
    const [openedAt] = useState(() => Date.now());
    const { data, isError, isPending } = useQuery(crpc.devices.functions.listDevices.queryOptions(isWanted ? {} : skipToken));

    return { hasFailed: isError, isLoading: isPending, places: data === undefined ? [] : computerPlacesOf(data, saved, openedAt) };
};
