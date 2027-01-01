import type { LunoraClient } from "@lunora/client";
import { useState } from "react";

import { settleQuietly } from "@/offline/quietly";

import { stopText } from "../stop-text";
import type { HostSession } from "./host-session";
import { stopHostChat } from "./stop-host-chat";
import type { HostRunText } from "./text";

/** While nothing replies: what the row above the message box says of an agent that opens its session, and the way out of the wait. */
export const useHistoryLoad = ({
    announce,
    cancelHeld,
    client,
    control,
    session,
    text,
    threadId,
}: {
    announce: (message: string) => void;
    /** Set while a message of this screen waits for the agent: ends that wait and gives the message back. */
    cancelHeld: (() => void) | undefined;
    client: () => Pick<LunoraClient, "mutation">;
    control: { disabled: boolean; reason: string | undefined };
    session: HostSession | undefined;
    text: HostRunText;
    threadId: string | undefined;
}) => {
    const [isStopping, setIsStopping] = useState(false);
    const [hasFailed, setHasFailed] = useState(false);

    if (threadId === undefined || session?.loadsHistory !== true) {
        const words = { label: text.cancelSendLabel, replying: text.heldSend, stop: text.cancelSend };

        return { notice: undefined, stop: cancelHeld && { control: { disabled: false, reason: undefined }, isStopping: false, onStop: cancelHeld, words } };
    }

    const stopLoad = async (): Promise<void> => {
        setIsStopping(true);
        setHasFailed(false);

        try {
            await stopHostChat(client(), { start: true, threadId });
        } catch {
            setHasFailed(true);
            announce(text.stopLoadingFailed);
        }

        setIsStopping(false);
    };

    return {
        notice: hasFailed ? text.stopLoadingFailed : undefined,
        stop: { control, isStopping, onStop: () => settleQuietly(stopLoad()), words: { label: text.stopLoading, replying: text.loadingHistory, stop: stopText().stop } },
    };
};
