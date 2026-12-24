/**
 * The closed forms a coding agent's text is cut to before it is kept: a command's short form, and a turn's plan and
 * terminal commands. Where the checkpoint is written, applied and dropped is driven in `../switch.test.ts`.
 */
import { describe, expect, it } from "vitest";

import { jsonBytes } from "../../agent/handoff";
import { renderWorkState, WITHHELD_TITLE, WORK_STATE_MAX_BYTES, WORK_STATE_MAX_CHARACTERS } from "../../agent/work-state";
import { checkLabelOf, checkpointStateOf } from "./work-checkpoint";

// Shapes `redactSecrets` knows, built so this file holds no literal that looks like a credential.
const RANDOM = "aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY".repeat(2);
const API_KEY = ["sk", "-proj-", RANDOM].join("");
const COUNTED = /^and (\d+) more$/u;

type Events = Parameters<typeof checkpointStateOf>[0];

const chunksOf = (...oldestFirst: unknown[]): Events =>
    oldestFirst.toReversed().map((event) => {
        return { event };
    }) as never;
const plan = (...entries: [string, "completed" | "in_progress" | "pending"][]) => {
    return {
        entries: entries.map(([content, status]) => {
            return { content, priority: "medium", status };
        }),
        kind: "plan",
    };
};
const tool = (id: string, title: string, toolKind = "execute") => {
    return { id, kind: "tool", status: "completed", title, toolKind };
};
const output = (id: string, exit?: { code?: number; signal?: string }) => {
    return { ...(exit && { exit }), id, kind: "tool_output", output: "OUTPUT" };
};

describe("checkLabelOf", () => {
    it.each([
        ["`pnpm lint:types`", "pnpm lint:types"],
        ["pnpm exec vitest run lunora/acp", "pnpm exec vitest"],
        ["/usr/local/bin/pnpm test --filter @neore/backend", "pnpm test"],
        ["cargo test -p device-core", "cargo test"],
        ["CI=1 NODE_ENV=test pnpm test", "pnpm test"],
        ["cd backend && pnpm codegen", "pnpm codegen"],
        ["pnpm test 2>&1", "pnpm test"],
        ['grep "needle" src', "grep"],
        ["deploy --region abc production", "deploy"],
        [`make ${"x".repeat(41)} all`, "make"],
    ])("shortens %s", (command, label) => {
        expect(checkLabelOf(command)).toBe(label);
    });

    it.each([
        "pnpm test | tail -20",
        "pnpm lint; echo done",
        "pnpm lint && pnpm test",
        "pnpm test || true",
        "pnpm dev & curl localhost",
        "pnpm test\necho ok",
        "--version",
        "",
        `echo ${"x ".repeat(260)}`,
    ])("has none for %j, whose exit code is not one command's", (command) => {
        expect(checkLabelOf(command)).toBeUndefined();
    });

    it.each([`API_TOKEN=${RANDOM} pnpm deploy`, `curl -H 'Authorization: Bearer ${RANDOM}' https://example.com`, `vault write ${API_KEY}`])(
        "withholds a command that holds a secret (%#)",
        (command) => {
            expect(checkLabelOf(command)).toBe(WITHHELD_TITLE);
        },
    );
});

