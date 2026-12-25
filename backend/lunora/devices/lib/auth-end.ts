/**
 * What a sign-in call's end changes (`acp_auth_status`, `acp_auth_start`, `acp_auth_step`): the answer the computer signed is read as a closed document
 * (`auth-document.ts`) and written to the live `agentSignIns` row and to `devices.agentAuth`, and the call itself keeps nothing of it.
 *
 * The link a person opens and the agent's own words beside it are in the row only while the attempt waits. Every end clears them: a terminal answer, a
 * call that failed or expired, the reaper, a revoke. They are never written to `deviceCalls` (its `output` is not set for these calls and its `input` and
 * `envelope` are cleared with the rest), a log line or an audit row, and no function here logs a field of the document.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import { internal } from "../../_generated/internal";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { patchRow } from "../../lib/patch";
import type { AttemptDocument, StatusDocument } from "./auth-document";
import { parseAuthDocument, refusalWord } from "./auth-document";

type Call = Doc<"deviceCalls">;
type Row = Doc<"agentSignIns">;

export interface AuthCallEnd {
    error?: string;
    output?: string;
    status: "completed" | "denied" | "expired" | "failed";
}

/** How many entries of `devices.agentAuth` are kept: one per agent, and a computer offers at most this many. */
const MAX_AGENTS = 50;

const inputOf = (call: Call): Record<string, unknown> => {
    try {
        const parsed: unknown = JSON.parse(call.input);

        return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
        return {};
    }
};

const isTerminal = (state: Row["state"]): boolean => state !== "starting" && state !== "waiting";

/** Rows of one agent read per lookup: attempts older than a week are deleted, so a computer has a handful. */
const ATTEMPTS_READ = 20;

/** The newest first: the order the rows were made in. */
const newestFirst = (rows: Row[]): Row[] => rows.toSorted((left, right) => Number(right._creationTime) - Number(left._creationTime));

/** The newest attempt of an agent on a device. */
export const latestAttempt = async (ctx: Pick<QueryCtx, "db">, deviceId: Id<"devices">, agentKey: string): Promise<Row | null> => {
    const { page } = await ctx.db.agentSignIns.findMany({ limit: ATTEMPTS_READ, where: { agentKey, deviceId } });

    return newestFirst(page)[0] ?? null;
};

/**
 * The row a wait or a cancel answer belongs to: the newest one that carries the attempt's id. An attempt the backend ended while the computer kept
 * it running is handed back, under the same id, by the next start, so two rows can hold one id and the answer is for the newer.
 */
const attemptRow = async (ctx: Pick<MutationCtx, "db">, deviceId: Id<"devices">, agentKey: string, attemptId: string): Promise<Row | undefined> => {
    const { page } = await ctx.db.agentSignIns.findMany({ limit: ATTEMPTS_READ, where: { agentKey, attemptId, deviceId } });

    return newestFirst(page)[0];
};

/** Ends a row: the state, a fixed reason, and no link or words. */
const settle = async (ctx: Pick<MutationCtx, "db">, row: Row, state: Row["state"], reason: string | undefined, now: number): Promise<void> => {
    await patchRow(ctx.db, "agentSignIns", row, { error: reason, link: undefined, message: undefined, revision: row.revision + 1, state, updatedAt: now });
};

/** Ends a running attempt with a fixed reason. Does nothing for one that already ended. */
export const failAttempt = async (ctx: Pick<MutationCtx, "db">, row: Row, reason: string, now: number): Promise<void> => {
    if (!isTerminal(row.state)) {
        await settle(ctx, row, "failed", reason, now);
    }
};

/** Writes what an agent said about its account for the device: one entry per agent, newest answer wins. `changes`: the call signed it in or out rather than asked. */
const rememberAccount = async (
    ctx: Pick<MutationCtx, "db">,
    device: Doc<"devices">,
    agentKey: string,
    change: { canSignOut?: boolean; methods?: StatusDocument["methods"]; state: StatusDocument["state"] },
    asked: number,
    changes: boolean,
): Promise<void> => {
    const known = device.agentAuth ?? [];
    const before = known.find((entry) => entry.agentKey === agentKey);

    // Calls run side by side and complete in any order: an answer to a call asked before the one the entry holds is older news. Two asked in the same
    // millisecond cannot be told apart by time, so the one that changed the account (a sign-out, a sign-in that finished) is the later: a Check that
    // completes after it does not undo it.
    if (before !== undefined && (asked < before.checkedAt || (asked === before.checkedAt && !changes))) {
        return;
    }

    const entry = {
        agentKey,
        canSignOut: change.canSignOut ?? before?.canSignOut ?? false,
        checkedAt: asked,
        methods: change.methods ?? before?.methods ?? [],
        state: change.state,
    };

    await patchRow(ctx.db, "devices", device, { agentAuth: [...known.filter((other) => other.agentKey !== agentKey), entry].slice(-MAX_AGENTS) });
};

