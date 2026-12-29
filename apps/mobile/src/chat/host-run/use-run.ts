import type { LunoraClient, ReturnOf } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import type { RunStopOutcome } from "@neore/client-runtime";
import { stopRun } from "@neore/client-runtime";
import { useEffect, useState } from "react";

import { fill } from "@/chat/collections/text";

import type { HostRunText } from "./text";

export type RunClient = Pick<LunoraClient, "mutation" | "subscribe">;
export type RunChat = ReturnOf<typeof api.acp.fan_out.getRun>[number];

/** The agent of one chat, with its model when the chat was started on one: two of one agent are told apart. */
export const runChatName = ({ agentLabel, modelName }: RunChat): string => {
    if (modelName === undefined) {
        return agentLabel;
    }

    return `${agentLabel} (${modelName})`;
};

const SAID: ReadonlyArray<readonly [RunStopOutcome, "runStopFailed" | "runStopNotReached" | "runStopWentOn"]> = [
    ["not_reached", "runStopNotReached"],
    ["went_on", "runStopWentOn"],
    ["failed", "runStopFailed"],
];

/** What to tell the person of a Stop of the whole run. */
const wordsOf = (outcomes: { chat: RunChat; outcome: RunStopOutcome }[], text: HostRunText): string => {
    const parts = SAID.flatMap(([wanted, key]) => {
        const names = outcomes.filter(({ outcome }) => outcome === wanted).map(({ chat }) => runChatName(chat));

        return names.length === 0 ? [] : [fill(text[key], { names: names.join(", ") })];
    });

    return parts.length === 0 ? text.runStopped : parts.join(" ");
};

/** The chats of the message the chat on screen was started with, live, and one Stop for all of them. */
export const useRun = ({ announce, client, text, threadId }: { announce: (message: string) => void; client: () => RunClient; text: HostRunText; threadId: string }) => {
    const [chats, setChats] = useState<RunChat[]>([]);
    const [isStopping, setIsStopping] = useState(false);
    const [notice, setNotice] = useState<string>();

    useEffect(
        () =>
            client().subscribe(
                api.acp.fan_out.getRun,
                { threadId },
                (next: RunChat[] | undefined) => {
                    if (next !== undefined) {
                        setChats(next);
                    }
                },
                // The last answer stands: each Stop names the turn it is for.
                { onError: () => {} },
            ),
        // `client` answers the one client of the app.
        [threadId],
    );

    const stopAll = async (): Promise<void> => {
        setIsStopping(true);
        setNotice(undefined);

        // `onlineOnly`: a stop held for later could end a turn started long after the press.
        const outcomes = await stopRun(chats, {
            stop: async ({ streamId, threadId: id, ...start }) =>
                await client().mutation(
                    api.acp.remote.cancelHostTurn,
                    { ...start, threadId: id as Id<"threads">, ...streamId !== undefined && { streamId: streamId as Id<"persistentStreams"> } },
                    { onlineOnly: true },
                ),
            stopContinue: async (id) =>
                await client().mutation(api.acp.usage_limit_continue.cancelContinueAtReset, { threadId: id as Id<"threads"> }, { onlineOnly: true }),
        });
        const said = wordsOf(outcomes, text);

        setIsStopping(false);
        setNotice(said);
        announce(said);
    };

    return { chats, isStopping, notice, stopAll };
};
