/**
 * One message to several coding agents on one computer: each gets a chat of its own, in a worktree of its own of the same folder, and is started with the
 * message as its first turn. The client asks once for each agent, so one that cannot start keeps none of the others back; the same `fanOutId` on each says that
 * they belong together (`acpSessions.fanOutId`).
 *
 * Nothing here decides whether an agent may start: that is `startHostSessionFor`, the function a start of one agent goes through, and the message goes the way
 * a person's own send does (`sendToHostFor`). Both run in one transaction, so a refusal of either leaves no chat behind.
 */
import { stripHiddenText } from "@neore/ai/utils";
import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { callerSessionMarks } from "../auth/lib/caller-session";
import { LEFT_ORGANIZATION_MESSAGE } from "../auth/lib/organization-policy";
import { isStartModelCapable } from "../devices/lib/state";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { mergeNotTypedMarks, notTypedMarksOfDraftFrom } from "../lib/not-typed-text";
import { vDraftFrom } from "../lib/not-typed-text-validator";
import { getUserTier } from "../lib/rate-limiter";
import { MAX_LENGTH } from "../lib/validators";
import { HOST_NOT_UNDER_AUTO } from "./lib/organization-cap";
import { type HostStartRefusal, hostStartError, OUTDATED_NOTICE, startFailureMessage } from "./lib/start";
import { startHostSessionFor } from "./remote";
import { MAX_SEND_CHARS, sendToHostFor } from "./send";
import { reopenableSession, sessionOfThread } from "./lib/sessions";
import { currentModelOf, reportedModels } from "./lib/start-model";
import { liveHostStream } from "./lib/waiting-requests";
import { vStartModelChoice } from "./validators";

/** What the client makes for one send: a random id, nothing that says who or what. */
const FAN_OUT_ID = /^[\da-f-]{36}$/u;

const TOO_LONG = "That message is too long for a coding agent.";

/** The refusals of a first message that a person can do something about, with what each says. Any other is one the chat this start just made cannot give. */
const SEND_REFUSALS: Readonly<Partial<Record<string, readonly [HostStartRefusal, string]>>> = {
    busy: ["busy", startFailureMessage("busy")],
    left_organization: ["left_organization", LEFT_ORGANIZATION_MESSAGE],
    not_allowed: ["not_allowed", HOST_NOT_UNDER_AUTO],
    offline: ["offline", "That computer is not online."],
    outdated: ["outdated", OUTDATED_NOTICE],
    rate_limited: ["rate_limited", "You have sent many messages in a short time. Try again in a minute."],
    too_large: ["too_large", TOO_LONG],
};

/**
 * Starts one of the agents a message goes to and hands it the message. A refusal is thrown with its code (`HOST_START_CODES`) and writes nothing: no chat, no
 * call to the computer. A retry under the same `clientId` answers with the chat the first try made and sends nothing again.
 */
export const startHostChat = authMutation
    .use(rateLimit("hosts/start"))
    .input({
        agentKey: v.string().max(128),
        clientId: v.string().max(MAX_LENGTH.id),
        deviceId: v.id("devices"),
        draftFrom: v.optional(vDraftFrom),
        fanOutId: v.string().check((value) => FAN_OUT_ID.test(value), { message: "Not an id of a send" }),
        folderId: v.string().max(128),
        model: v.optional(vStartModelChoice),
        projectId: v.optional(v.id("projects")),
        text: v.string().max(100_000),
    })
    .output(v.object({ started: v.boolean(), threadId: v.optional(v.string()) }))
    .mutation(async ({ args: { draftFrom, text: rawText, ...start }, ctx }) => {
        const { text } = stripHiddenText(rawText);

        if (text.trim() === "" || text.length > MAX_SEND_CHARS) {
            throw hostStartError("too_large", text.trim() === "" ? "The message is empty." : TOO_LONG);
        }

        const organizationId = ctx.user.activeOrganization?.id;
        const result = await startHostSessionFor(ctx, ctx.user.userId, { ...start, organizationId });

        if (!result.started || result.threadId === undefined) {
            return result;
        }

        // The marks `/hosts/send` puts on a prompt: an admin acting as the person, an extension's grant, and where the draft came from.
        const callerMarks = await callerSessionMarks(ctx);
        const isImpersonated = callerMarks.impersonated === true;
        const sent = await sendToHostFor(ctx, {
            hostContext: !isImpersonated,
            impersonated: isImpersonated,
            notTyped: mergeNotTypedMarks(callerMarks, notTypedMarksOfDraftFrom(draftFrom)),
            organizationId,
            plan: getUserTier({ plan: ctx.user.plan ?? null }) === "premium" ? "premium" : "free",
            requestId: ctx.newId(),
            text,
            threadId: result.threadId,
            userId: ctx.user.userId,
        });

        if (sent.outcome !== "sent") {
            // Throwing rolls the chat, its session and both calls back together.
            throw hostStartError(...(SEND_REFUSALS[sent.outcome] ?? (["failed", startFailureMessage("ineligible")] as const)));
        }

        ctx.log.event("acp.start_host_session", { fanOut: true, started: true });

        return result;
    });

