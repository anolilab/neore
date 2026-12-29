import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { answerOf, RESTORE_LIST_MAX_BYTES, RestoreRefused, runRestore } from "./answer";
import type { ApplyOutcome, PlanResult } from "./index";

const TOKEN = "a".repeat(64);
const LIST_LIMIT = /pub const LIST_MAX_BYTES: usize = (\d+) \* 1024;/u;

/** What a refusal threw, as a value. */
const thrownBy = async (work: () => Promise<unknown>): Promise<unknown> => {
    try {
        await work();
    } catch (error) {
        return error;
    }

    return undefined;
};

const planned = (rows: number, name = "src/file.ts"): PlanResult => {
    return {
        plan: {
            otherSession: false,
            rows: Array.from({ length: rows }, (_row, index) => {
                return { conflict: false, edited: index % 2 === 0, op: "restore" as const, path: `${name}${String(index)}` };
            }),
            token: TOKEN,
        },
        status: "planned",
    };
};

const done = (phrase: "partly_restored" | "restored", restored = 3, skipped = 1): ApplyOutcome => {
    return { result: { phrase, restored, restoreId: "abc", skipped }, status: "done" };
};

describe("the one document a restore signs", () => {
    it("keeps the limit the core signs under", () => {
        const rust = readFileSync(path.join(import.meta.dirname, "../../../../../packages/device-core/src/acp_checkpoint.rs"), "utf8");
        const declared = LIST_LIMIT.exec(rust);

        expect(RESTORE_LIST_MAX_BYTES).toBe(Number(declared?.[1]) * 1024);
    });

    it("lists a plan's rows with its token, and nothing else", () => {
        const parsed = JSON.parse(answerOf(planned(2))) as Record<string, unknown>;

        expect(Object.keys(parsed).toSorted((left, right) => left.localeCompare(right))).toEqual(["paths", "phrase", "token"]);
        expect(parsed).toMatchObject({
            paths: [
                { conflict: false, edited: true, op: "restore", path: "src/file.ts0" },
                { conflict: false, edited: false, op: "restore", path: "src/file.ts1" },
            ],
            phrase: "planned",
            token: TOKEN,
        });
    });

    it("answers that a restore that had to stop is to be finished on the computer", () => {
        expect(() => answerOf({ status: "stopped", why: "fault" })).toThrow(new RestoreRefused("interrupted"));
    });

    it("answers a finished apply with its phrase and counts, never a path", () => {
        const whole = JSON.parse(answerOf(done("restored"))) as unknown;
        const partly = JSON.parse(answerOf(done("partly_restored", 1, 2))) as unknown;

        expect(whole).toEqual({ counts: { restored: 3, skipped: 1 }, phrase: "restored" });
        expect(partly).toEqual({ counts: { restored: 1, skipped: 2 }, phrase: "partly_restored" });
    });

    it("refuses with the fixed phrase a restore ended with, and never signs a list that does not fit", () => {
        expect(() => answerOf({ phrase: "session_running", status: "refused" })).toThrow(new RestoreRefused("session_running"));
        // 200 rows of long names do not fit the document: the person must see every file, so the answer is `too_many`, not a cut list.
        expect(() => answerOf(planned(200, "d".repeat(200)))).toThrow(new RestoreRefused("too_many"));
        expect(() => answerOf({ result: { phrase: "interrupted", restored: 0, restoreId: "x", skipped: 0 }, status: "done" })).toThrow(new RestoreRefused("interrupted"));
    });
});

describe("carrying out a restore call", () => {
    const root = { folderId: "f1", path: "/work" };

    it("plans on a dry run and applies with the token and the ticked rows otherwise", async () => {
        const seen: unknown[] = [];
        const checkpoints = {
            apply: async (...args: unknown[]) => {
                seen.push(["apply", ...args.slice(1)]);

                return done("restored");
            },
            plan: async (...args: unknown[]) => {
                seen.push(["plan", ...args.slice(1)]);

                return planned(1);
            },
        };

        expect(JSON.parse(await runRestore(checkpoints as never, root, { checkpointId: "ckpt_x", dryRun: true, selected: [] }))).toMatchObject({ phrase: "planned" });
        expect(JSON.parse(await runRestore(checkpoints as never, root, { checkpointId: "ckpt_x", dryRun: false, planToken: TOKEN, selected: [0, 2] }))).toMatchObject({
            phrase: "restored",
        });
        expect(seen).toEqual([
            ["plan", "ckpt_x"],
            ["apply", "ckpt_x", TOKEN, [0, 2]],
        ]);
    });

    it("answers anything that goes wrong inside with one fixed word, never the error's own text", async () => {
        const checkpoints = {
            apply: async () => {
                throw new Error("fatal: not a git repository: /home/person/secret-project/.git");
            },
            plan: async () => {
                throw new Error("EACCES: permission denied, open '/home/person/secret-project/.env'");
            },
        };

        for (const dryRun of [true, false]) {
            // eslint-disable-next-line no-await-in-loop -- one at a time
            const failure = await thrownBy(async () => await runRestore(checkpoints as never, root, { checkpointId: "ckpt_x", dryRun, selected: [] }));

            expect(failure).toEqual(new RestoreRefused("failed"));
            expect((failure as Error).message).not.toContain("secret-project");
        }
    });
});