describe("checkpointStateOf", () => {
    it("takes the newest plan and the newest three terminal commands, and never their output", () => {
        const state = checkpointStateOf(
            chunksOf(
                plan(["old", "pending"]),
                tool("1", "pnpm build"),
                output("1", { code: 0 }),
                tool("2", "pnpm lint"),
                output("2", { code: 1 }),
                plan(["Add the table", "completed"], ["Wire the query", "in_progress"], ["Add the page", "pending"]),
                tool("3", "pnpm codegen"),
                output("3", { code: 0 }),
                tool("4", "pnpm test"),
                output("4", { code: 2 }),
                tool("5", "Read the schema", "read"),
                { kind: "text", text: "done" },
            ),
        );

        expect(state).toStrictEqual({
            entries: [
                { status: "done", title: "Add the table" },
                { status: "in_progress", title: "Wire the query" },
                { status: "open", title: "Add the page" },
            ],
            lastChecks: [
                { exit: 2, label: "pnpm test" },
                { exit: 0, label: "pnpm codegen" },
                { exit: 1, label: "pnpm lint" },
            ],
        });
        expect(JSON.stringify(state)).not.toContain("OUTPUT");
    });

    it("lets a command's newest report decide: a later run with no exit code hides the earlier one", () => {
        const earlier = [tool("1", "pnpm test"), output("1", { code: 0 })];

        expect(checkpointStateOf(chunksOf(...earlier, tool("2", "pnpm test")))).toBeUndefined();
        expect(checkpointStateOf(chunksOf(...earlier, tool("2", "pnpm test"), output("2", { signal: "SIGKILL" })))).toBeUndefined();
        expect(checkpointStateOf(chunksOf(...earlier, tool("2", "pnpm test"), output("2", { code: 1 })))?.lastChecks).toStrictEqual([
            { exit: 1, label: "pnpm test" },
        ]);
    });

    it("keeps two commands apart that shorten to the same words", () => {
        const state = checkpointStateOf(
            chunksOf(tool("1", "pnpm --filter web test"), output("1", { code: 1 }), tool("2", "pnpm --filter ui lint"), output("2", { code: 0 })),
        );

        expect(state?.lastChecks).toStrictEqual([
            { exit: 0, label: "pnpm" },
            { exit: 1, label: "pnpm" },
        ]);
    });

    it("takes a command rerun in backticks as the same one", () => {
        const state = checkpointStateOf(chunksOf(tool("1", "pnpm test"), output("1", { code: 1 }), tool("2", "`pnpm test`"), output("2", { code: 0 })));

        expect(state?.lastChecks).toStrictEqual([{ exit: 0, label: "pnpm test" }]);
    });

    it("has nothing for a turn with no plan and no finished command", () => {
        expect(checkpointStateOf(chunksOf({ kind: "text", text: "hello" }, tool("1", "Edit a file", "edit"), output("1")))).toBeUndefined();
        expect(checkpointStateOf(chunksOf(plan()))).toBeUndefined();
    });

    it("cuts an oversize plan to what a handoff shows and counts the rest, inside both size caps", () => {
        const long = "y".repeat(500);
        const many = Array.from({ length: 50 }, (_, index): [string, "completed" | "pending"] => [
            `${String(index)} ${long}`,
            index < 25 ? "completed" : "pending",
        ]);
        const state = checkpointStateOf(chunksOf(plan(...many)));

        expect(state?.entries).toHaveLength(20);
        expect(state?.omitted).toStrictEqual({ done: 15, open: 15 });
        expect(state?.entries.every((entry) => [...entry.title].length <= 100)).toBe(true);

        const host = renderWorkState({ capturedAt: 0, ...state! }, "host") ?? "";
        const cloud = renderWorkState({ capturedAt: 0, ...state! }, "cloud") ?? "";

        expect(jsonBytes(host)).toBeLessThanOrEqual(WORK_STATE_MAX_BYTES);
        expect(cloud.length).toBeLessThanOrEqual(WORK_STATE_MAX_CHARACTERS);

        // Every task is either shown or counted: 25 of each were reported.
        for (const [section, text] of [
            ["marked done by the previous agent: ", host],
            ["open: ", host],
        ] as const) {
            const line = text.split("\n").find((candidate) => candidate.startsWith(`> ${section}`)) ?? "";
            const shown = line.slice(`> ${section}`.length).split(" | ");
            const counted = Number(COUNTED.exec(shown.at(-1) ?? "")?.[1]);

            expect(shown.length - 1 + counted).toBe(25);
        }
    });

    it("withholds a task and a command that look like secrets", () => {
        const state = checkpointStateOf(chunksOf(plan([`Rotate ${API_KEY}`, "pending"]), tool("1", `vault write ${API_KEY}`), output("1", { code: 0 })));

        expect(state?.entries).toStrictEqual([{ status: "open", title: WITHHELD_TITLE }]);
        expect(state?.lastChecks).toStrictEqual([{ exit: 0, label: WITHHELD_TITLE }]);
        expect(renderWorkState({ capturedAt: 0, ...state! }, "host")).toContain(`\`${WITHHELD_TITLE}\` exited 0`);
    });
});
