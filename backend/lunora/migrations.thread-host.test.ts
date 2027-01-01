import { describe, expect, it, vi } from "vitest";

import { backfillThreadHost } from "./migrations";

type Row = Record<string, unknown>;

const SESSION: Row = { agentKey: "codex", agentLabel: "Codex", deviceId: "d1", threadId: "t1" };

const migrate = async (document: Row, session: Row | null = SESSION) => {
    const findFirst = vi.fn(async () => session);
    const up = backfillThreadHost.up as unknown as (row: Row, ctx: { db: { findFirst: typeof findFirst } }) => Promise<Row | undefined>;

    return { findFirst, result: await up(document, { db: { findFirst } }) };
};

const chat = (extra: Row = {}): Row => {
    return { _id: "t1", runner: "host", title: "Fix the bug", ...extra };
};

describe("backfillThreadHost", () => {
    it("copies the agent and the computer of the newest session onto the chat, and changes nothing else", async () => {
        const { findFirst, result } = await migrate(chat());

        expect(result).toStrictEqual({ ...chat(), hostAgentKey: "codex", hostAgentLabel: "Codex", hostDeviceId: "d1" });
        expect(findFirst).toHaveBeenCalledWith("acpSessions", { orderBy: [{ _creationTime: "desc" }], where: { threadId: "t1" } });
    });

    it("reads no session for a cloud chat, or for a chat that already names its computer", async () => {
        for (const row of [chat({ runner: undefined }), chat({ hostDeviceId: "d2" })]) {
            const { findFirst, result } = await migrate(row);

            expect(result).toBeUndefined();
            expect(findFirst).not.toHaveBeenCalled();
        }
    });

    it("leaves a chat without a session as it is", async () => {
        const { result } = await migrate(chat(), null);

        expect(result).toBeUndefined();
    });
});
