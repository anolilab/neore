/**
 * The review of command servers found in other agents' user-level files, with the core and the dialog faked. The cases are the
 * decisions: nothing is read without the person's yes naming the files, only ticked servers are asked about, each is confirmed
 * with its exact command line, and only the ones confirmed reach the core. No variable value is ever in what this module holds.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CommandsView } from "./mcp-commands";
import { COMMANDS_REVIEW_TTL_MS, McpCommands } from "./mcp-commands";
import { MAX_DETAIL_CHARS } from "./mcp-import";
import type { DeviceCore } from "./types";

/** The defaults of a row the core offers: sandboxed, no variables, nothing to note. */
const ROW = { args: [], command: null, envNames: [], issues: [], network: "off", networkGap: null, offered: true, sandboxed: true, skips: [] };

const FILES = [
    {
        entries: [
            { ...ROW, args: ["-y", "files-server"], command: "npx", envNames: ["FILES_KEY", "FROM_SHELL", "NODE_OPTIONS"], id: "0:0", issues: ["env_var_reference"], name: "files", network: "dependencies" },
            { ...ROW, command: "/usr/bin/tool", id: "0:1", name: "tool" },
            { ...ROW, command: null, id: "0:2", issues: ["relative_command"], name: "relative", offered: false },
            { ...ROW, command: null, id: "0:3", name: "app-db", offered: false, skips: ["project_scoped"] },
            { ...ROW, args: ["--dir", "my folder"], command: "bare", id: "0:4", name: "bare", sandboxed: false },
        ],
        reason: null,
        status: "read",
        tool: "claude",
    },
    { entries: [], reason: null, status: "missing", tool: "cursor" },
];

interface Harness {
    answers: boolean[];
    asked: { accept: string; detail: string; message: string }[];
    commands: McpCommands;
    core: Record<string, ReturnType<typeof vi.fn>>;
    /** While `held`, a question waits for `release`. */
    gate: { held: boolean; release: (answer: boolean) => void };
}

const harness = (files: unknown = FILES, detail = "  /home/me/.claude.json\n  /home/me/.cursor/mcp.json"): Harness => {
    const core = {
        mcpCommandsAdd: vi.fn(async (_id: number, ids: string[]) => JSON.stringify({ added: ids.map((id) => `server-${id}`), skipped: [] })),
        mcpCommandsDiscard: vi.fn(),
        mcpCommandsPlan: vi.fn(async (_tools: string[]) => JSON.stringify({ detail, id: 5 })),
        mcpCommandsRun: vi.fn(async (_id: number) => JSON.stringify(files)),
    };
    const asked: Harness["asked"] = [];
    const answers: boolean[] = [];
    const gate: Harness["gate"] = { held: false, release: () => {} };
    const commands = new McpCommands({
        confirm: async (options) => {
            asked.push(options);

            if (gate.held) {
                return new Promise<boolean>((resolve) => {
                    gate.release = resolve;
                });
            }

            return answers.shift() ?? true;
        },
        core: () => core as unknown as DeviceCore,
    });

    return { answers, asked, commands, core, gate };
};

