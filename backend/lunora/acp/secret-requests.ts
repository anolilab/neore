/**
 * A secret a coding agent on the person's computer asks them for (`acp/own-tools.ts#request_secret`): an API key of theirs, or a header of one of their saved MCP
 * servers. The agent names what it is and where it goes, and nothing else: the person types the value in Neore, it is saved there as if they had saved it in
 * Settings, and neither the value nor a stand-in for it goes to the computer, into a message, a log or a tool's answer.
 *
 * The open request is kept on the agent's own session (`acpSessions.secretRequest`), so it is that session's alone and ends with it. It is one at a time, and the
 * destinations and the checks of a value are the cloud tool's (`chat/lib/request-secret-claim.ts`).
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { isUnlockProofValid } from "../agent/thread-passcode";
import { callerSignInStandingOrThrow, refuseNotOwnSession } from "../auth/lib/caller-session";
import { saveAiUserPreferences } from "../auth/lib/preference-writes";
import { requestedChatRefusal } from "../chat/lib/private-chat";
import { askedFields, prepareSecretAnswers } from "../chat/lib/request-secret-claim";
import { logProviderKeySave, mcpHeaderPatch, preferencesOf, providerKeyPatch } from "../chat/lib/secret-consumers";
import { SECRET_FIELDS_MAX, SECRET_HEADER_VALUE_MAX } from "../chat/tools/request-secret-constants";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { MIN_SECRET_CHARS } from "../lib/header-secret";
import { rateLimitGuard } from "../lib/rate-limiter";
import { isThreadLocked, throwThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import { isLiveStream } from "../chat/streaming/persistent/host";
import { ownHostThread } from "./lib/host-thread";
import { newestHostTurn } from "./lib/own-words";
import { sessionOfThread } from "./lib/sessions";
import { vSecretAsked } from "./validators";

/** The agent is told to go on without waiting, so the person has a while; a request nobody answered is not left open for a day. */
const OPEN_MS = 60 * 60_000;

type OpenRequest = NonNullable<Doc<"acpSessions">["secretRequest"]>;

/** The request that waits in this session, or `undefined`. */
const openRequestOf = (session: Doc<"acpSessions"> | null, now: number): OpenRequest | undefined =>
    session !== null && session.status !== "ended" && session.secretRequest !== undefined && now < session.secretRequest.askedAt + OPEN_MS
        ? session.secretRequest
        : undefined;

/** Why the saved servers cannot take what is asked for, in words for the agent: the person could only decline such a card. */
const serverProblem = async (ctx: Pick<MutationCtx, "db">, userId: string, request: OpenRequest["asked"]): Promise<string | undefined> => {
    const preferences = await preferencesOf(ctx, userId);

    const fields = askedFields(request) ?? [];

    for (const { use } of fields) {
        const named = use.kind === "mcp_header" ? (preferences?.mcpServers ?? []).filter((server) => server.name === use.server).length : 1;

        if (named !== 1) {
            return "Name exactly one of the person's saved MCP servers. Ask them for its name.";
        }
    }

    return undefined;
};

/**
 * Opens the request the person said yes to on their computer. `userId` and `threadId` come from the verified computer. Judged again here: the turn it was asked in
 * can have ended, and the chat have been locked or shared, since.
 */
export const openSecretRequest = internalMutation
    .input({ asked: vSecretAsked, id: v.string().min(1).max(256), threadId: v.id("threads"), turnId: v.string().max(MAX_LENGTH.id), userId: v.string() })
    .output(v.union(v.object({ status: v.literal("waiting") }), v.object({ reason: v.string(), status: v.literal("refused") })))
    .mutation(async ({ args: { asked, id, threadId, turnId, userId }, ctx }) => {
        const refused = (reason: string) => {
            return { reason, status: "refused" as const };
        };
        const thread = await ownHostThread(ctx, threadId, userId);

        if (!thread || (await requestedChatRefusal(ctx, thread, userId, ctx.now)) !== undefined) {
            return refused("A secret can be asked for only in a chat that is the person's alone, and not in a worker's.");
        }

        const [session, turn] = await Promise.all([sessionOfThread(ctx, threadId), newestHostTurn(ctx, threadId)]);

        if (
            session?.userId !== userId ||
            session.status === "ended" ||
            session.originPrompted === true ||
            turn?.hostTurnId !== turnId ||
            !isLiveStream(turn) ||
            turn.hostImpersonated === true ||
            turn.hostOrigin !== undefined
        ) {
            return refused("The turn you were asked in is over, so nothing was asked.");
        }

        if (openRequestOf(session, ctx.now) !== undefined) {
            return refused("A request of yours already waits for the person. Wait until they answered it.");
        }

        if (askedFields(asked) === undefined) {
            return refused("That names no place a secret can go to.");
        }

        const problem = await serverProblem(ctx, userId, asked);

        if (problem !== undefined) {
            return refused(problem);
        }

        await ctx.db.patch("acpSessions", session._id, { secretRequest: { asked: withHeaderMinimum(asked), askedAt: ctx.now, id } });

        return { status: "waiting" as const };
    });

/**
 * What is asked for, with the least a header's value may hold, which the card shows as the request's own rule. Each part of the value is judged when it is given
 * (`prepareSecretAnswers`): `Bearer 4711` is long enough here.
 */
