/** The form of a computer's post: numbers and names of a closed form, and nothing else. */
import { describe, expect, it } from "vitest";

import { MAX_DAYS_PER_POST, MAX_POST_BYTES, MAX_ROWS_PER_DAY, MAX_ROWS_PER_POST, modelIdOf, readAgentUsagePost } from "./post";

type Row = Record<string, unknown>;

const ROW: Row = {
    agent: "claude",
    answers: 2,
    cacheRead: 100,
    cacheWrite1h: 20,
    cacheWrite5m: 10,
    checkCode: "ab".repeat(32),
    costMicrodollars: 500,
    input: 30,
    model: "claude-opus-5",
    origin: "outside",
    output: 40,
    reasoning: 5,
};

const post = (fields: Row = {}): Row => {
    return {
        days: [{ date: "2026-12-30", rows: [ROW] }],
        deviceId: "d1",
        issuedAt: 1,
        kind: "agent_usage",
        op: "days",
        timeZone: "Europe/Berlin",
        v: 1,
        ...fields,
    };
};

const withRow = (change: Row): Row => post({ days: [{ date: "2026-12-30", rows: [{ ...ROW, ...change }] }] });

/** `count` rows that differ in their model. */
const rowsOf = (count: number, extra: Row = {}): Row[] =>
    Array.from({ length: count }, (_unused, index) => {
        return { ...ROW, model: `m-${String(index)}`, ...extra };
    });

const daysOf = (count: number, rows: Row[] = []): Row[] =>
    Array.from({ length: count }, (_unused, index) => {
        return { date: new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10), rows };
    });

