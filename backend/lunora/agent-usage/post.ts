/**
 * What a computer may post about its coding agents: numbers, and names from a closed form. Pure. Anything else in a post, an unknown key included, refuses
 * the post as a whole; nothing is stripped, so a sender that says too much is noticed and never half believed.
 */
import { isDayKey } from "../usage/activity-logic";
import { USAGE_AGENTS, type UsageAgent, type UsageDay, type UsageRow, usageRowFields } from "./validators";

/** A month: a first report of 400 days takes 13 posts. */
export const MAX_DAYS_PER_POST = 31;
/** A post is of one or two agents: two origins and fifty models of each. */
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

const ROW_KEYS: ReadonlySet<string> = new Set(Object.keys(usageRowFields));
const DAY_KEYS: ReadonlySet<string> = new Set(["date", "rows"]);
const ENVELOPE = ["deviceId", "issuedAt", "kind", "op", "v"];
const CLEAR_KEYS: ReadonlySet<string> = new Set([...ENVELOPE, "agents"]);
const DAYS_KEYS: ReadonlySet<string> = new Set([...ENVELOPE, "agents", "days", "timeZone"]);

/** What a report without `agents` is about: it is what the desktop app sent before there were others, and still sends for these two. */
const FIRST_AGENTS: UsageAgent[] = ["claude", "codex"];

type AgentUsagePost =
    /** `agents`: whose rows the days replace. The rows of any other agent stay. */
    | { agents: UsageAgent[]; days: UsageDay[]; issuedAt: number; op: "days"; timeZone: string }
    /** Without `agents` everything the computer sent. */
    | { agents?: UsageAgent[]; issuedAt: number; op: "clear" };

/** `value` as an object with no other key than `keys`, or `null`. */
const recordOf = (value: unknown, keys: ReadonlySet<string>): Record<string, unknown> | null =>
    typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).every((key) => keys.has(key))
        ? (value as Record<string, unknown>)
        : null;

const isAgent = (value: unknown): value is UsageAgent => (USAGE_AGENTS as ReadonlyArray<unknown>).includes(value);

/** The agents a post names, each once, or `null`. */
const agentsOf = (value: unknown): UsageAgent[] | null =>
    Array.isArray(value) && value.length > 0 && value.every(isAgent) && new Set(value).size === value.length ? value : null;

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

const rowOf = (value: unknown, agents: ReadonlyArray<UsageAgent>): UsageRow | null => {
    const {
        agent,
        answers,
        cacheRead,
        cacheWrite1h,
        cacheWrite5m,
        checkCode,
        costMicrodollars,
        input,
        model: said,
        origin,
        output,
        reasoning,
    } = recordOf(value, ROW_KEYS) ?? {};
    const model = modelIdOf(said);

    if (
        model === null ||
        !isAgent(agent) ||
        !agents.includes(agent) ||
        (origin !== "neore" && origin !== "outside") ||
        typeof checkCode !== "string" ||
        !CHECK_CODE.test(checkCode) ||
        !isCount(answers, MOST_ANSWERS) ||
        !isCount(cacheRead, MOST_TOKENS) ||
        !isCount(cacheWrite1h, MOST_TOKENS) ||
        !isCount(cacheWrite5m, MOST_TOKENS) ||
        !isCount(input, MOST_TOKENS) ||
        !isCount(output, MOST_TOKENS) ||
        !isCount(reasoning, MOST_TOKENS) ||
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

const dayOf = (value: unknown, agents: ReadonlyArray<UsageAgent>): UsageDay | null => {
    const { date, rows: said } = recordOf(value, DAY_KEYS) ?? {};

    if (typeof date !== "string" || !isDayKey(date) || !Array.isArray(said) || said.length > MAX_ROWS_PER_DAY) {
        return null;
    }

    const rows: UsageRow[] = [];
    const seen = new Set<string>();

    for (const raw of said) {
        const row = rowOf(raw, agents);

        if (row === null) {
            return null;
        }

        rows.push(row);
        seen.add(`${row.agent} ${row.origin} ${row.model}`);
    }

    // Two rows for one agent, model and origin: one of them is wrong, and nobody can tell which.
    return seen.size === rows.length ? { date, rows } : null;
};

/** The signed payload as a post, or `null` when any part of it is not of the form. The signature, the device and the time are checked before this. */
export const readAgentUsagePost = (claimed: Record<string, unknown>): AgentUsagePost | null => {
    const { agents: said, days: raw, issuedAt, op, timeZone } = claimed;
    const named = said === undefined ? undefined : agentsOf(said);

    if (typeof issuedAt !== "number" || !Number.isSafeInteger(issuedAt) || named === null) {
        return null;
    }

    if (op === "clear") {
        return recordOf(claimed, CLEAR_KEYS) && { issuedAt, op, ...(named !== undefined && { agents: named }) };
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

    const agents = named ?? FIRST_AGENTS;
    const days: UsageDay[] = [];
    let rows = 0;

    for (const value of raw) {
        const day = dayOf(value, agents);

        rows += day?.rows.length ?? 0;

        if (day === null || rows > MAX_ROWS_PER_POST) {
            return null;
        }

        days.push(day);
    }

    return new Set(days.map((day) => day.date)).size === days.length ? { agents, days, issuedAt, op, timeZone } : null;
};
