/**
 * The page's question about other agents' MCP servers, with the core, the dialog and the window faked. The cases are the
 * decisions: nothing is opened without the switch and the person's yes, nothing returns unless it was ticked, and what returns
 * is a name, a protocol and an address.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ImportedServer, McpImportDependencies, ReviewView } from "./mcp-import";
import { MAX_DETAIL_CHARS, McpImport, PLAN_TTL_MS, REVIEW_TTL_MS, SWITCHED_OFF } from "./mcp-import";
import type { DeviceCore } from "./types";

const CANARY = ["CANARY", "tok", "3n"].join("-");

const ENTRY = (id: string, name: string, extra: Record<string, unknown> = {}) => {
    return {
        envNames: [],
        headerNames: ["Authorization"],
        id,
        issues: [],
        kind: "remote",
        name,
        protocol: "http",
        url: `https://${name}.example/mcp`,
        ...extra,
    };
};

const LISTINGS = [
    {
        entries: [
            ENTRY("0", "alpha"),
            ENTRY("1", "beta", { protocol: "sse" }),
            { ...ENTRY("2", "local"), headerNames: [], issues: [], kind: "command", protocol: null, url: null },
            { ...ENTRY("3", "private"), issues: ["needs_this_computer"], url: null },
        ],
        fileHash: "f".repeat(64),
        folderLabel: null,
        reason: null,
        scope: "user",
        status: "read",
        tool: "cursor",
    },
    {
        // The core numbers entries from zero in each file.
        entries: [ENTRY("0", "gamma")],
        fileHash: "e".repeat(64),
        folderLabel: null,
        reason: null,
        scope: "user",
        status: "read",
        tool: "gemini",
    },
];

interface Harness {
    confirm: ReturnType<typeof vi.fn>;
    core: Record<string, ReturnType<typeof vi.fn>>;
    imports: McpImport;
    now: { value: number };
    signals: boolean[];
}

const harness = (overrides: Partial<{ allowed: boolean; detail: string; epoch: number }> = {}): Harness => {
    const state = { allowed: overrides.allowed ?? true, epoch: overrides.epoch ?? 1 };
    const core = {
        mcpImportAllowed: vi.fn(() => state.allowed),
        mcpImportDiscard: vi.fn(),
        mcpImportPlan: vi.fn(async () => JSON.stringify({ detail: overrides.detail ?? "  /home/me/.cursor/mcp.json\n  /home/me/.gemini/settings.json", id: 7 })),
        mcpImportRun: vi.fn(async () => JSON.stringify(LISTINGS)),
        pairingEpoch: vi.fn(() => state.epoch),
        state,
    };
    const confirm = vi.fn(async () => true);
    const now = { value: 1_000_000 };
    const signals: boolean[] = [];
    const dependencies: McpImportDependencies = {
        confirm,
        core: () => core as unknown as DeviceCore,
        now: () => now.value,
        signal: (open) => {
            signals.push(open);
        },
    };

    return { confirm, core: core as unknown as Record<string, ReturnType<typeof vi.fn>>, imports: new McpImport(dependencies), now, signals };
};

const REQUEST: { scope: "user"; tools: string[] } = { scope: "user", tools: ["cursor", "gemini"] };
const review = (imports: McpImport): ReviewView => {
    const view = imports.current();

    if (view === null) {
        throw new Error("no review is open");
    }

    return view;
};
/** Lets the request run up to its review. */
const opened = async (imports: McpImport): Promise<void> => {
    await vi.waitFor(() => expect(imports.current()).not.toBeNull());
};

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
    vi.useRealTimers();
});

