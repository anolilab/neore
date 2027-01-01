import { describe, expect, it } from "vitest";

import { type CheckCalls, hostCheckOf, noteCheckCall } from "./reply-check";

type Event = NonNullable<Parameters<typeof noteCheckCall>[2]>;

const edit = (id = "edit", status = "completed"): Event => {
    return { id, kind: "tool", status: status as "completed", title: "Edit src/a.ts", toolKind: "edit" };
};

const run = (title: string, id = title, status = "completed"): Event => {
    return { id, kind: "tool", status: status as "completed", title, toolKind: "execute" };
};

const exit = (id: string, code: number | undefined, signal?: string): Event => {
    return { exit: { ...(code !== undefined && { code }), ...(signal !== undefined && { signal }) }, id, kind: "tool_output", output: "" };
};

const checkOf = (...events: Event[]) => {
    const calls: CheckCalls = new Map();

    for (const [seq, event] of events.entries()) {
        noteCheckCall(calls, seq, event);
    }

    return hostCheckOf(calls);
};

/** The check of one command run after an edit, with `code` as its terminal's exit. */
const after = (command: string, code?: number, status = "completed") =>
    checkOf(edit(), run(command, "c", status), ...(code === undefined ? [] : [exit("c", code)]));

describe("the check line of a coding agent's turn", () => {
    it("says a check passed only for an exit code of 0, and failed for another one", () => {
        expect(after("pnpm test", 0)).toEqual({ labels: ["pnpm test"], result: "passed" });
        expect(after("pnpm run typecheck", 2)).toEqual({ labels: ["pnpm typecheck"], result: "failed" });
    });

    it("never takes a call without an exit code as passed", () => {
        expect(after("pnpm test")).toEqual({ labels: ["pnpm test"], result: "unknown" });
        expect(after("pnpm test", undefined, "in_progress")?.result).toBe("unknown");
        expect(checkOf(edit(), run("pnpm test", "c"), exit("c", undefined, "SIGKILL"))?.result).toBe("unknown");
        // The agent's own word that the call failed.
        expect(after("pnpm test", undefined, "failed")?.result).toBe("failed");
        expect(after("pnpm test", 0, "failed")?.result).toBe("unknown");
    });

    it("drops the exit when a later output of the same call has none", () => {
        expect(checkOf(edit(), run("pnpm test", "c"), exit("c", 0), { id: "c", kind: "tool_output", output: "…" })?.result).toBe("unknown");
    });

    it("does not count a check that ran before the last edit", () => {
        expect(checkOf(edit("e1"), run("pnpm test", "c"), exit("c", 0), edit("e2"))).toEqual({ labels: [], result: "none" });
        expect(checkOf(run("pnpm test", "c"), exit("c", 0), edit())).toEqual({ labels: [], result: "none" });
    });

    it("cannot tell the result of a check that was begun before the edit ended", () => {
        expect(checkOf(edit("e", "pending"), run("pnpm test", "c", "pending"), edit("e"), run("pnpm test", "c"), exit("c", 0))?.result).toBe("unknown");
    });

    it("keeps an edit that was declined or failed from hiding a check", () => {
        expect(checkOf(edit("e1"), run("pnpm test", "c"), exit("c", 0), edit("e2", "declined"), edit("e3", "failed"))?.result).toBe("passed");
    });

    it("says nothing when no edit of the agent's is among the calls", () => {
        expect(checkOf(run("pnpm test", "c"), exit("c", 0))).toBeUndefined();
        expect(hostCheckOf(undefined)).toBeUndefined();
    });

    it("reads a command that ran no check as none", () => {
        for (const command of [
            "git status",
            "cat vitest.config.ts",
            'git commit -m "x; pnpm test"',
            "echo 'pnpm lint'",
            "pnpm add vitest",
            "pnpm test --help",
            "pnpm run test:watch",
            "tsc --version",
            "cargo test --no-run",
            "cat > notes.md <<'EOF'\npnpm test\nEOF",
        ]) {
            expect(after(command, 0), command).toEqual({ labels: [], result: "none" });
        }

        expect(checkOf(edit(), run("pnpm test", "c", "declined"))?.result).toBe("none");
    });

    it("knows checks behind wrappers, filters and task runners", () => {
        const labels: [string, string][] = [
            ["`cd apps/web && pnpm test`", "pnpm test"],
            ["CI=1 timeout 600 pnpm --filter @neore/web run lint:types 2>&1", "pnpm lint:types"],
            ["pnpm vis run test --projects=@neore/web", "vis test"],
            ["npx vitest run src/a.test.ts", "vitest"],
            ["pnpm exec tsc --noEmit", "tsc"],
            ["cargo test -p core", "cargo test"],
            ["python -m pytest -q", "pytest"],
            ["(cd x && go test ./...)", "go test"],
            ['bash -lc "pnpm build"', "pnpm build"],
            ["prettier --check .", "prettier --check"],
        ];

        for (const [command, label] of labels) {
            expect(after(command, 0), command).toEqual({ labels: [label], result: "passed" });
        }
    });

    it("cannot tell the exit of a check in a pipe, a list or a cut title", () => {
        for (const command of ["pnpm test 2>&1 | tail -20", "pnpm test; echo done", "pnpm test || true", `pnpm test ${"x".repeat(500)}`]) {
            expect(after(command, 0), command.slice(0, 40)).toEqual({ labels: ["pnpm test"], result: "unknown" });
        }
    });

    it("reads an && chain: passed as a whole, failed only when every command in it is a check", () => {
        expect(after("pnpm lint && pnpm test", 0)).toEqual({ labels: ["pnpm lint && pnpm test"], result: "passed" });
        expect(after("pnpm lint && pnpm test", 1)?.result).toBe("failed");
        expect(after("pnpm install && pnpm test", 0)?.result).toBe("passed");
        expect(after("pnpm install && pnpm test", 1)?.result).toBe("unknown");
    });

    it("takes a command that rewrites files as a change", () => {
        for (const command of ["prettier --write .", "sed -i s/a/b/ src/a.ts", "pnpm format", "cargo fmt", "pnpm test && pnpm format"]) {
            expect(checkOf(edit(), run("pnpm test", "c"), exit("c", 0), run(command, "w"), exit("w", 0)), command).toEqual({ labels: [], result: "none" });
        }

        // A fixing check judges what it leaves, and makes what ran before it old.
        expect(checkOf(edit(), run("pnpm test", "t"), exit("t", 1), run("pnpm lint --fix", "f"), exit("f", 0))).toEqual({
            labels: ["pnpm lint"],
            result: "passed",
        });
        expect(after("pnpm format && pnpm test", 0)?.result).toBe("passed");
    });

    it("shows the worst result, and judges a command run again by its last run", () => {
        expect(checkOf(edit(), run("eslint .", "l"), exit("l", 0), run("tsc", "t"), exit("t", 2), run("pnpm test | tail", "p"))).toEqual({
            labels: ["tsc"],
            result: "failed",
        });
        expect(checkOf(edit(), run("pnpm test", "a"), exit("a", 1), run("pnpm test", "b"), exit("b", 0))?.result).toBe("passed");
    });

    it("counts the calls of the agent's own sub-agents, which have no exit code", () => {
        const child = (title: string, toolKind: string): Event => {
            return { id: title, kind: "child_tool", spawnId: "s", status: "completed", title, toolKind };
        };

        expect(checkOf(child("Edit a", "edit"), child("pnpm test", "execute"))?.result).toBe("unknown");
        expect(checkOf(run("pnpm test", "c"), exit("c", 0), child("Edit a", "edit"))?.result).toBe("none");
    });

    it("stores no argument of a command", () => {
        expect(after("API_KEY=sk-live-abcdefghijklmnopqrstuvwxyz123456 vitest run --token=hunter2 secret/path", 0)).toEqual({
            labels: ["vitest"],
            result: "passed",
        });
    });
});
