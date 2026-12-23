/** Whether a live reply is of a kind that can stop between two steps, from the rows already at hand (`chat/run-pause.ts`). */
import type { Doc } from "../../_generated/dataModel";
import type { SteerEntry } from "./steer-queue";

export const mayStopPartWay = (
    thread: { groupChat?: { participants: ReadonlyArray<unknown> }; statelessMode?: boolean },
    stream: Pick<Doc<"persistentStreams">, "producer" | "steers" | "streamingConfig">,
): boolean =>
    stream.producer !== "host" &&
    stream.streamingConfig.contentType === "text" &&
    (stream.streamingConfig.statelessMode ?? false) === false &&
    thread.statelessMode !== true &&
    (thread.groupChat?.participants.length ?? 0) === 0 &&
    !(stream.steers as SteerEntry[] | undefined)?.some((entry) => entry.status === "delivered");
