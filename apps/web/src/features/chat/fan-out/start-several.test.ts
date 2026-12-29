import { describe, expect, it, vi } from "vitest";

import { startSeveral } from "./start-several";

const CLAUDE = { agentKey: "claude", agentLabel: "Claude Code" };
const CODEX = { agentKey: "codex", agentLabel: "Codex" };
const refused = (reason: string): Error => Object.assign(new Error(reason), { code: "BAD_REQUEST", data: { code: reason } });

const setup = (start: (agent: { agentKey: string }) => Promise<{ threadId?: string }>) => {
    const wait = vi.fn(async () => {});
    const started = vi.fn(start);
    const account = { isCurrent: true };

    return {
        account,
        run: async () => await startSeveral([CLAUDE, CODEX], { isCurrent: () => account.isCurrent, onStarting: () => {}, start: started, wait }),
        started,
        wait,
    };
};

describe(startSeveral, () => {
    it("starts the next agent only once the one before has its answer, and one that is refused keeps the others not back", async () => {
        const open = new Set<string>();
        const { run } = setup(async ({ agentKey }) => {
            expect(open.size).toBe(0);
            open.add(agentKey);
            await Promise.resolve();
            open.delete(agentKey);

            if (agentKey === "claude") {
                throw refused("HOST_START_NOT_APPROVED");
            }

            return { threadId: "t-codex" };
        });

        await expect(run()).resolves.toMatchObject([
            { agent: CLAUDE, error: { message: "HOST_START_NOT_APPROVED" } },
            { agent: CODEX, threadId: "t-codex" },
        ]);
    });

    it("asks a busy computer again for a while, and no computer that refused for another reason", async () => {
        const answers = [refused("HOST_START_BUSY"), refused("HOST_START_BUSY"), undefined, refused("HOST_START_OFFLINE")];
        const { run, started, wait } = setup(async () => {
            const answer = answers.shift();

            if (answer !== undefined) {
                throw answer;
            }

            return { threadId: "t1" };
        });

        await expect(run()).resolves.toMatchObject([{ threadId: "t1" }, { error: { message: "HOST_START_OFFLINE" } }]);
        expect(started).toHaveBeenCalledTimes(4);
        expect(wait).toHaveBeenCalledTimes(2);
    });

    it("gives up on a computer that stays busy", async () => {
        const { run, started } = setup(async () => {
            throw refused("HOST_START_BUSY");
        });
        const outcomes = await run();

        expect(outcomes.map(({ threadId }) => threadId)).toStrictEqual([undefined, undefined]);
        expect(started.mock.calls.length).toBeLessThan(20);
    });

    it("asks once more when no answer came, since the start may have gone through", async () => {
        const { run, started } = setup(async () => {
            throw new TypeError("Failed to fetch");
        });

        await run();
        expect(started).toHaveBeenCalledTimes(4);
    });

    it("starts nothing more once another account is signed in", async () => {
        const { account, run, started } = setup(async () => {
            account.isCurrent = false;

            return { threadId: "t1" };
        });

        await expect(run()).resolves.toHaveLength(1);
        expect(started).toHaveBeenCalledTimes(1);
    });
});