const withHeaderMinimum = (asked: OpenRequest["asked"]): OpenRequest["asked"] => {
    const hold = <Field extends { format?: OpenRequest["asked"]["format"]; use?: OpenRequest["asked"]["use"] }>(field: Field): Field =>
        field.use?.kind === "mcp_header"
            ? {
                  ...field,
                  format: { ...field.format, minLength: Math.max(field.format?.minLength ?? 0, (field.format?.prefix?.length ?? 0) + MIN_SECRET_CHARS) },
              }
            : field;

    return { ...hold(asked), ...(asked.fields && { fields: asked.fields.map((field) => hold(field)) }) };
};

const readOpen = async (ctx: Pick<QueryCtx, "db" | "now">, threadId: Doc<"threads">["_id"], userId: string) => {
    const session = await sessionOfThread(ctx, threadId);

    return session?.userId === userId ? { request: openRequestOf(session, ctx.now), session } : undefined;
};

/** What the agent of this chat waits for, for the owner alone; nothing in a locked chat without its proof, or in a sign-in that is not their own.
 * `leftMs`: how long it still waits, by this server's clock. */
export const getHostSecretRequest = authQuery
    .input({ threadId: v.id("threads"), unlockProof: v.optional(v.string().max(MAX_LENGTH.short)) })
    .output(v.union(v.object({ asked: vSecretAsked, id: v.string(), leftMs: v.number() }), v.null()))
    .query(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const thread = await ownHostThread(ctx, args.threadId, userId);

        if (!thread || (isThreadLocked(thread) && !(await isUnlockProofValid(ctx.db, thread, userId, args.unlockProof, ctx.now)))) {
            return null;
        }

        const open = await readOpen(ctx, args.threadId, userId);

        // Read last, and only when something waits: it is a read of its own from the primary, and a turn writes the session row often. One that fails throws, so the
        // card says that it could not be loaded.
        if (open?.request === undefined || (await callerSignInStandingOrThrow(ctx)) !== "own") {
            return null;
        }

        const { asked, askedAt, id } = open.request;

        return { asked, id, leftMs: askedAt + OPEN_MS - ctx.now };
    });

/**
 * Saves what the person typed where the request said it goes, or declines. The values are `v.sensitive`, and none is in the result: the runtime keeps a client
 * mutation's result. `closed`: nothing waits any more, and nothing was saved.
 */
export const answerHostSecretRequest = authMutation
    .use(rateLimit("chat/stream"))
    .input({
        /** One for each field, in the request's order; `null` declines. `expectedUrl`: the address of the server as the card showed it. */
        answers: v.sensitive(
            v.union(
                v
                    .array(
                        v.object({
                            expectedUrl: v.string().max(MAX_LENGTH.url),
                            value: v.string().check((value) => value.length <= SECRET_HEADER_VALUE_MAX * 2, { message: "Value too long" }),
                        }),
                    )
                    .max(SECRET_FIELDS_MAX),
                v.null(),
            ),
        ),
        id: v.string().max(256),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.object({ outcome: v.union(v.literal("closed"), v.literal("declined"), v.literal("saved")) }))
    .mutation(async ({ args: { answers, id, threadId, unlockProof }, ctx }) => {
        const { userId } = ctx.user;

        await refuseNotOwnSession(ctx, "A secret can only be saved from your own sign-in, not while impersonating or from an extension.");

        const thread = await ownHostThread(ctx, threadId, userId);

        if (!thread) {
            throw new LunoraError("NOT_FOUND", "Thread not found");
        }

        if (isThreadLocked(thread) && !(await isUnlockProofValid(ctx.db, thread, userId, unlockProof, ctx.now))) {
            throwThreadLocked();
        }

        const open = await readOpen(ctx, threadId, userId);

        if (open?.request?.id !== id) {
            return { outcome: "closed" as const };
        }

        if (answers !== null) {
            const asked = askedFields(open.request.asked);

            if (asked === undefined) {
                throw new LunoraError("BAD_REQUEST", "This secret request has no valid destination");
            }

            const prepared = await prepareSecretAnswers(ctx, userId, asked, answers);
            const keys = prepared.filter(({ use }) => use.kind === "provider_key").length;

            // The same budget as saving a key in Settings; a refusal rolls the whole call back.
            if (keys > 0) {
                await rateLimitGuard({ ...ctx, count: keys, rateLimitKey: "byok/save", user: ctx.user });
            }

            for (const { use, value } of prepared) {
                // Read for each: two fields can change the same row.
                const existing = await preferencesOf(ctx, userId);

                if (use.kind === "provider_key") {
                    const patch = await providerKeyPatch(existing, { now: ctx.now, provider: use.provider, value });

                    await saveAiUserPreferences(ctx.db, existing, userId, patch, ctx.user.activeOrganization?.id ?? null);
                    logProviderKeySave({ now: ctx.now, source: "requestSecret", userId });
                } else if (existing && use.url !== undefined) {
                    const patch = await mcpHeaderPatch(existing, { header: use.header, server: use.server, url: use.url, value });

                    await saveAiUserPreferences(ctx.db, existing, userId, patch, ctx.user.activeOrganization?.id ?? null);
                }
            }
        }

        await ctx.db.patch("acpSessions", open.session._id, { secretRequest: null });
        // Whether it was saved, never what it was.
        ctx.log.event("acp.answer_secret_request", { declined: answers === null });

        return { outcome: answers === null ? ("declined" as const) : ("saved" as const) };
    });