const open = async (setup: Harness): Promise<CommandsView> => {
    const view = await setup.commands.start();

    if (view === null) {
        throw new Error("the review did not open");
    }

    return view;
};

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("looking for command servers", () => {
    it("asks only about the user-level files of four tools, naming every file, and reads nothing on a no", async () => {
        const setup = harness();

        setup.answers.push(false);

        await expect(setup.commands.start()).resolves.toBeNull();
        expect(setup.core.mcpCommandsPlan).toHaveBeenCalledWith(["claude", "cursor", "gemini", "windsurf"]);
        expect(setup.asked).toHaveLength(1);
        expect(setup.asked[0]?.detail).toBe("  /home/me/.claude.json\n  /home/me/.cursor/mcp.json");
        expect(setup.core.mcpCommandsRun).not.toHaveBeenCalled();
        expect(setup.core.mcpCommandsDiscard).toHaveBeenCalledWith(5);
        expect(setup.commands.current()).toBeNull();
    });

    it("reads nothing for a window that closed while the question was open", async () => {
        const setup = harness();

        setup.gate.held = true;

        const pending = setup.commands.start();

        await vi.waitFor(() => expect(setup.asked).toHaveLength(1));
        setup.commands.windowClosed();
        setup.gate.release(true);

        await expect(pending).resolves.toBeNull();
        expect(setup.core.mcpCommandsRun).not.toHaveBeenCalled();
        expect(setup.core.mcpCommandsDiscard).toHaveBeenCalledWith(5);
        expect(setup.commands.current()).toBeNull();
    });

    it("refuses a list of files that no dialog can show whole, and asks nothing", async () => {
        const setup = harness(FILES, "x".repeat(MAX_DETAIL_CHARS + 1));

        await expect(setup.commands.start()).rejects.toThrow("too many files");
        expect(setup.asked).toHaveLength(0);
        expect(setup.core.mcpCommandsDiscard).toHaveBeenCalledWith(5);
    });

    it("draws the command line of a server that can be ticked, and no line for one that cannot", async () => {
        const setup = harness();
        const view = await open(setup);
        const [claude, cursor] = view.files;

        expect(claude?.source).toBe("Claude Code");
        expect(claude?.rows.map((row) => [row.id, row.line])).toStrictEqual([
            ["0:0", "npx -y files-server"],
            ["0:1", "/usr/bin/tool"],
            ["0:2", null],
            ["0:3", null],
            // An argument with a space is quoted, so the boundary between two arguments is never lost.
            ["0:4", 'bare --dir "my folder"'],
        ]);
        expect(claude?.rows[0]?.envNames).toStrictEqual(["FILES_KEY", "FROM_SHELL", "NODE_OPTIONS"]);
        // A server that will not run in the sandbox is a warning in the list too.
        expect(claude?.rows[4]?.notes[0]).toContain("NOT sandboxed");
        expect(claude?.rows[3]?.notes).toStrictEqual(["it belongs to one folder in that file, not to the account"]);
        expect(cursor?.note).toBe("there is no file");
        expect(setup.commands.current()).toBe(view);
    });
});