describe("asking for the import", () => {
    it("is refused while the switch is off, before a dialog or a plan", async () => {
        const { confirm, core, imports } = harness({ allowed: false });

        await expect(imports.request(REQUEST)).rejects.toThrow(SWITCHED_OFF);
        expect(confirm).not.toHaveBeenCalled();
        expect(core.mcpImportPlan).not.toHaveBeenCalled();
    });

    it("opens nothing when the person cancels, and gives the plan back", async () => {
        const { confirm, core, imports, signals } = harness();

        confirm.mockResolvedValueOnce(false);

        await expect(imports.request(REQUEST)).resolves.toStrictEqual([]);
        expect(core.mcpImportRun).not.toHaveBeenCalled();
        expect(core.mcpImportDiscard).toHaveBeenCalledWith(7);
        expect(imports.current()).toBeNull();
        expect(signals).toStrictEqual([]);
    });

    it("names every file whole in the dialog, with the sentence that nothing is sent yet", async () => {
        const { confirm, imports } = harness({ detail: "  /home/me/.cursor/mcp.json (links to /home/me/dotfiles/cursor.json)" });
        const pending = imports.request(REQUEST);

        await opened(imports);

        expect(confirm).toHaveBeenCalledWith({
            accept: "Allow for this session",
            detail: "  /home/me/.cursor/mcp.json (links to /home/me/dotfiles/cursor.json)",
            message: "Neore reads these files on this computer. Nothing is sent until you tick servers.",
        });

        imports.cancel(review(imports).reviewId);
        await pending;
    });

    it("refuses a list too long to show whole, and an empty one, without a dialog", async () => {
        const long = harness({ detail: "x".repeat(MAX_DETAIL_CHARS + 1) });
        const empty = harness({ detail: "" });

        await expect(long.imports.request(REQUEST)).rejects.toThrow("too many files");
        await expect(empty.imports.request(REQUEST)).rejects.toThrow("no file to read");
        expect(long.confirm).not.toHaveBeenCalled();
        expect(empty.confirm).not.toHaveBeenCalled();
        expect(long.core.mcpImportDiscard).toHaveBeenCalledWith(7);
        expect(long.core.mcpImportRun).not.toHaveBeenCalled();
    });

    it("says 'for this session' on the first accepted question of the run only, and still asks every time", async () => {
        const { confirm, imports } = harness();
        const accept = async () => {
            const pending = imports.request(REQUEST);

            await opened(imports);
            imports.cancel(review(imports).reviewId);
            await pending;
        };

        confirm.mockResolvedValueOnce(false);
        await imports.request(REQUEST);
        await accept();
        await accept();

        expect(confirm.mock.calls.map(([options]) => (options as { accept: string }).accept)).toStrictEqual([
            "Allow for this session",
            "Allow for this session",
            "Read these files",
        ]);
    });

    it("lets one question be open at a time", async () => {
        const { imports } = harness();
        const pending = imports.request(REQUEST);

        await opened(imports);
        await expect(imports.request(REQUEST)).rejects.toThrow("already open");

        imports.cancel(review(imports).reviewId);
        await pending;

        // The slot is free again once the first question ended.
        const again = imports.request(REQUEST);

        await opened(imports);
        imports.cancel(review(imports).reviewId);
        await expect(again).resolves.toStrictEqual([]);
    });

    it("refuses a question that waited too long for its yes, and reads nothing", async () => {
        const { confirm, core, imports, now } = harness();

        confirm.mockImplementationOnce(async () => {
            now.value += PLAN_TTL_MS + 1;

            return true;
        });

        await expect(imports.request(REQUEST)).rejects.toThrow("waited too long");
        expect(core.mcpImportRun).not.toHaveBeenCalled();
        expect(core.mcpImportDiscard).toHaveBeenCalledWith(7);
    });

    it("passes a project scope to the core and keeps it in the review", async () => {
        const { core, imports } = harness();
        const pending = imports.request({ scope: "project", tools: ["claude"] });

        await opened(imports);

        expect(core.mcpImportPlan).toHaveBeenCalledWith(["claude"], "project");
        expect(review(imports).scope).toBe("project");

        imports.cancel(review(imports).reviewId);
        await pending;
    });
});