describe("readAgentUsagePost", () => {
    it("reads a report as it is, with and without a cost, and an empty day", () => {
        const { costMicrodollars, ...withoutCost } = ROW;
        const days = [
            { date: "2026-12-29", rows: [] },
            { date: "2026-12-30", rows: [ROW, { ...withoutCost, origin: "neore" }] },
        ];

        expect(costMicrodollars).toBe(500);
        // The desktop app from before Pi names no agents: its report is about the two there were.
        expect(readAgentUsagePost(post({ days }))).toStrictEqual({
            agents: ["claude", "codex"],
            days,
            issuedAt: 1,
            op: "days",
            timeZone: "Europe/Berlin",
        });
    });

    it("reads a report about the agents it names", () => {
        const days = [{ date: "2026-12-30", rows: [{ ...ROW, agent: "pi" }] }];

        expect(readAgentUsagePost(post({ agents: ["pi"], days }))).toMatchObject({ agents: ["pi"], days });
    });

    it("reads a switch-off", () => {
        expect(readAgentUsagePost({ deviceId: "d1", issuedAt: 1, kind: "agent_usage", op: "clear", v: 1 })).toStrictEqual({ issuedAt: 1, op: "clear" });
        expect(readAgentUsagePost({ agents: ["pi"], deviceId: "d1", issuedAt: 1, kind: "agent_usage", op: "clear", v: 1 })).toStrictEqual({
            agents: ["pi"],
            issuedAt: 1,
            op: "clear",
        });
    });

    it.each<[string, Row]>([
        ["a key it does not know", post({ note: "hello" })],
        ["a key it does not know on a day", post({ days: [{ date: "2026-12-30", folder: "/Users/me", rows: [] }] })],
        ["a key it does not know on a row", withRow({ project: "secret" })],
        ["days with a switch-off", post({ op: "clear" })],
        ["another operation", post({ op: "enable" })],
        ["no days", post({ days: [] })],
        ["no time zone", post({ timeZone: undefined })],
        ["a day twice", post({ days: [...daysOf(1), ...daysOf(1)] })],
        ["a day that does not exist", post({ days: [{ date: "2026-02-30", rows: [] }] })],
        ["one agent, model and origin twice in a day", post({ days: [{ date: "2026-12-30", rows: [ROW, { ...ROW, model: "Claude-Opus-5" }] }] })],
        ["another agent", withRow({ agent: "somebody" })],
        ["a row of an agent it is not about", withRow({ agent: "pi" })],
        ["a row of an agent it does not name", post({ agents: ["pi"] })],
        ["an agent it does not know", post({ agents: ["claude", "somebody"] })],
        ["no agent", post({ agents: [], days: [{ date: "2026-12-30", rows: [] }] })],
        ["an agent twice", post({ agents: ["claude", "claude"] })],
        ["agents that are no list", post({ agents: "claude" })],
        ["another origin", withRow({ origin: "/Users/me" })],
        ["a number below zero", withRow({ input: -1 })],
        ["a part of a number", withRow({ output: 1.5 })],
        ["a number as text", withRow({ answers: "2" })],
        ["a missing number", withRow({ cacheRead: undefined })],
        ["a number no day can reach", withRow({ cacheRead: 100_000_000_001 })],
        ["a number past the safe ones", withRow({ input: 2 ** 53 })],
        ["more thinking than output", withRow({ reasoning: 41 })],
        ["a cost that is null", withRow({ costMicrodollars: null })],
        ["a check code that is no hash", withRow({ checkCode: "fix the login of my shop" })],
        ["a time that is no whole number", post({ issuedAt: 1.5 })],
    ])("refuses the whole post for %s", (_name, claimed) => {
        expect(readAgentUsagePost(claimed)).toBeNull();
    });

    it("holds a post to its days and rows, and lets the largest one through the body's cap", () => {
        const largest = { answers: 9_999_999, costMicrodollars: 99_999_999_999, reasoning: 99_999_999_999 };
        const tokens = Object.fromEntries(["cacheRead", "cacheWrite1h", "cacheWrite5m", "input", "output"].map((key) => [key, 99_999_999_999]));
        const rows = rowsOf(MAX_ROWS_PER_POST / 4, { ...largest, ...tokens }).map((row, index) => {
            return { ...row, model: String(index).padStart(64, "m") };
        });
        const full = post({ days: daysOf(4, rows) });

        expect(readAgentUsagePost(full)).not.toBeNull();
        expect(JSON.stringify({ payload: JSON.stringify(full), signature: "ab".repeat(32) }).length).toBeLessThan(MAX_POST_BYTES);
        expect(readAgentUsagePost(post({ days: [...daysOf(4, rows), { date: "2026-12-30", rows: [ROW] }] }))).toBeNull();
        expect(readAgentUsagePost(post({ days: daysOf(1, rowsOf(MAX_ROWS_PER_DAY)) }))).not.toBeNull();
        expect(readAgentUsagePost(post({ days: daysOf(1, rowsOf(MAX_ROWS_PER_DAY + 1)) }))).toBeNull();
        expect(readAgentUsagePost(post({ days: daysOf(MAX_DAYS_PER_POST) }))).not.toBeNull();
        expect(readAgentUsagePost(post({ days: daysOf(MAX_DAYS_PER_POST + 1) }))).toBeNull();
    });
});

describe("modelIdOf", () => {
    it.each([
        ["claude-opus-5-20260929", "claude-opus-5-20260929"],
        ["Claude-Opus-5[1m]", "claude-opus-5[1m]"],
        ["anthropic.claude-opus-5-v1:0", "anthropic.claude-opus-5-v1:0"],
        ["gpt-5.4", "gpt-5.4"],
        ["other", "other"],
        ["unknown", "unknown"],
    ])("takes the plain id %s", (said, kept) => {
        expect(modelIdOf(said)).toBe(kept);
    });

    it.each([
        "/users/me/shop/model.gguf",
        "me@example.com",
        "https://models.example.com/v1",
        "arn:aws:bedrock:eu-west-1",
        "account-123456789012",
        "my secret model",
        "..",
        "",
        "m".repeat(65),
        "claude[2m]",
        7,
    ])("refuses %s", (said) => {
        expect(modelIdOf(said)).toBeNull();
    });
});
