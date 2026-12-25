import { deleteItemAsync, getItemAsync, setItemAsync } from "expo-secure-store";

import { getClient } from "../lib/lunora";
import { createTravelCheck } from "./travel-check";

/** The travel check on this phone. The rules live in `travel-check.ts`, which takes the store and the client so it tests without them. */
export const travelZone = createTravelCheck({
    client: getClient,
    deviceZone: () => new Intl.DateTimeFormat().resolvedOptions().timeZone,
    now: () => Date.now(),
    store: { deleteItem: deleteItemAsync, getItem: getItemAsync, setItem: setItemAsync },
});