describe("the review", () => {
    it("shows rows with a name, an address and a protocol, counts commands, and holds no header or variable name", async () => {
        const { imports } = harness();
        const pending = imports.request(REQUEST);

        await opened(imports);

        const view = review(imports);

        expect(view.commands).toBe(1);
        expect(view.files.map((file) => file.source)).toStrictEqual(["Cursor", "Gemini CLI"]);
        expect(view.files[0]?.rows.map((row) => [row.id, row.name, row.protocol])).toStrictEqual([
            ["0:0", "alpha", "http"],
            ["0:1", "beta", "sse"],
        ]);
        // An entry that cannot be imported is listed with its reason and has no row to tick.
        expect(view.files[0]?.skipped).toStrictEqual([{ issues: ["only this computer can reach the address"], name: "private" }]);
        expect(view.files[1]?.rows.map((row) => row.id)).toStrictEqual(["1:0"]);
        expect(JSON.stringify(view)).not.toContain("Authorization");

        imports.cancel(view.reviewId);
        await pending;
    });

    it("returns only the ticked rows, each as exactly a name, a protocol and an address", async () => {
        const { imports, signals } = harness();
        const pending = imports.request(REQUEST);

        await opened(imports);
        imports.send(review(imports).reviewId, ["1:0", "0:1", "1:0"]);

        const sent: ImportedServer[] = await pending;

        expect(sent).toStrictEqual([
            { name: "gamma", protocol: "http", url: "https://gamma.example/mcp" },
            { name: "beta", protocol: "sse", url: "https://beta.example/mcp" },
        ]);
        expect(sent.every((server) => Object.keys(server).toSorted((a, b) => a.localeCompare(b)).join(",") === "name,protocol,url")).toBe(true);
        expect(imports.current()).toBeNull();
        expect(signals).toStrictEqual([true, false]);
    });

    it("returns nothing when the review is closed, the window closes, or it expires", async () => {
        const closed = harness();
        const closing = closed.imports.request(REQUEST);

        await opened(closed.imports);
        closed.imports.cancel(review(closed.imports).reviewId);
        await expect(closing).resolves.toStrictEqual([]);

        const windowed = harness();
        const windowClosing = windowed.imports.request(REQUEST);

        await opened(windowed.imports);
        windowed.imports.windowClosed();
        await expect(windowClosing).resolves.toStrictEqual([]);
        expect(windowed.imports.current()).toBeNull();

        const slow = harness();
        const slowAsking = slow.imports.request(REQUEST);

        await opened(slow.imports);
        vi.advanceTimersByTime(REVIEW_TTL_MS);
        await expect(slowAsking).resolves.toStrictEqual([]);
        expect(slow.imports.current()).toBeNull();
    });

    it("refuses an id the review does not hold, a stale review and a made-up one, and keeps the review open", async () => {
        const { imports } = harness();
        const pending = imports.request(REQUEST);

        await opened(imports);

        const { reviewId } = review(imports);

        expect(() => imports.send(reviewId, ["0:2"])).toThrow("not a row");
        expect(() => imports.send(reviewId, ["0:3"])).toThrow("not a row");
        expect(() => imports.send(reviewId, ["__proto__"])).toThrow("not a row");
        expect(() => imports.send("another-review", ["0:0"])).toThrow("no longer open");
        expect(imports.current()?.reviewId).toBe(reviewId);

        imports.cancel("another-review");
        expect(imports.current()?.reviewId).toBe(reviewId);

        imports.cancel(reviewId);
        await pending;
        expect(() => imports.send(reviewId, ["0:0"])).toThrow("no longer open");
    });

    it("sends nothing when the switch was turned off or the pairing changed while the person was choosing", async () => {
        const off = harness();
        const offPending = off.imports.request(REQUEST);

        await opened(off.imports);
        (off.core as unknown as { state: { allowed: boolean } }).state.allowed = false;
        expect(() => off.imports.send(review(off.imports).reviewId, ["0:0"])).toThrow("nothing was sent");
        await expect(offPending).resolves.toStrictEqual([]);

        const repaired = harness();
        const repairedPending = repaired.imports.request(REQUEST);

        await opened(repaired.imports);
        (repaired.core as unknown as { state: { epoch: number } }).state.epoch = 2;
        expect(() => repaired.imports.send(review(repaired.imports).reviewId, ["0:0"])).toThrow("nothing was sent");
        await expect(repairedPending).resolves.toStrictEqual([]);
    });

    it("ends a waiting review when the switch goes off or the pairing moves, and stays ended when it is switched on again", async () => {
        const off = harness();
        const offPending = off.imports.request(REQUEST);

        await opened(off.imports);
        off.imports.settingsChanged();
        expect(off.imports.current()).not.toBeNull();

        (off.core as unknown as { state: { allowed: boolean } }).state.allowed = false;
        off.imports.settingsChanged();
        await expect(offPending).resolves.toStrictEqual([]);
        expect(off.imports.current()).toBeNull();

        (off.core as unknown as { state: { allowed: boolean } }).state.allowed = true;
        off.imports.settingsChanged();
        expect(off.imports.current()).toBeNull();

        const repaired = harness();
        const repairedPending = repaired.imports.request(REQUEST);

        await opened(repaired.imports);
        (repaired.core as unknown as { state: { epoch: number } }).state.epoch = 2;
        repaired.imports.settingsChanged();
        await expect(repairedPending).resolves.toStrictEqual([]);
    });

    it("never hands the page a header, a variable or a hash, whatever the listing carried", async () => {
        const { core, imports } = harness();

        core.mcpImportRun.mockResolvedValueOnce(
            JSON.stringify([
                {
                    ...LISTINGS[0],
                    entries: [{ ...ENTRY("0", "alpha"), envNames: [CANARY], headerNames: [CANARY] }],
                    fileHash: CANARY,
                },
            ]),
        );

        const pending = imports.request(REQUEST);

        await opened(imports);
        expect(JSON.stringify(review(imports))).not.toContain(CANARY);

        imports.send(review(imports).reviewId, ["0:0"]);
        expect(JSON.stringify(await pending)).not.toContain(CANARY);
    });
});
