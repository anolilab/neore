/**
 * What a computer may post about its coding agents: numbers, and names from a closed form. Pure. Anything else in a post, an unknown key included, refuses
 * the post as a whole; nothing is stripped, so a sender that says too much is noticed and never half believed.
 */
import { isDayKey } from "../usage/activity-logic";
import type { UsageDay, UsageRow } from "./validators";

/** A month: a first report of 400 days takes 13 posts. */
export const MAX_DAYS_PER_POST = 31;
/** Two agents, two origins and fifty models. */
export const MAX_ROWS_PER_DAY = 200;
export const MAX_ROWS_PER_POST = 500;
/** {@link MAX_ROWS_PER_POST} rows of the longest names and numbers, escaped inside the signed body. */
export const MAX_POST_BYTES = 320 * 1024;

/** The most one row may say. Far above what one computer can use in a day, and low enough that the sums of a read stay exact. */
const MOST_TOKENS = 100_000_000_000;
const MOST_ANSWERS = 10_000_000;
/** 100,000 dollars. */
const MOST_MICRODOLLARS = 100_000_000_000;

const CHECK_CODE = /^[\da-f]{64}$/u;
const MODEL = /^[\da-z][\d.:_a-z-]{0,63}(?:\[1m\])?$/u;
/** A date has eight digits; the number of an account at a cloud has more. */
const LONG_NUMBER = /\d{9}/u;
const MAX_TIME_ZONE = 64;

const COUNT_LIMITS = {
    answers: MOST_ANSWERS,
    cacheRead: MOST_TOKENS,
    cacheWrite1h: MOST_TOKENS,
    cacheWrite5m: MOST_TOKENS,
    input: MOST_TOKENS,
    output: MOST_TOKENS,
    reasoning: MOST_TOKENS,
} as const;

const ROW_KEYS: ReadonlySet<string> = new Set([...Object.keys(COUNT_LIMITS), "agent", "checkCode", "costMicrodollars", "model", "origin"]);
const DAY_KEYS: ReadonlySet<string> = new Set(["date", "rows"]);
const ENVELOPE = ["deviceId", "issuedAt", "kind", "op", "v"];
const CLEAR_KEYS: ReadonlySet<string> = new Set(ENVELOPE);
const DAYS_KEYS: ReadonlySet<string> = new Set([...ENVELOPE, "days", "timeZone"]);

export type AgentUsagePost = { days: UsageDay[]; issuedAt: number; op: "days"; timeZone: string } | { issuedAt: number; op: "clear" };

/** `value` as an object with no other key than `keys`, or `null`. */
const recordOf = (value: unknown, keys: ReadonlySet<string>): Record<string, unknown> | null =>
    typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).every((key) => keys.has(key))
        ? (value as Record<string, unknown>)
        : null;

const isCount = (value: unknown, most: number): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= most;

/**
 * The model's id in lower case, or `null` when it is not a plain one: no `/` and no `@`, as a path, an address and an account's own resource have, since the name
 * in a log is free text and a local model is often called by its file. The computer names only models of the public price list, else `other` or `unknown`; that list
 * is not asked here, as a model can leave it while the days it was used on are still sent.
 */
export const modelIdOf = (value: unknown): string | null => {
    const model = typeof value === "string" ? value.toLowerCase() : "";

    return MODEL.test(model) && !model.startsWith("arn:") && !LONG_NUMBER.test(model) ? model : null;
};

const rowOf = (value: unknown): UsageRow | null => {
    const row = recordOf(value, ROW_KEYS);
    const model = modelIdOf(row?.["model"]);

    if (row === null || model === null) {
        return null;
    }

    const { agent, answers, cacheRead, cacheWrite1h, cacheWrite5m, checkCode, costMicrodollars, input, origin, output, reasoning } = row;

    if (
        (agent !== "claude" && agent !== "codex") ||
        (origin !== "neore" && origin !== "outside") ||
        typeof checkCode !== "string" ||
        !CHECK_CODE.test(checkCode) ||
        !isCount(answers, COUNT_LIMITS.answers) ||
        !isCount(cacheRead, COUNT_LIMITS.cacheRead) ||
        !isCount(cacheWrite1h, COUNT_LIMITS.cacheWrite1h) ||
        !isCount(cacheWrite5m, COUNT_LIMITS.cacheWrite5m) ||
        !isCount(input, COUNT_LIMITS.input) ||
        !isCount(output, COUNT_LIMITS.output) ||
        !isCount(reasoning, COUNT_LIMITS.reasoning) ||
        reasoning > output ||
        (costMicrodollars !== undefined && !isCount(costMicrodollars, MOST_MICRODOLLARS))
    ) {
        return null;
    }

    return {
        agent,
        answers,
        cacheRead,
        cacheWrite1h,
        cacheWrite5m,
        checkCode,
        input,
        model,
        origin,
        output,
        reasoning,
        ...(costMicrodollars !== undefined && { costMicrodollars }),
    };
};

const dayOf = (value: unknown): UsageDay | null => {
    const day = recordOf(value, DAY_KEYS);

    if (day === null || typeof day["date"] !== "string" || !isDayKey(day["date"]) || !Array.isArray(day["rows"]) || day["rows"].length > MAX_ROWS_PER_DAY) {
        return null;
    }

    const { date, rows: said } = day;
    const rows: UsageRow[] = [];
    const seen = new Set<string>();

    for (const raw of said as unknown[]) {
        const row = rowOf(raw);

        if (row === null) {
            return null;
        }

        rows.push(row);
        seen.add(`${row.agent} ${row.origin} ${row.model}`);
    }

    // Two rows for one agent, model and origin: one of them is wrong, and nobody can tell which.
    return seen.size === rows.length ? { date: date as string, rows } : null;
};

/** The signed payload as a post, or `null` when any part of it is not of the form. The signature, the device and the time are checked before this. */
export const readAgentUsagePost = (claimed: Record<string, unknown>): AgentUsagePost | null => {
    const { days: raw, issuedAt, op, timeZone } = claimed;

    if (typeof issuedAt !== "number" || !Number.isSafeInteger(issuedAt)) {
        return null;
    }

    if (op === "clear") {
        return recordOf(claimed, CLEAR_KEYS) && { issuedAt, op };
    }

    if (
        op !== "days" ||
        recordOf(claimed, DAYS_KEYS) === null ||
        typeof timeZone !== "string" ||
        timeZone === "" ||
        timeZone.length > MAX_TIME_ZONE ||
        !Array.isArray(raw) ||
        raw.length === 0 ||
        raw.length > MAX_DAYS_PER_POST
    ) {
        return null;
    }

    const days: UsageDay[] = [];
    let rows = 0;

    for (const value of raw) {
        const day = dayOf(value);

        rows += day?.rows.length ?? 0;

        if (day === null || rows > MAX_ROWS_PER_POST) {
            return null;
        }

        days.push(day);
    }

    return new Set(days.map((day) => day.date)).size === days.length ? { days, issuedAt, op, timeZone } : null;
};
