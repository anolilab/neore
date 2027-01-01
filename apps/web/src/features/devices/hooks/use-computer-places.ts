import { skipToken, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import type { ComputerChoice, ComputerObstacle, ComputerPlace, SavedComputer } from "../lib/computer-places";
import { computerObstacle, computerPlacesOf } from "../lib/computer-places";

export interface ComputerPlaces {
    hasFailed: boolean;
    isLoading: boolean;
    obstacle: ComputerObstacle | undefined;
    places: ComputerPlace[];
}

/** Where the work can go, read live: a switch that goes off while the form is open is seen there. */
export const useComputerPlaces = ({
    byWebhook = false,
    choice,
    isWanted,
    saved,
}: {
    byWebhook?: boolean;
    choice: ComputerChoice | undefined;
    isWanted: boolean;
    saved: SavedComputer | null;
}): ComputerPlaces => {
    const crpc = useCRPC();
    // Whether a computer is there is said as of the opening, as the rest of the form.
    const [openedAt] = useState(() => Date.now());
    const { data, isError, isPending } = useQuery(crpc.devices.functions.listDevices.queryOptions(isWanted ? {} : skipToken));
    const places = data === undefined ? [] : computerPlacesOf(data, saved, openedAt, byWebhook);

    return { hasFailed: isError, isLoading: isPending, obstacle: isWanted && data !== undefined ? computerObstacle(places, choice, saved) : undefined, places };
};
