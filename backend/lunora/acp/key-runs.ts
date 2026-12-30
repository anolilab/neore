/**
 * What a caller with an API key sees of the person's computers and of the runs its key started there: what can be started, how a run stands, and its stop.
 * Internal, as `key-chats.ts`. A run the person started is none of a key's, and what an agent asks is not told: only that it waits.
 */
import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { isLiveStream } from "../chat/streaming/persistent/host";
import { MAX_DEVICES_PER_USER } from "../devices/lib/constants";
import { isDesktopApp, isDeviceOnline, isKeyStartCapable, keySwitchOf } from "../devices/lib/state";
import { MAX_LENGTH } from "../lib/validators";
import { readHostTranscript, stopHostTurn } from "./lib/finish";
import { chatRefusal } from "./lib/key-origin";
import { hostResultText } from "./lib/reply";
import { textOfCode } from "./lib/run-failure";
import { sessionOfThread } from "./lib/sessions";
import { reportedModels } from "./lib/start-model";

/** The person's computers with the desktop app, for a caller that starts something there: ids and labels, never a path. */
export const listComputers = internalQuery
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.array(
            v.object({
                agents: v.array(
                    v.object({
                        agentKey: v.string(),
                        agentLabel: v.string(),
                        folderId: v.string(),
                        folderLabel: v.string(),
                        models: v.array(v.object({ id: v.string(), name: v.string() })),
                    }),
                ),
                id: v.string(),
                name: v.string(),
                online: v.boolean(),
                projectIds: v.union(v.array(v.string()), v.null()),
                startsFromKeys: v.boolean(),
            }),
        ),
    )
    .query(async ({ args: { userId }, ctx }) => {
        const { page } = await ctx.db.devices.findMany({ limit: MAX_DEVICES_PER_USER, orderBy: [{ createdAt: "asc" }], where: { userId } });

        return await Promise.all(
            page
                .filter((device) => isDesktopApp(device))
                .map(async (device) => {
                    const offers = device.acpOffers ?? [];
                    const agentKeys = [...new Set(offers.map(({ agentKey }) => agentKey))];
                    const models = new Map(
                        await Promise.all(
                            agentKeys.map(async (agentKey) => {
                                const reported = await reportedModels(ctx, { agentKey, deviceId: device._id, userId });

                                return [agentKey, reported?.models ?? []] as const;
                            }),
                        ),
                    );

                    return {
                        agents: offers.map(({ agentKey, agentLabel, folderId, folderLabel }) => {
                            return {
                                agentKey,
                                agentLabel,
                                folderId,
                                folderLabel,
                                models: (models.get(agentKey) ?? []).map(({ name, value }) => {
                                    return { id: value, name };
                                }),
                            };
                        }),
                        id: device._id as string,
                        name: device.name,
                        online: isDeviceOnline(device, ctx.now),
                        projectIds: device.projectIds?.map(String) ?? null,
                        startsFromKeys: isKeyStartCapable(device) && keySwitchOf(device) !== undefined,
                    };
                }),
        );
    });

const vRunStatus = v.union(
    v.literal("accepted"),
    v.literal("running"),
    v.literal("waiting_on_person"),
    v.literal("done"),
    v.literal("stopped"),
    v.literal("error"),
);

type Run = Doc<"persistentStreams">;

/** A run a key started in an open chat of the person's own. One the person or their schedule started reads as missing: its reply is not a key's to read here. */
const keyRunOf = async (ctx: Pick<QueryCtx, "db">, args: { streamId: string; threadId: string; userId: string }): Promise<Run | null> => {
    const threadId = ctx.db.normalizeId("threads", args.threadId);
    const streamId = ctx.db.normalizeId("persistentStreams", args.streamId);

    if (threadId === null || streamId === null) {
        return null;
    }

    const [thread, stream] = await Promise.all([
        ctx.db.threads.findFirst({ consistency: "primary", where: { _id: threadId } }),
        ctx.db.persistentStreams.findFirst({ where: { _id: streamId } }),
    ]);

    return chatRefusal(thread, args.userId) === undefined &&
        stream?.threadId === threadId &&
        stream.userId === args.userId &&
        stream.hostOrigin?.kind === "api_key"
        ? stream
        : null;
};

const statusOfRun = (run: Run): Infer<typeof vRunStatus> => {
    if (isLiveStream(run)) {
        if ((run.hostPendingPermissions?.length ?? 0) > 0) {
            return "waiting_on_person";
        }

        return run.hostState === "accepted" ? "accepted" : "running";
    }

    if (run.hostEndReason === "stopped" || run.hostEndReason === "cancelled") {
        return "stopped";
    }

    return run.hostKeyFailure === undefined ? "done" : "error";
};

/** Why a run left no whole answer. One that is live has no error, also when it goes on after a timeout that had ended it. */
const errorOfRun = (run: Run): { code: string; message: string } | null => {
    const failure = isLiveStream(run) ? undefined : run.hostKeyFailure;

    if (failure === undefined || run.hostOrigin === undefined) {
        return null;
    }

    return { code: failure.code, message: textOfCode(failure, run.hostOrigin.kind) };
};

/** How a run stands, for the caller that started it with a key: no request of the agent's is told, only that one waits. */
export const readKeyRun = internalQuery
    .input({ streamId: v.string().max(MAX_LENGTH.id), threadId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.union(
            v.object({
                error: v.union(v.object({ code: v.string(), message: v.string() }), v.null()),
                status: vRunStatus,
                streamId: v.string(),
                text: v.union(v.string(), v.null()),
                threadId: v.string(),
            }),
            v.null(),
        ),
    )
    .query(async ({ args, ctx }) => {
        const run = await keyRunOf(ctx, args);

        if (run === null) {
            return null;
        }

        return {
            error: errorOfRun(run),
            status: statusOfRun(run),
            streamId: run._id as string,
            // Read once it is over: a caller asks every few seconds, and a long run has thousands of rows.
            text: isLiveStream(run) ? null : hostResultText(await readHostTranscript(ctx, run._id), true),
            threadId: run.threadId,
        };
    });

/** Stops a run a key started, whatever the computer's switch says now. Null for one that is not a key's. */
export const stopKeyRun = internalMutation
    .input({ streamId: v.string().max(MAX_LENGTH.id), threadId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.object({ delivered: v.boolean(), status: vRunStatus, stopped: v.boolean(), streamId: v.string() }), v.null()))
    .mutation(async ({ args, ctx }) => {
        const run = await keyRunOf(ctx, args);

        if (run === null) {
            return null;
        }

        const streamId = run._id as string;

        if (!isLiveStream(run)) {
            return { delivered: true, status: statusOfRun(run), stopped: false, streamId };
        }

        const session = await sessionOfThread(ctx, run.threadId as Id<"threads">);
        // What the person queued on the computer behind the run is theirs and goes on. Before the agent has opened nothing can be queued there, and a Stop that
        // keeps the queue would leave the worktree's setup running (`cancelCommand` in `apps/desktop/src/device/index.ts`).
        const delivered = await stopHostTurn(ctx, run, ctx.now, session?.status !== "starting");

        ctx.log.event("acp.stop_key_run", { delivered });

        return { delivered, status: "stopped" as const, stopped: true, streamId };
    });