describe("adding the ticked servers", () => {
    it("confirms each ticked server with its exact line and tier, and hands the core only the ones confirmed", async () => {
        const setup = harness();
        const view = await open(setup);

        setup.asked.length = 0;
        setup.answers.push(true, false, true);

        const result = await setup.commands.add(view.reviewId, ["0:0", "0:1", "0:4"]);

        expect(setup.asked.map((question) => question.message)).toStrictEqual(["Add “files” as a local server?", "Add “tool” as a local server?", "Add “bare” as a local server?"]);
        expect(setup.asked[0]?.detail).toContain("npx -y files-server");
        expect(setup.asked[0]?.detail).toContain("Network: Common dependencies only.");
        expect(setup.asked[0]?.detail).toContain("values kept on this computer: FILES_KEY, FROM_SHELL, NODE_OPTIONS");
        expect(setup.asked[0]?.detail).toContain("NODE_OPTIONS can change which code it loads, and its value is not shown here.");
        expect(setup.asked[0]?.detail).toContain("never expanded");
        expect(setup.asked[0]?.detail).toContain("Sandboxed.");
        expect(setup.asked[2]?.detail).toContain("NOT sandboxed: runs with your full access");
        expect(setup.core.mcpCommandsAdd).toHaveBeenCalledWith(5, ["0:0", "0:4"]);
        expect(result).toStrictEqual({ added: ["server-0:0", "server-0:4"], declined: 1, skipped: [] });
        // The core ended the review, so the window has none.
        expect(setup.commands.current()).toBeNull();
    });

    it("keeps the review open and writes nothing when no server is confirmed", async () => {
        const setup = harness();
        const view = await open(setup);

        setup.answers.push(false);

        await expect(setup.commands.add(view.reviewId, ["0:1"])).resolves.toStrictEqual({ added: [], declined: 1, skipped: [] });
        expect(setup.core.mcpCommandsAdd).not.toHaveBeenCalled();
        expect(setup.commands.current()).toBe(view);
    });

    it("refuses a row that is not offered, an unknown row and another review, and writes nothing", async () => {
        const setup = harness();
        const view = await open(setup);

        await expect(setup.commands.add(view.reviewId, ["0:2"])).rejects.toThrow("not a row of this review");
        await expect(setup.commands.add(view.reviewId, ["9:9"])).rejects.toThrow("not a row of this review");
        await expect(setup.commands.add("another", ["0:1"])).rejects.toThrow("no longer open");
        expect(setup.core.mcpCommandsAdd).not.toHaveBeenCalled();
    });

    it("never offers a confirmation it cannot show whole", async () => {
        const long = { ...ROW, args: ["a".repeat(MAX_DETAIL_CHARS)], command: "tool", id: "0:0", name: "long" };
        const setup = harness([{ entries: [long], reason: null, status: "read", tool: "gemini" }]);
        const view = await open(setup);

        setup.asked.length = 0;

        await expect(setup.commands.add(view.reviewId, ["0:0"])).resolves.toStrictEqual({ added: [], declined: 0, skipped: [{ name: "long", reasons: ["it is too long to be confirmed whole"] }] });
        expect(setup.asked).toHaveLength(0);
        expect(setup.core.mcpCommandsAdd).not.toHaveBeenCalled();
    });

    it("tells the window why the core left a server out, and ends the review when the core refuses", async () => {
        const setup = harness();
        const view = await open(setup);

        setup.core.mcpCommandsAdd?.mockResolvedValueOnce(JSON.stringify({ added: [], skipped: [{ name: "tool", skips: ["name_collision"] }] }));

        const result = await setup.commands.add(view.reviewId, ["0:1"]);

        expect(result.skipped).toStrictEqual([{ name: "tool", reasons: ["its name could share tool names with a server already set up here, or offered before it"] }]);

        const again = await open(setup);

        setup.core.mcpCommandsAdd?.mockRejectedValueOnce(new Error("a file changed after you looked at it, so nothing was added; look again"));
        await expect(setup.commands.add(again.reviewId, ["0:1"])).rejects.toThrow("a file changed");
        expect(setup.commands.current()).toBeNull();
    });

    it("refuses a second add while the first is being confirmed", async () => {
        const setup = harness();
        const view = await open(setup);

        setup.gate.held = true;

        const first = setup.commands.add(view.reviewId, ["0:1"]);

        await expect(setup.commands.add(view.reviewId, ["0:1"])).rejects.toThrow("already being confirmed");
        setup.gate.release(false);
        await expect(first).resolves.toStrictEqual({ added: [], declined: 1, skipped: [] });
    });
});

describe("ending a review", () => {
    it("is ended by the person, by closing the window, by a new look and by the clock, and each tells the core", async () => {
        const setup = harness();
        const first = await open(setup);

        setup.commands.cancel(first.reviewId);
        expect(setup.commands.current()).toBeNull();
        expect(setup.core.mcpCommandsDiscard).toHaveBeenCalledTimes(1);

        await open(setup);
        setup.commands.windowClosed();
        expect(setup.commands.current()).toBeNull();
        expect(setup.core.mcpCommandsDiscard).toHaveBeenCalledTimes(2);

        await open(setup);
        await open(setup);
        expect(setup.core.mcpCommandsDiscard).toHaveBeenCalledTimes(3);

        vi.advanceTimersByTime(COMMANDS_REVIEW_TTL_MS);
        expect(setup.commands.current()).toBeNull();
        expect(setup.core.mcpCommandsDiscard).toHaveBeenCalledTimes(4);
    });
});
