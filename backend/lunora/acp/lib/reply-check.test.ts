import { describe, expect, it } from "vitest";

import { type CheckCalls, hostCheckOf, noteCheckCall } from "./reply-check";

type Event = NonNullable<Parameters<typeof noteCheckCall>[2]>;

const edit = (id = "edit", status = "completed"): Event => {
    return { id, kind: "tool", status: status as "completed", title: "Edit src/a.ts", toolKind: "edit" };
};

const run = (title: string, id = title, status = "completed"): Event => {
    return { id, kind: "tool", status: status as "completed", title, toolKind: "execute" };
};

/** What a terminal that ran the call's title ended with. */
const exit = (id: string, code: number | undefined, signal?: string, exitOfTitle: boolean | null = true): Event => {
    return {
        exit: { ...(code !== undefined && { code }), ...(signal !== undefined && { signal }) },
        ...(exitOfTitle !== null && { exitOfTitle }),
        id,
        kind: "tool_output",
        output: "",
    };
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

/** An edit, a check that passed, and then `command`, which ended well. */
const passedThen = (command: string) => checkOf(edit(), run("pnpm test", "t"), exit("t", 0), run(command, "x"), exit("x", 0));

describe("a check is said to have passed only when that is certain", () => {
    it.each([
        "pnpm test",
        "`cd apps/web && pnpm test`",
        "pnpm test 2>/dev/null",
        "pnpm test -- --reporter=dot",
        "CI=1 timeout 600 pnpm run lint:types 2>&1",
        "timeout -k 5 600 pnpm test",
        "npx -y vitest run",
        "npx --yes tsc",
        "yarn workspace web test",
        "./gradlew clean test",
        "./node_modules/.bin/eslint .",
        'bash -lc "pnpm build"',
        "cargo test",
        "go test ./...",
        "prettier --check .",
        "pnpm lint && pnpm test",
        "git status && pnpm test",
        "yarn build",
        "yarn run check",
        "mocha test/a.spec.js",
    ])("%s with exit 0 passed", (command) => {
        expect(after(command, 0)?.result).toBe("passed");
    });

    it.each([
        // Handed to a shell beside other commands.
        'bash -c "pnpm test --run" || echo "failed"',
        "bash -c 'pnpm test --run' | tee 'log'",
        "sh -c 'cd web && pnpm vitest run' ; echo 'done'",
        // A comment and a here-string are not understood.
        "true # && pnpm test",
        "pnpm test <<< y\ntrue",
        // Arguments with which nothing is checked, or which are not known.
        "pnpm --help test",
        "turbo run test --dry",
        "turbo run test --dry=json",
        "make -n test",
        "gradle test -m",
        "tsc -b --dry",
        "vitest list",
        "pytest --co",
        "go test -list .",
        "jest -v",
        "eslint -v",
        "tsc --build --clean",
        "jest --clearCache",
        "mvn test -DskipTests",
        "jest --passWithNoTests",
        "vitest run --passWithNoTests",
        "pnpm test --passWithNoTests",
        "pnpm --if-present test",
        "pnpm run --if-present test",
        "make -C build clean",
        "tsc --version",
        "cargo test --no-run",
        "pnpm test --help",
        "pnpm run test:watch",
        "PYTEST_ADDOPTS=--collect-only pytest",
        "pnpm test | tail -20",
        "pnpm test; echo done",
        "pnpm test || true",
        "pnpm test &",
        "! pnpm test",
        "pnpm test > out.log",
        "pnpm test $EXTRA",
        "(pnpm test)",
        "npm vitest",
        "yarn check",
        "bun build ./src/index.ts",
        "mocha init out",
        "./scripts/test",
        "pnpm install && pnpm test",
        `pnpm test ${"x".repeat(500)}`,
    ])("%s with exit 0 did not", (command) => {
        expect(after(command, 0)?.result).not.toBe("passed");
    });

    it.each([
        "git stash pop",
        "cat > src/a.ts <<'EOF'\nexport const a = 1;\nEOF",
        "echo x >> f",
        "git apply fix.patch",
        "git checkout -- src",
        "rm src/a.ts",
        "mv a.ts b.ts",
        "prettier -w .",
        "gofmt -w .",
        "black .",
        "cargo fix",
        "cargo fmt",
        "jest -u",
        "biome check --apply",
        "sed -i s/a/b/ src/a.ts",
        "pnpm format",
        "pnpm lint --fix",
        "pnpm run lint:eslint:fix",
        "pnpm install",
        "git commit -m done",
        "find . -name '*.tmp' -delete",
        "sed -n -e 1w out a.ts",
        "./ls",
    ])("a check before `%s` is not known any more", (command) => {
        expect(passedThen(command)?.result).toBe("unknown");
    });

    it.each(["git stash && pnpm test && git stash pop", "pnpm test && pnpm format", "pnpm format && pnpm test", "pnpm test 2>&1 | tee log"])(
        "%s did not pass",
        (command) => {
            expect(after(command, 0)?.result).toBe("unknown");
        },
    );

    it("is not known after a command before the check that may have changed files", () => {
        expect(checkOf(edit(), run("git stash", "s"), exit("s", 0), run("pnpm test", "t"), exit("t", 0))?.result).toBe("unknown");
    });

    it.each([
        "git status",
        "git diff --stat HEAD~1",
        "ls -la src",
        "cat package.json",
        "rg -n TODO src",
        "sed -n 1,40p src/a.ts",
        "git log -5 --oneline | head -n 3",
    ])("a check before `%s` stays passed", (command) => {
        expect(passedThen(command)?.result).toBe("passed");
    });

    it("takes a call of an unknown kind after the edit as one that may have changed files, and a reading one not", () => {
        const call = (toolKind: string): Event => {
            return { id: "o", kind: "tool", status: "completed", title: "Something", toolKind };
        };

        expect(checkOf(edit(), run("pnpm test", "t"), exit("t", 0), call("other"))?.result).toBe("unknown");
        expect(checkOf(edit(), run("pnpm test", "t"), exit("t", 0), call("read"), call("think"))?.result).toBe("passed");
    });
});

describe("the check line of a coding agent's turn", () => {
    it("names the check, and failed for an exit code of the check's own", () => {
        expect(after("pnpm test", 0)).toEqual({ labels: ["pnpm test"], result: "passed" });
        expect(after("pnpm run typecheck", 2)).toEqual({ labels: ["pnpm typecheck"], result: "failed" });
    });

    it.each([124, 126, 127, 130, 137])("reads exit %i as not known: the shell's or a limit's, not the check's", (code) => {
        expect(after("pnpm test", code)?.result).toBe("unknown");
    });

    it("never takes a call without an exit code as passed", () => {
        expect(after("pnpm test")).toEqual({ labels: ["pnpm test"], result: "unknown" });
        expect(after("pnpm test", undefined, "in_progress")?.result).toBe("unknown");
        expect(checkOf(edit(), run("pnpm test", "c"), exit("c", undefined, "SIGKILL"))?.result).toBe("unknown");
        // The agent's own word that the call failed.
        expect(after("pnpm test", undefined, "failed")?.result).toBe("failed");
        expect(after("pnpm test", 0, "failed")?.result).toBe("unknown");
    });

    it("reads an exit code only where the computer says its terminal ran the title", () => {
        for (const code of [0, 1]) {
            expect(checkOf(edit(), run("pnpm test", "c"), exit("c", code, undefined, false))?.result).toBe("unknown");
            // A computer of an older build says nothing of the title.
            expect(checkOf(edit(), run("pnpm test", "c"), exit("c", code, undefined, null))?.result).toBe("unknown");
        }
    });

    it("drops an exit that a later report of the same call does not carry over", () => {
        expect(checkOf(edit(), run("pnpm test", "c"), exit("c", 0), { id: "c", kind: "tool_output", output: "…" })?.result).toBe("unknown");
        // The exit was compared with the title it came beside.
        expect(checkOf(edit(), run("pnpm test | tail", "c"), exit("c", 0), run("pnpm test", "c"))?.result).toBe("unknown");
    });

    it("does not count a check that ran before the last edit", () => {
        expect(checkOf(edit("e1"), run("pnpm test", "c"), exit("c", 0), edit("e2"))).toEqual({ labels: [], result: "none" });
        expect(checkOf(run("pnpm test", "c"), exit("c", 0), edit())).toEqual({ labels: [], result: "none" });
    });

    it.each(["pending", "in_progress"])("counts an edit still %s as later than every check", (status) => {
        expect(checkOf(edit("e1"), edit("e2", status), run("pnpm test", "c"), exit("c", 0))).toEqual({ labels: [], result: "none" });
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

    it.each([
        "git status",
        "cat vitest.config.ts",
        'git commit -m "x; pnpm test"',
        "echo 'pnpm lint'",
        "pnpm add vitest",
        "cat > notes.md <<'EOF'\npnpm test\nEOF",
    ])("reads `%s` as no check", (command) => {
        expect(after(command, 0)).toEqual({ labels: [], result: "none" });
    });

    // Each starts a line with a word every object has.
    it.each([
        "cat > a.ts <<\\EOF\nclass A {\n    constructor(private x: number) {}\n}\nEOF",
        "constructor x",
        "toString x",
        "valueOf",
        "cargo constructor",
        "constructor run test",
        "pnpm toString",
    ])("reads `%s` without throwing", (command) => {
        expect(after(command, 0)?.result).toBe("none");
    });

    it.each([
        ["vitest run src/a.test.ts -t one", "vitest …"],
        ["pnpm exec tsc --noEmit -p tsconfig.json", "tsc …"],
        ["pnpm --filter @neore/web run lint:types", "pnpm lint:types …"],
        ["pnpm vis run test --projects=@neore/web", "vis test …"],
        ["cargo test -p core", "cargo test …"],
        ["python -m pytest -q tests", "pytest …"],
        ["yarn workspace web test", "yarn test …"],
        ["pnpm test", "pnpm test"],
        ["go test ./...", "go test"],
        ["./gradlew clean test", "gradlew test"],
    ])("labels `%s` as %s", (command, label) => {
        expect(after(command, 0)).toEqual({ labels: [label], result: "passed" });
    });

    it("reads an && chain: passed as a whole, failed only when every command in it is a check", () => {
        expect(after("pnpm lint && pnpm test", 0)).toEqual({ labels: ["pnpm lint && pnpm test"], result: "passed" });
        expect(after("pnpm lint && pnpm test", 1)?.result).toBe("failed");
        expect(after("git status && pnpm test", 1)?.result).toBe("unknown");
    });

    it("shows the worst result of every run after the last edit, a command run again included", () => {
        expect(checkOf(edit(), run("eslint .", "l"), exit("l", 0), run("tsc", "t"), exit("t", 2), run("pnpm test | tail", "p"))).toEqual({
            labels: ["tsc"],
            result: "failed",
        });
        // The same words may have run in another folder.
        expect(checkOf(edit(), run("pnpm test", "a"), exit("a", 1), run("cd ../b", "d"), run("pnpm test", "b"), exit("b", 0))?.result).toBe("failed");
    });

    it("counts the calls of the agent's own sub-agents, which have no exit code", () => {
        const child = (title: string, toolKind: string): Event => {
            return { id: title, kind: "child_tool", spawnId: "s", status: "completed", title, toolKind };
        };

        expect(checkOf(child("Edit a", "edit"), child("pnpm test", "execute"))?.result).toBe("unknown");
        expect(checkOf(run("pnpm test", "c"), exit("c", 0), child("Edit a", "edit"))?.result).toBe("none");
    });

    it("stores no word of a command but those it knows itself", () => {
        const token = ["ghp", "a1B2c3".repeat(6)].join("_");

        for (const command of [`make test:${token}`, `pnpm run test:${token}`, `vitest run --token=${token} src/${token}.ts`, `API_KEY=${token} vitest run`]) {
            const check = after(command, 0);

            expect(check?.result, command).not.toBe("passed");
            expect(check?.labels.join(" "), command).not.toContain("ghp");
        }
    });
});
