import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { isDeviceOnline } from "../../devices/lib/state";
import { HOST_SILENT_AFTER_MS } from "./constants";
import { sessionOfThread } from "./sessions";

type Chunk = Pick<Doc<"persistentChunks">, "_creationTime" | "event">;
type Stream = Pick<Doc<"persistentStreams">, "hostPendingPermissions" | "hostQuestionSlots" | "hostState" | "threadId">;

const MINUTE_MS = 60_000;

/** The statuses of a call that still runs, or waits to. */
const OPEN: ReadonlySet<string> = new Set(["in_progress", "pending"]);

/** Whether the turn is busy with something that may well say nothing for long: a call of the agent or of one of its children, or the wait for the linked server. */
const isKnownBusy = (chunks: ReadonlyArray<Chunk>): boolean => {
    // By child, the agent's own under "".
    const open = new Map<string, Set<string>>();
    let waitsForServer = false;

    for (const { event } of chunks) {
        switch (event?.kind) {
            case "child_end": {
                // A child that ended runs nothing, whatever its calls said last.
                open.delete(event.spawnId);
                break;
            }
            case "child_tool":
            case "tool": {
                const owner = event.kind === "tool" ? "" : event.spawnId;
                const calls = open.get(owner) ?? new Set();

                if (OPEN.has(event.status)) {
                    open.set(owner, calls.add(event.id));
                } else if (calls.delete(event.id) && calls.size === 0) {
                    open.delete(owner);
                }

                break;
            }
            case "linked_server": {
                waitsForServer = event.waiting;
                break;
            }
            default: {
                break;
            }
        }
    }

    return waitsForServer || open.size > 0;
};

/**
 * For how many minutes the agent of a running turn has shown no sign of life, once that is {@link HOST_SILENT_AFTER_MS}; undefined while it is not silent. The
 * newest stored event is the sign: the keepalives of the desktop write none, so they never pass for the agent, and nothing has to be written for this. A
 * running call, an open permission request or question and the linked server's wait are not silence, and neither is a computer that is offline, which the chat
 * says in words of its own. It only tells the person: nothing ends the turn for it.
 */
export const silentMinutesOf = async (ctx: Pick<QueryCtx, "db">, stream: Stream, chunks: ReadonlyArray<Chunk>, now: number): Promise<number | undefined> => {
    const lastSignAt = chunks.at(-1)?._creationTime;

    if (stream.hostState !== "running" || lastSignAt === undefined || now - lastSignAt < HOST_SILENT_AFTER_MS) {
        return undefined;
    }

    const waitsOnPerson = (stream.hostPendingPermissions?.length ?? 0) > 0 || (stream.hostQuestionSlots ?? []).some((slot) => slot.ended === undefined);

    if (waitsOnPerson || isKnownBusy(chunks)) {
        return undefined;
    }

    const session = await sessionOfThread(ctx, stream.threadId as Id<"threads">);
    const device = session && (await ctx.db.devices.findFirst({ where: { _id: session.deviceId } }));

    return device && isDeviceOnline(device, now) ? Math.floor((now - lastSignAt) / MINUTE_MS) : undefined;
};
