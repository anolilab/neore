/**
 * A coding agent's form questions, from the web (`acp/lib/question-answers.ts`). The query lists the ones waiting now; the mutation queues the
 * person's answer as a signed `acp_answer`, which the computer judges again: the first answer wins there, and a later one is `already_answered`.
 * A form never collects a secret: a text answer the shared detector recognises is refused here, and its value is never logged.
 */
import { LunoraError, v } from "lunorash/server";

import { createAcpCall } from "../devices/lib/acp-call";
import { ACP_CLAIM_WINDOW_MS } from "../devices/lib/constants";
import { utf8Length } from "../devices/lib/signing";
import { countOpenCalls, isDeviceOutdated } from "../devices/lib/state";
import { resolveThreadReadAccess } from "../agent/thread-read-access";
import { callerSessionNotOwn } from "../auth/lib/caller-session";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { containsSecret } from "../lib/secret-redaction";
import { MAX_LENGTH } from "../lib/validators";
import { isUnlockProofValid } from "../agent/thread-passcode";
import { isThreadLocked, throwThreadLocked } from "../lib/thread-lock";
import { isSameAnswer, requestOf } from "./lib/call-request";
import { liveQuestionsNow } from "./lib/question-live";
import { QUESTION_MAX_CHOICES, QUESTION_MAX_FIELDS, QUESTION_REQUEST_ID_MAX, QUESTION_TEXT_ANSWER_MAX } from "./lib/question-limits";
import { sessionOfThread } from "./lib/sessions";
import { type HostAnswer, validateAnswers } from "./lib/question-answers";
import { ownHostThread } from "./lib/host-thread";
import { vLiveHostQuestion } from "./validators";

/** The input of one call is capped at 32 KiB (`MAX_DEVICE_INPUT_BYTES`); the answers are checked against this, a little under it, before a call is made. */
const ANSWERS_MAX_BYTES = 30 * 1024;

/** The form questions the live turn waits on, oldest first, for the owner only. A locked chat shows nothing without its unlock proof. */
export const getHostQuestions = authQuery
    .input({ threadId: v.id("threads"), unlockProof: v.optional(v.string().max(MAX_LENGTH.short)) })
    .output(v.array(vLiveHostQuestion))
    .query(async ({ args, ctx }) => {
        if (!(await ownHostThread(ctx, args.threadId, ctx.user.userId))) {
            return [];
        }

        const access = await resolveThreadReadAccess(ctx, args.threadId, ctx.user.userId, args.unlockProof);

        if (!access || access.kind === "locked") {
            return [];
        }

        return await liveQuestionsNow(ctx, args.threadId);
    });

