import { describe, expect, it } from "vitest";

import type { SettledRow } from "./settled-scan";
import { newSettledScan, scanSettledPage } from "./settled-scan";

const row = (id: string, order: number, role: string, extra: Partial<SettledRow> = {}): SettledRow => {
    return { _id: id, calls: [], isTool: role === "tool", order, results: [], role, status: "success", tool: role === "tool", ...extra };
};

/** The settled endpoint of a path given oldest first, read as one page. */
const settledOf = (path: SettledRow[]): string | null => {
    const scan = newSettledScan();

    scanSettledPage(scan, path.toReversed(), false);

    return scan.settledId;
};

describe("the settled endpoint of a path with tool calls", () => {
    it("ends after a reply whose call is answered inside it", () => {
        const path = [row("u1", 0, "user"), row("a1", 1, "assistant", { calls: ["A"] }), row("t1", 1, "tool", { results: ["A"] }), row("a2", 1, "assistant")];

        expect(settledOf(path)).toBe("a2");
    });

    it("ends after the continuation that answers an earlier call", () => {
        const path = [row("u1", 0, "user"), row("a1", 1, "assistant", { calls: ["A"] }), row("t1", 2, "tool", { results: ["A"] }), row("a2", 2, "assistant")];

        expect(settledOf(path)).toBe("a2");
    });

    it("does not end after a call whose result is missing", () => {
        const path = [row("u1", 0, "user"), row("a1", 1, "assistant", { calls: ["A"] }), row("u2", 2, "user")];

        expect(settledOf(path)).toBe("u1");
    });

    it("does not end after a call whose result answers a different call", () => {
        const path = [row("u1", 0, "user"), row("a1", 1, "assistant", { calls: ["A"] }), row("t1", 1, "tool", { results: ["Z"] }), row("u2", 2, "user")];

        expect(settledOf(path)).toBe("u1");
    });

    it("does not pair a call and a result that both have no id", () => {
        const path = [row("u1", 0, "user"), row("a1", 1, "assistant", { calls: [""] }), row("t1", 1, "tool", { results: [""] }), row("u2", 2, "user")];

        expect(settledOf(path)).toBe("u1");
    });

    it("does not end after a call whose result comes after the endpoint", () => {
        // The result of A is in the newest message, which also holds a call with no result, so that message is no endpoint; the steer between
        // the call and its result must not become one either, or the copy would keep the call without its result.
        const path = [
            row("u1", 0, "user"),
            row("a1", 1, "assistant", { calls: ["A"] }),
            row("u2", 2, "user"),
            row("t1", 3, "tool", { results: ["A"] }),
            row("a2", 3, "assistant", { calls: ["B"] }),
        ];

        expect(settledOf(path)).toBe("u1");
    });

    it("keeps looking below a call with no result for an earlier settled message", () => {
        const path = [row("u1", 0, "user"), row("a1", 1, "assistant"), row("u2", 2, "user"), row("a2", 3, "assistant", { calls: ["B"] }), row("u3", 4, "user")];

        expect(settledOf(path)).toBe("u2");
    });

    it("reads the same answer when the path arrives in pages", () => {
        const path = [
            row("u1", 0, "user"),
            row("a1", 1, "assistant", { calls: ["A"] }),
            row("u2", 2, "user"),
            row("t1", 3, "tool", { results: ["A"] }),
            row("a2", 3, "assistant", { calls: ["B"] }),
        ];
        const scan = newSettledScan();
        const newestFirst = path.toReversed();

        scanSettledPage(scan, newestFirst.slice(0, 2), true);
        scanSettledPage(scan, newestFirst.slice(2, 4), true);
        scanSettledPage(scan, newestFirst.slice(4), false);

        expect(scan.settledId).toBe("u1");
    });
});