/** Notes that the last ask about an agent failed, with a fixed word, and leaves what it said before. */
const rememberProblem = async (ctx: Pick<MutationCtx, "db">, device: Doc<"devices">, agentKey: string, problem: string, asked: number): Promise<void> => {
    const known = device.agentAuth ?? [];
    const before = known.find((entry) => entry.agentKey === agentKey);

    // A failure of a call asked no later than the newest answer the entry holds does not replace it.
    if (before !== undefined && asked <= before.checkedAt) {
        return;
    }

    const entry = {
        agentKey,
        canSignOut: before?.canSignOut ?? false,
        checkedAt: before?.checkedAt ?? asked,
        methods: before?.methods ?? [],
        problem,
        state: before?.state ?? ("unknown" as const),
    };

    await patchRow(ctx.db, "devices", device, { agentAuth: [...known.filter((other) => other.agentKey !== agentKey), entry].slice(-MAX_AGENTS) });
};

/** Applies one attempt's document to its row. A stale one (an older attempt, or a revision that is not newer) changes nothing. */
const applyAttempt = async (
    ctx: Pick<MutationCtx, "db" | "scheduler">,
    device: Doc<"devices">,
    row: Row,
    document: AttemptDocument,
    chain: boolean,
    now: number,
    order: number,
): Promise<void> => {
    if (isTerminal(row.state) || (row.attemptId !== "" && row.attemptId !== document.attemptId)) {
        return;
    }

    // A start's answer names the attempt; every later answer must be of that one and not older than what the row has. An equal revision is applied
    // on purpose: a wait that found nothing new answers at the revision it was asked from, and its answer is what schedules the next wait.
    if (row.attemptId !== "" && document.revision < row.revision) {
        return;
    }

    const waiting = document.state === "waiting";

    await patchRow(ctx.db, "agentSignIns", row, {
        attemptId: document.attemptId,
        error: document.reason,
        link: waiting ? document.link : undefined,
        message: waiting ? document.message : undefined,
        methodName: document.methodName === "" ? row.methodName : document.methodName,
        revision: document.revision,
        state: document.state,
        updatedAt: now,
    });

    if (document.state === "signed_in") {
        await rememberAccount(ctx, device, row.agentKey, { state: "signed_in" }, order, true);

        return;
    }

    // The next wait is the backend's, so the attempt's end is learned however long the person takes and whether or not a tab is open.
    if (chain && (document.state === "starting" || waiting)) {
        await ctx.scheduler.runAfter(0, internal.devices.auth.chainAgentSignInWait, { rowId: row._id });
    }
};

/** Run with the call as it was BEFORE its terminal write: the input still names the agent and the attempt. */
export const onAuthCallEnded = async (ctx: Pick<MutationCtx, "db" | "scheduler">, call: Call, end: AuthCallEnd, now: number): Promise<void> => {
    const input = inputOf(call);
    const agentKey = typeof input.agentKey === "string" ? input.agentKey : undefined;
    const device = await ctx.db.devices.findFirst({ where: { _id: call.deviceId, userId: call.userId } });

    if (agentKey === undefined || !device) {
        return;
    }

    const document = end.status === "completed" ? parseAuthDocument(end.output) : undefined;
    const reason = end.status === "completed" ? "unreadable" : refusalWord(end.error);

    // A status, and a sign-out: what the agent says about its account.
    if (call.toolName === "acp_auth_status" || (call.toolName === "acp_auth_step" && input.action === "sign_out")) {
        if (document?.kind === "status") {
            await rememberAccount(ctx, device, agentKey, document, call.createdAt, call.toolName === "acp_auth_step");
        } else if (document?.kind !== "attempt") {
            // A sign-in of this agent was running, so the computer answered with it instead: nothing was learned about the account, and nothing failed.
            await rememberProblem(ctx, device, agentKey, reason, call.createdAt);
        }

        return;
    }

    // A start, a wait and a cancel: one attempt of the agent.
    const attemptId = typeof input.attemptId === "string" ? input.attemptId : "";
    const row =
        call.toolName === "acp_auth_start"
            ? await ctx.db.agentSignIns.findFirst({ where: { callId: call._id, deviceId: call.deviceId } })
            : await attemptRow(ctx, call.deviceId, agentKey, attemptId);

    if (!row || isTerminal(row.state)) {
        return;
    }

    if (document?.kind === "attempt") {
        // A cancel never schedules a wait: the one already open learns the end, and a second would run beside it.
        await applyAttempt(ctx, device, row, document, input.action !== "cancel", now, call.createdAt);

        return;
    }

    // A result this side cannot read, or no result: the attempt is over for the clients. The agent's own deadline ends what it left running.
    await failAttempt(ctx, row, reason, now);
};

/** Removes the sign-in rows of a device that is going away: no link or words outlive the computer. Bounded; a computer has a handful of agents and a week of attempts. */
export const deleteSignInsOfDevice = async (ctx: Pick<MutationCtx, "db">, deviceId: Id<"devices">): Promise<void> => {
    const { page } = await ctx.db.agentSignIns.findMany({ limit: 200, where: { deviceId } });

    for (const row of page) {
        await ctx.db.delete("agentSignIns", row._id);
    }
};
