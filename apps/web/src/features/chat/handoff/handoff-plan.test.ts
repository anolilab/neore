/* eslint-disable unicorn/max-nested-calls -- a computer and its offers read as one line */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { HANDOFF_REASONS, handoffPlanOf, handoffReasonOf, handoffStageOf, handoffTargetsOf } from "./handoff-plan";

const NOW = 1_000_000;
const COUNTS = { changed: 1, deleted: 0, new: 0 };

describe("the reasons", () => {
    it("are exactly the backend's, and one this client does not know is failed", () => {
        const source = readFileSync(path.resolve(import.meta.dirname, "../../../../../../backend/lunora/acp/validators.ts"), "utf8");
        const start = source.indexOf("export const vHandoffReason");
        const block = source.slice(start, source.indexOf(");\n\n", start));

        expect([...block.matchAll(/v\.literal\("([a-z_]+)"\)/gu)].map((match) => match[1])).toEqual([...HANDOFF_REASONS]);
        expect(handoffReasonOf("/home/me/app")).toBe("failed");
    });
});

describe(handoffPlanOf, () => {
    it("keeps the rows it can read, with counts from the totals, and drops a reason it does not know", () => {
        const plan = {
            commits: 2,
            rows: [
                { change: "changed", fate: "copied", path: "a.ts" },
                { change: "new", fate: "stays", path: "notes.txt", why: "looks_secret" },
                { change: "new", fate: "stays", path: "vault/key.txt", why: "filtered" },
                { change: "new", fate: "stays", path: "b", why: "from_the_future" },
                { change: "new", fate: "nowhere", path: "c" },
            ],
            token: "t",
            totals: { copied: COUNTS, stays: COUNTS },
            unnamed: 1,
        };

        expect(handoffPlanOf({ plan, state: "ready" })).toEqual({
            kind: "list",
            plan: { ...plan, rows: [...plan.rows.slice(0, 3), { change: "new", fate: "stays", path: "b" }] },
        });
        expect(handoffPlanOf({ state: "ready" })).toEqual({ kind: "cleared" });
        expect(handoffPlanOf({ reason: "secret_in_commits", state: "failed" })).toEqual({ kind: "failed", reason: "secret_in_commits" });
        expect(handoffPlanOf(undefined)).toEqual({ kind: "waiting" });
    });
});

describe(handoffTargetsOf, () => {
    const offer = (folderId: string, repoKey?: string) => {
        return { agentKey: "claude", agentLabel: "Claude Code", folderId, folderLabel: "neore", ...(repoKey !== undefined && { repoKey }) };
    };
    const device = (_id: string, offers: ReturnType<typeof offer>[], extra = {}) => {
        return { _id, acpOffers: offers, lastSeenAt: NOW, name: _id, ...extra };
    };
    const session = { deviceId: "laptop", folderId: "f1" };
    const shown = (devices: Parameters<typeof handoffTargetsOf>[0]) =>
        handoffTargetsOf(devices, session, NOW).map((target) => [target.deviceId, target.folderId, target.sameRepository]);

    it("lists the other computers that are online, those with the chat's repository first", () => {
        expect(
            shown([
                device("laptop", [offer("f1", "r1"), offer("f2", "r1")]),
                device("desk", [offer("f3", "r2"), offer("f4", "r1")]),
                device("asleep", [offer("f5", "r1")], { lastSeenAt: 0 }),
                device("old", [offer("f6", "r1")], { updateRequired: true }),
            ]),
        ).toEqual([
            ["desk", "f4", true],
            ["desk", "f3", false],
        ]);
    });

    it("never takes two folders that name no repository for the same one", () => {
        expect(shown([device("laptop", [offer("f1")]), device("desk", [offer("f3")])])).toEqual([["desk", "f3", false]]);
    });
});

describe(handoffStageOf, () => {
    const stage = (work: unknown, session?: unknown) => handoffStageOf(work, session, { deviceId: "desk", requestId: "r1" });

    it("says nothing of an earlier handoff's row, and follows its own to the end", () => {
        expect(stage(null)).toEqual({ kind: "saving" });
        expect(stage({ requestId: "r0", state: "failed" })).toEqual({ kind: "saving" });
        expect(stage({ requestId: "r1", state: "planned" })).toEqual({ kind: "saving" });
        expect(stage({ requestId: "r1", state: "captured" }, { deviceId: "laptop", status: "ended" })).toEqual({ kind: "starting" });
        expect(stage({ requestId: "r1", state: "captured" }, { deviceId: "desk", status: "ended" })).toEqual({ kind: "unopened" });
        expect(stage({ requestId: "r1", state: "fetched" })).toEqual({ kind: "done" });
        expect(stage({ onRemote: true, reason: "target_offline", requestId: "r1", state: "failed" })).toEqual({
            kind: "failed",
            reason: "target_offline",
            saved: "yes",
        });
        expect(stage({ maybe: true, onRemote: true, reason: "push_unknown", requestId: "r1", state: "failed" })).toMatchObject({ saved: "maybe" });
        expect(stage({ maybe: true, onRemote: false, reason: "push_failed", requestId: "r1", state: "failed" })).toMatchObject({ saved: "no" });
    });
});
