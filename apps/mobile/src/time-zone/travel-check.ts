import type { LunoraClient } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { TravelMemory } from "@neore/client-runtime";
import { EMPTY_TRAVEL_MEMORY, parseTravelMemory, travelAction, withDismissedZone } from "@neore/client-runtime";

import type { KeyValueStore } from "../chat/last-thread-storage";
import { createSerialQueue } from "../lib/serial-queue";

export const TRAVEL_ZONE_KEY = "neore.mobile.travel-zone";

/** The slice of the client this uses, so tests can fake it. */
export type TravelClient = Pick<LunoraClient, "mutation" | "query">;

export type TravelNotice = { deviceZone: string; kind: "offer"; savedZone: string } | { deviceZone: string; kind: "updated" };

export interface TravelCheck {
    /** Looks where the phone is; `undefined` when there is nothing to say. A look that fails (offline) throws, and the next one tries again. */
    check: (userId: string) => Promise<TravelNotice | undefined>;
    /** Forgets what this phone remembers, for a sign-out. */
    clear: () => Promise<void>;
    /** Remembers that the person keeps their saved zone while the phone is in `zone`. */
    keep: (userId: string, zone: string) => Promise<void>;
    switchTo: (zone: string) => Promise<void>;
    /** The person was shown the switch that `check` answered: it is not answered again. */
    told: () => void;
}

interface TravelDependencies {
    client: () => TravelClient;
    deviceZone: () => string;
    now: () => number;
    store: KeyValueStore;
}

/** The travel offer of the web app, for the phone: the same rules (`travelAction`), with the phone's own store and client. */
export const createTravelCheck = ({ client, deviceZone, now, store }: TravelDependencies): TravelCheck => {
    // The store's reads and writes run one at a time. The server's never wait in this queue: a sign-out waits for `clear`, and must not
    // wait for a request that hangs.
    const inOrder = createSerialQueue();
    // Moved by a sign-out: a look still out from before it writes nothing and switches nothing.
    let epoch = 0;
    // A switch made by itself that the person has not been told of: the screen that asked may be gone by the time it is done.
    let untold: { notice: TravelNotice; userId: string } | undefined;

    /** The memory is one account's: another account's reads as none. */
    const read = async (userId: string): Promise<TravelMemory> => {
        const [owner, ...rest] = (await store.getItem(TRAVEL_ZONE_KEY) ?? "").split("\n");

        return owner === userId ? parseTravelMemory(rest.join("\n")) : EMPTY_TRAVEL_MEMORY;
    };
    const write = async (userId: string, memory: TravelMemory): Promise<void> => {
        await store.setItem(TRAVEL_ZONE_KEY, `${userId}\n${JSON.stringify(memory)}`);
    };
    const switchTo = async (zone: string): Promise<void> => {
        await client().mutation(api.auth.functions.updateUserSettings, { timezone: zone }, { onlineOnly: true });
    };

    return {
        check: async (userId) => {
            if (untold?.userId === userId) {
                return untold.notice;
            }

            const started = epoch;
            const settings = await client().query(api.auth.functions.getUserSettings, {});
            const zone = deviceZone();
            const savedZone = settings?.timezone;
            const action = await inOrder(async () => {
                if (epoch !== started) {
                    return "none";
                }

                const memory = await read(userId);

                // The move is dealt with once: an automatic update that fails is offered at the next look instead of tried for ever.
                await write(userId, { ...memory, lastZone: zone });

                return travelAction({ automatic: settings?.autoUpdateTimezone === true, deviceZone: zone, memory, now: now(), savedZone });
            });

            if (action === "update") {
                await switchTo(zone);
                untold = { notice: { deviceZone: zone, kind: "updated" }, userId };

                return untold.notice;
            }

            return action === "offer" && savedZone ? { deviceZone: zone, kind: "offer", savedZone } : undefined;
        },
        clear: async () => {
            epoch += 1;
            untold = undefined;

            await inOrder(async () => {
                await store.deleteItem(TRAVEL_ZONE_KEY);
            });
        },
        keep: async (userId, zone) => await inOrder(async () => {
            await write(userId, withDismissedZone(await read(userId), zone));
        }),
        switchTo,
        told: () => {
            untold = undefined;
        },
    };
};
