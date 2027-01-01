import { describe, expect, it } from "vitest";

import type { PermissionView } from "../../acp/types";
import { allowButtons, approveAllIds, barSignature, groupBySession } from "./permission-bar";

const view = (id: number, sessionId: string, overrides: Partial<PermissionView> = {}): PermissionView => {
    return {
        agentLabel: "Agent",
        batchable: true,
        command: null,
        details: "{}",
        detailsComplete: true,
        folder: "/work",
        hidesText: false,
        id,
        options: [{ kind: "allow_once", name: "Allow", optionId: "allow" }],
        plan: null,
        sessionId,
        target: null,
        tool: "Run",
        toolKind: "execute",
        ...overrides,
    };
};

describe("the approval bar", () => {
    it("groups the requests of one session together", () => {
        const groups = groupBySession([view(1, "a"), view(2, "b"), view(3, "a")]);

        expect(groups.map((group) => [group.sessionId, group.requests.map((request) => request.id)])).toEqual([
            ["a", [1, 3]],
            ["b", [2]],
        ]);
    });

    it("offers Allow all once for two or more requests, naming exactly those it shows", () => {
        const [group] = groupBySession([view(1, "a"), view(2, "a")]);

        expect(approveAllIds(group)).toEqual([1, 2]);

        // A request that arrives later is a new bar: the ids already drawn do not include it.
        const [redrawn] = groupBySession([view(1, "a"), view(2, "a"), view(3, "a")]);

        expect(approveAllIds(group)).toEqual([1, 2]);
        expect(approveAllIds(redrawn)).toEqual([1, 2, 3]);

        const before = barSignature([view(1, "a"), view(2, "a")]);
        const after = barSignature([view(1, "a"), view(2, "a"), view(3, "a")]);

        expect(before).not.toBe(after);
    });

    it("takes Allow all once away when the same requests turn non-batchable, and draws the bar again for it", () => {
        const waiting = [view(1, "a"), view(2, "a")];
        // The core marked the session while both waited: same ids, no longer approvable together.
        const marked = waiting.map((request) => {
            return { ...request, batchable: false };
        });

        expect(approveAllIds(groupBySession(waiting)[0])).toEqual([1, 2]);
        expect(approveAllIds(groupBySession(marked)[0])).toBeUndefined();
        // The window redraws only when the signature moves, so it has to move for this change alone.
        expect(barSignature(marked)).not.toBe(barSignature(waiting));
        expect(barSignature(waiting)).toBe(barSignature([view(1, "a"), view(2, "a")]));
    });

    it("does not offer it for a single request", () => {
        const [group] = groupBySession([view(1, "a")]);

        expect(approveAllIds(group)).toBeUndefined();
    });

    it("does not offer it when one request lacks an allow-once option or its full details", () => {
        const [incomplete] = groupBySession([view(1, "a"), view(2, "a", { batchable: false, detailsComplete: false })]);
        const [noAllow] = groupBySession([view(1, "a"), view(2, "a", { batchable: false, options: [] })]);

        expect(approveAllIds(incomplete)).toBeUndefined();
        expect(approveAllIds(noAllow)).toBeUndefined();
    });
});

const SPELLED_OUT = /^Allow once: Allow.+once$/u;

describe(allowButtons, () => {
    const command = { command: "npm test", kind: "execute" };
    const labels = (options: [optionId: string, name: string][], request: Parameters<typeof allowButtons>[1] = command) =>
        allowButtons(
            options.map(([optionId, name]) => {
                return { kind: "allow_once", name, optionId };
            }),
            request,
        ).map(({ label }) => label);

    it("says it plainly for the only option, whatever the agent calls it", () => {
        expect(labels([["yes", "Yes"]])).toEqual(["Allow once"]);
    });

    it("says Start for a plan, with the same option and the agent's own words where they tell more", () => {
        const plan = { kind: "switch_mode", plan: "1. Do it" };

        expect(labels([["default", "Yes, and manually approve edits"]], plan)).toEqual(["Start: Yes, and manually approve edits"]);
        expect(labels([["default", "Yes"]], { plan: "1. Do it" })).toEqual(["Start: Yes"]);
    });

    it("says it once for a plain option beside another, which keeps its name", () => {
        expect(labels([["allow_once", "Allow once"], ["sandbox", "Run in sandbox"]])).toEqual(["Allow once", "Allow once: Run in sandbox"]);
    });

    it("keeps the words of every option that lets more through, not only of the first", () => {
        expect(labels([["yes", "Yes"], ["acceptEdits", "Allow"]], { kind: "other" })).toEqual(["Allow once: Yes", "Allow once: Allow"]);
        expect(labels([["allow", "Allow"]], { kind: "switch_mode" })).toEqual(["Allow once: Allow"]);
    });

    it("keeps a plain name whose id says more", () => {
        expect(labels([["sandbox", "Run in sandbox"], ["allow-session", "Allow"]])).toEqual(["Allow once: Run in sandbox", "Allow once: Allow"]);
    });

    it("keeps the names of two options that would look the same without them", () => {
        expect(labels([["allow", "Allow"], ["allow-once", "Allow once"]])).toEqual(["Allow once: Allow", "Allow once: Allow once"]);
        expect(labels([["allow", "Allow once"], ["other", ""]])).toEqual(["Allow once: Allow once", "Allow once: "]);
    });

    it("keeps a name that only begins plainly, in any script", () => {
        expect(labels([["allow", "Allow \u{5168}\u{90E8}"], ["sandbox", "Run in sandbox"]])[0]).toBe("Allow once: Allow \u{5168}\u{90E8}");
    });

    it("keeps a name with a hidden character, spelled out", () => {
        const [label] = labels([["allow", "Allow\u{200B} once"], ["sandbox", "Run in sandbox"]]);

        expect(label).toMatch(SPELLED_OUT);
        expect(label).not.toContain("\u{200B}");
    });
});
