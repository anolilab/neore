import type { LunoraClient, ReturnOf } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { useEffect, useState } from "react";

import { withCatch } from "@/lib/guarded";
import { isThreadRefusal } from "@/offline/message-read";

export type HostTurnClient = Pick<LunoraClient, "query">;

type StreamBody = ReturnOf<typeof api.chat.streaming.getStreamBody>;

/** How often the running turn is read, as the web app does: a live query would read every stored chunk again on each write. */
export const HOST_TURN_POLL_MS = 1000;

/** How long an ended turn's text stays while the chat reads its saved reply. */
export const ENDED_TURN_HOLD_MS = 3000;

export interface HostTurn {
    /** For how many minutes the agent has shown no sign of life; `undefined` while it is not silent. */
    silentMinutes: number | undefined;
    /** Where in `text` the person added words to the turn: drawn as dividers. */
    steers: { at: number; words: string }[] | undefined;
    /** The step the agent is on, in its own words. */
    step: string | undefined;
    text: string;
    /** The turn waits for the model server the agent is linked to, which is busy or down. */
    waitsForServer: boolean;
}

const turnOf = (body: StreamBody): HostTurn => {
    const step = body.hostActivity?.tools.findLast((tool) => tool.status === "in_progress")?.title;

    return { silentMinutes: body.hostActivity?.silentMinutes, steers: body.hostSteers, step, text: body.text, waitsForServer: body.hostActivity?.waitsForServer === true };
};

const isSameTurn = (one: HostTurn, other: HostTurn): boolean =>
    one.silentMinutes === other.silentMinutes && one.step === other.step && one.text === other.text && JSON.stringify(one.steers) === JSON.stringify(other.steers) && one.waitsForServer === other.waitsForServer;

/**
 * The coding agent's turn running in the chat, read from its stored stream: the same for a turn sent here, on the web or on the computer,
 * and after the app was closed. `lastRowId` is the newest saved message on screen: an ended turn's text stays until a newer one, its saved
 * reply, takes its place, or for {@link ENDED_TURN_HOLD_MS} when it saved none.
 */
export const useHostTurn = ({
    client,
    isPaused,
    lastRowId,
    streamId,
}: {
    client: () => HostTurnClient;
    isPaused: boolean;
    lastRowId: string | undefined;
    streamId: string | undefined;
}): HostTurn | undefined => {
    const [shown, setShown] = useState<{ rowId: string | undefined; streamId: string; turn: HostTurn }>();

    useEffect(() => {
        if (streamId === undefined || isPaused) {
            return undefined;
        }

        let isActive = true;
        let isReading = false;
        let timer: ReturnType<typeof setInterval> | undefined;
        const read = async () => {
            if (isReading) {
                return;
            }

            isReading = true;

            const body = await withCatch(
                async () => await client().query(api.chat.streaming.getStreamBody, { streamId: streamId as Id<"persistentStreams"> }),
                (error: unknown) => {
                    // A refused chat refuses every read; anything else (a lost connection) is asked again.
                    if (isThreadRefusal(error)) {
                        clearInterval(timer);
                    }

                    return undefined;
                },
            );

            isReading = false;

            if (isActive && body !== undefined) {
                const turn = turnOf(body);

                setShown((current) => {
                    if (current?.streamId === streamId && isSameTurn(current.turn, turn)) {
                        return current;
                    }

                    return { rowId: undefined, streamId, turn };
                });
            }
        };

        timer = setInterval(read, HOST_TURN_POLL_MS);
        read();

        return () => {
            isActive = false;
            clearInterval(timer);
        };
        // `client` answers the one client of the app.
    }, [isPaused, streamId]);

    const hasEnded = streamId === undefined && shown !== undefined;

    useEffect(() => {
        if (!hasEnded) {
            return undefined;
        }

        // The row that was newest when the turn ended: the saved reply is a newer one.
        setShown((current) => current && { ...current, rowId: lastRowId });

        const timer = setTimeout(setShown, ENDED_TURN_HOLD_MS, undefined);

        return () => clearTimeout(timer);
        // `lastRowId` as it is when the turn ends; a later change is compared below.
    }, [hasEnded]);

    if (shown === undefined || (streamId !== undefined && shown.streamId !== streamId)) {
        return streamId === undefined ? undefined : { silentMinutes: undefined, steers: undefined, step: undefined, text: "", waitsForServer: false };
    }

    return streamId === undefined && shown.rowId !== undefined && shown.rowId !== lastRowId ? undefined : shown.turn;
};