/**
 * The models each agent approved on one of the caller's computers can be started on, as that agent itself last reported them there. An agent with none says why:
 * it has not run there yet (or its chats are deleted), it lets no model be chosen from outside, or the app is too old to start on one.
 */
export const listAgentModels = authQuery
    .input({ deviceId: v.id("devices") })
    .output(
        v.array(
            v.object({
                agentKey: v.string(),
                models: v.array(v.object({ name: v.string(), value: v.string() })),
                optionId: v.optional(v.string()),
                reason: v.optional(v.union(v.literal("never_ran"), v.literal("no_choice"), v.literal("outdated"))),
                reportedAt: v.optional(v.number()),
            }),
        ),
    )
    .query(async ({ args: { deviceId }, ctx }) => {
        const { userId } = ctx.user;
        const device = await ctx.db.devices.findFirst({ where: { _id: deviceId, userId } });
        const agentKeys = [...new Set((device?.acpOffers ?? []).map(({ agentKey }) => agentKey))];

        if (!device || !isStartModelCapable(device)) {
            return agentKeys.map((agentKey) => {
                return { agentKey, models: [], reason: "outdated" as const };
            });
        }

        return await Promise.all(
            agentKeys.map(async (agentKey) => {
                const reported = await reportedModels(ctx, { agentKey, deviceId, userId });

                if (reported === null) {
                    return { agentKey, models: [], reason: "never_ran" as const };
                }

                return { agentKey, ...reported, ...(reported.models.length === 0 && { reason: "no_choice" as const }) };
            }),
        );
    });

/** The first sessions of a run are made together, so its chats are among this many of its oldest, however often one of them went on since. */
const RUN_ROWS = 20;

/** Where a chat of a run stands: `waiting` for an answer of the person's, `not_started` when its agent never opened, `ready` for one that takes a message. */
const vRunState = v.union(v.literal("ended"), v.literal("not_started"), v.literal("ready"), v.literal("starting"), v.literal("waiting"), v.literal("working"));

const stateOf = async (ctx: Pick<QueryCtx, "db">, session: Doc<"acpSessions">, live: Doc<"persistentStreams"> | null): Promise<Infer<typeof vRunState>> => {
    if (live !== null) {
        return (live.hostPendingPermissions?.length ?? 0) > 0 ? "waiting" : "working";
    }

    if (session.status === "starting") {
        return "starting";
    }

    if (session.status !== "ended") {
        return "ready";
    }

    // As the chat's own bar says it: the next message opens a fresh session, so the chat is not over, unless a person has to mend something first.
    if (session.startFailure === undefined && (await reopenableSession(ctx, session))) {
        return "ready";
    }

    return session.openFailed === true ? "not_started" : "ended";
};

/**
 * The chats one message was sent to, in the order they were started, for a chat that is one of them. Found by the id on their sessions alone (`fanOutId`), so a
 * run from before this was read is found too, and filing, renaming or archiving a chat takes it out of nothing. Chats in the trash are left out.
 */
export const getRun = authQuery
    .input({ threadId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.array(
            v.object({
                agentLabel: v.string(),
                archived: v.optional(v.literal(true)),
                /** The person asked for it to go on when its usage limit resets. */
                continuesLater: v.optional(v.literal(true)),
                /** Its agent still opens: the first message may wait for it (`liveStreamId`), and a Stop of that turn alone lets the agent open. */
                isOpening: v.optional(v.literal(true)),
                /** The turn that runs now, so a Stop ends that one and no other. */
                liveStreamId: v.optional(v.string()),
                modelName: v.optional(v.string()),
                state: vRunState,
                threadId: v.string(),
            }),
        ),
    )
    .query(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const threadId = ctx.db.normalizeId("threads", args.threadId);
        const own = threadId ? await sessionOfThread(ctx, threadId) : null;

        if (own?.fanOutId === undefined || own.userId !== userId) {
            return [];
        }

        const { page } = await ctx.db.acpSessions.findMany({
            limit: RUN_ROWS,
            orderBy: [{ _creationTime: "asc" }],
            where: { fanOutId: own.fanOutId, userId },
        });
        const chats = await Promise.all(
            [...new Set(page.map((session) => session.threadId))].map(async (id) => {
                const [thread, session, live] = await Promise.all([
                    ctx.db.threads.findFirst({ where: { _id: id, userId } }),
                    sessionOfThread(ctx, id),
                    liveHostStream(ctx, id),
                ]);

                if (!thread || !session || thread.deleted === true || thread.deletingAt !== undefined) {
                    return [];
                }

                const model = currentModelOf(session);

                return [
                    {
                        agentLabel: session.agentLabel,
                        ...(thread.status === "archived" && { archived: true as const }),
                        // One whose time has passed keeps the mark with the reason it did not go on.
                        ...(session.limitContinue !== undefined && session.limitContinue.reason === undefined && { continuesLater: true as const }),
                        ...(session.status === "starting" && { isOpening: true as const }),
                        ...(live !== null && { liveStreamId: String(live._id) }),
                        ...(model !== undefined && { modelName: model.name }),
                        state: await stateOf(ctx, session, live),
                        threadId: String(id),
                    },
                ];
            }),
        );

        return chats.flat();
    });