export const answerHostQuestion = authMutation
    .use(rateLimit("hosts/answer"))
    .input({
        action: v.union(v.literal("accept"), v.literal("decline")),
        answers: v.optional(
            v
                .array(
                    v.object({
                        id: v.string().max(3),
                        value: v.union(
                            v.string().max(QUESTION_TEXT_ANSWER_MAX),
                            v.number().check(Number.isFinite, { message: "A finite number" }),
                            v.boolean(),
                            v
                                .array(v.number().check(Number.isSafeInteger, { message: "A whole number" }))
                                .check((picks) => picks.length <= QUESTION_MAX_CHOICES, {
                                    message: "Too many picks",
                                }),
                        ),
                    }),
                )
                .check((answers) => answers.length <= QUESTION_MAX_FIELDS, { message: "Too many answers" }),
        ),
        requestId: v.string().max(QUESTION_REQUEST_ID_MAX),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(
        v.object({
            // `secret` and `too_long`: the answer itself was refused, nothing was queued and the question still waits. Codes, so each client words them.
            reason: v.optional(
                v.union(v.literal("busy"), v.literal("not_waiting"), v.literal("offline"), v.literal("outdated"), v.literal("secret"), v.literal("too_long")),
            ),
            sent: v.boolean(),
        }),
    )
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;

        const thread = await ownHostThread(ctx, args.threadId, userId);

        if (!thread) {
            throw new LunoraError("NOT_FOUND", "Thread not found");
        }

        // An answer resumes the agent's turn, and a decline does too: a locked chat takes neither without its proof, as it shows no question.
        if (isThreadLocked(thread) && !(await isUnlockProofValid(ctx.db, thread, userId, args.unlockProof, ctx.now))) {
            throwThreadLocked();
        }

        // The agent takes an answer for the person's word, and goes on in a turn that may be theirs (`persistentStreams.hostOwnWords`). A decline says nothing.
        if (args.action === "accept" && (await callerSessionNotOwn(ctx))) {
            throw new LunoraError("FORBIDDEN", "Only the person can answer this, in their own sign-in.");
        }

        if (args.action === "decline" && args.answers !== undefined) {
            throw new LunoraError("BAD_REQUEST", "A decline carries no answers.");
        }

        const questions = await liveQuestionsNow(ctx, args.threadId);
        const found = questions.find((question) => question.requestId === args.requestId);
        const session = found ? await sessionOfThread(ctx, args.threadId) : null;

        if (!found || !session || session.status === "ended") {
            return { reason: "not_waiting" as const, sent: false };
        }

        let answers: HostAnswer[] = [];

        if (args.action === "accept") {
            const checked = validateAnswers(found.fields, args.answers ?? []);

            if (!checked.ok) {
                // The field and a fixed code only: never the value.
                throw new LunoraError(
                    "BAD_REQUEST",
                    `Check the answer${checked.problem.id === undefined ? "" : ` for ${checked.problem.id}`}: ${checked.problem.code}`,
                );
            }

            // A form is not the place for a secret, whatever its field asked.
            if (checked.answers.some((answer) => typeof answer.value === "string" && containsSecret(answer.value))) {
                return { reason: "secret" as const, sent: false };
            }

            if (utf8Length(JSON.stringify(checked.answers)) > ANSWERS_MAX_BYTES) {
                return { reason: "too_long" as const, sent: false };
            }

            ({ answers } = checked);
        }

        // One answer per request: a second tap finds the first still on its way.
        let queuedPending = false;
        let queuedSame = false;
        const queued = await countOpenCalls(
            ctx,
            session.deviceId,
            (open) => {
                const mine =
                    open.toolName === "acp_answer" &&
                    open.threadId === args.threadId &&
                    !(open.status === "pending" && ctx.now - open.createdAt > ACP_CLAIM_WINDOW_MS) &&
                    requestOf(open.input) === args.requestId;

                queuedPending ||= mine && open.status === "pending";
                queuedSame ||= mine && isSameAnswer(open.input, args.action, answers);

                return mine;
            },
            1,
        );

        if (queued > 0) {
            // Another tab sent something else first: that one counts, and this one is not reported as sent.
            if (!queuedSame) {
                return { reason: "not_waiting" as const, sent: false };
            }

            const device = queuedPending ? await ctx.db.devices.findFirst({ where: { _id: session.deviceId, userId } }) : null;

            return device && isDeviceOutdated(device) ? { reason: "outdated" as const, sent: false } : { sent: true };
        }

        const call = await createAcpCall(
            ctx,
            {
                deviceId: session.deviceId,
                input:
                    args.action === "accept"
                        ? { action: "accept", answers, requestId: args.requestId, sessionId: session.hostSessionId }
                        : { action: "decline", requestId: args.requestId, sessionId: session.hostSessionId },
                kind: "acp_answer",
                threadId: args.threadId,
                userId,
                // The computer audits the envelope and a chat can be locked before delivery: no title travels.
                withoutTitle: true,
            },
            ctx.now,
        );

        if ("error" in call) {
            return { reason: call.error === "offline" || call.error === "outdated" ? call.error : ("busy" as const), sent: false };
        }

        ctx.log.event("acp.answer_host_question", { sent: true });

        return { sent: true };
    });
