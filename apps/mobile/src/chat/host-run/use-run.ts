import type { LunoraClient, ReturnOf } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import type { RunStopOutcome } from "@neore/client-runtime";
import { stopRun } from "@neore/client-runtime";
import { useEffect, useRef, useState } from "react";

import { fill } from "@/chat/collections/text";

import { giveBackWaiting, stopHostChat } from "./stop-host-chat";
import type { HostRunText } from "./text";

export type RunClient = Pick<LunoraClient, "mutation" | "query" | "subscribe">;
export type RunChat = ReturnOf<typeof api.acp.fan_out.getRun>[number];

/** The agent of one chat, with its model when the chat was started on one: two of one agent are told apart. */
export const runChatName = ({ agentLabel, modelName }: Pick<RunChat, "agentLabel" | "modelName">): string => {
    if (modelName === undefined) {
        return agentLabel;
    }

    return `${agentLabel} (${modelName})`;
};

const SAID: ReadonlyArray<readonly [RunStopOutcome, "runStopFailed" | "runStopNotReached" | "runStopUnreachable" | "runStopWentOn"]> = [
    ["unreachable", "runStopUnreachable"],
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

const turnsOf = (chats: ReadonlyArray<RunChat>): string[] => chats.map(({ liveStreamId }) => liveStreamId).filter((turn) => turn !== undefined);

/** The chats of the message the chat on screen was started with, live, and one Stop for all of them. */
export const useRun = ({ announce, client, text, threadId }: { announce: (message: string) => void; client: () => RunClient; text: HostRunText; threadId: string }) => {
    const [chats, setChats] = useState<RunChat[]>([]);
    const [isStopping, setIsStopping] = useState(false);
    const [notice, setNotice] = useState<string>();
    // Answers at the press, so two presses before the next render send one Stop.
    const isPressed = useRef(false);
    // Every turn seen until the notice was given: a turn that is not among them began after it.
    const turnsSeen = useRef(new Set<string>());

    useEffect(
        () =>
            client().subscribe(
                api.acp.fan_out.getRun,
                { threadId },
                (next: RunChat[] | undefined) => {
                    if (next === undefined) {
                        return;
                    }

                    setChats(next);

                    // A turn that begins while the Stop is out is told by its outcome, or by the next answer.
                    if (isPressed.current) {
                        return;
                    }

                    // What was said of a Stop no longer holds once an agent works again.
                    if (turnsOf(next).some((turn) => !turnsSeen.current.has(turn))) {
                        setNotice(undefined);
                    }

                    for (const turn of turnsOf(next)) {
                        turnsSeen.current.add(turn);
                    }
                },
                // The last answer stands: each Stop names the turn it is for.
                { onError: () => {} },
            ),
        // `client` answers the one client of the app.
        [threadId],
    );

    const stopAll = async (): Promise<void> => {
        if (isPressed.current) {
            return;
        }

        isPressed.current = true;
        setIsStopping(true);
        setNotice(undefined);

        const outcomes = await stopRun(chats, {
            hold: giveBackWaiting,
            read: async () => {
                const now = await client().query(api.acp.fan_out.getRun, { threadId });

                for (const turn of turnsOf(now)) {
                    turnsSeen.current.add(turn);
                }

                return now;
            },
            stop: async (input) => await stopHostChat(client(), input),
            stopContinue: async (id) =>
                await client().mutation(api.acp.usage_limit_continue.cancelContinueAtReset, { threadId: id as Id<"threads"> }, { onlineOnly: true }),
        });
        const said = wordsOf(outcomes, text);

        isPressed.current = false;
        setIsStopping(false);
        setNotice(said);
        announce(said);
    };

    return { chats, isStopping, notice, stopAll };
};
