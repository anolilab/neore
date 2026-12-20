import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { HostFilesInput } from "../device/validate";
import type { AuditLine } from "./audit";
import { MAX_AUDIT_BYTES, writeAuditLine } from "./audit";
import type { HostFilesDependencies } from "./index";
import { DECLINED, HostFiles, MAX_PER_WINDOW, TOO_MANY, WINDOW_MS } from "./index";

const TICKET = { payload: "{}", signature: "s".repeat(64) };
const read = (relative = "src/a.ts"): HostFilesInput => {
    return { op: "read", rel: relative, ticket: TICKET };
};

let clock = 1_000_000;
let epoch = 0;
let confirm: ReturnType<typeof vi.fn<HostFilesDependencies["confirm"]>>;
let core: {
    folderFiles: ReturnType<typeof vi.fn>;
    folderFilesCheck: ReturnType<typeof vi.fn>;
    pairingEpoch: ReturnType<typeof vi.fn>;
};
let audit: AuditLine[];
let files: HostFiles;

const make = (): HostFiles =>
    new HostFiles({
        audit: (line) => {
            audit.push(line);
        },
        confirm,
        core: () => core as unknown as ReturnType<HostFilesDependencies["core"]>,
        now: () => clock,
    });

beforeEach(() => {
    clock = 1_000_000;
    epoch = 0;
    audit = [];
    confirm = vi.fn(async () => true);
    core = {
        folderFiles: vi.fn(async () => {
            return { bytes: new Uint8Array([1, 2]), meta: JSON.stringify({ kind: "text", reason: null, size: 2, truncated: false }) };
        }),
        folderFilesCheck: vi.fn(() => JSON.stringify({ folderId: "f1", folderLabel: "neore" })),
        pairingEpoch: vi.fn(() => epoch),
    };
    files = make();
});

describe("the first read of a folder in an app run", () => {
    it("asks the person, naming the folder, and passes the bytes and the description on", async () => {
        const reply = await files.request(read());

        expect(confirm).toHaveBeenCalledExactlyOnceWith({
            accept: "Allow for this session",
            detail: expect.stringContaining("never receive a file name"),
            message: "Neore may show files of “neore” in this window.",
        });
        expect([...(reply.bytes ?? [])]).toStrictEqual([1, 2]);
        expect(reply.meta).toMatchObject({ kind: "text", size: 2 });
        expect(core.folderFiles).toHaveBeenCalledWith("{}", TICKET.signature, JSON.stringify({ op: "read", rel: "src/a.ts" }));
    });

    it("does not ask again for the same folder, but asks again under a new pairing", async () => {
        await files.request(read());
        await files.request(read("b.ts"));
        expect(confirm).toHaveBeenCalledTimes(1);

        epoch += 1;
        await files.request(read());
        expect(confirm).toHaveBeenCalledTimes(2);
    });

    it("shares one question between requests that arrive together", async () => {
        let answer: (allowed: boolean) => void = () => {};

        confirm.mockImplementationOnce(
            async () =>
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the desktop's TypeScript lib has no `Promise.withResolvers` yet
                await new Promise<boolean>((resolve) => {
                    answer = resolve;
                }),
        );

        const together = Promise.all([files.request(read("a")), files.request(read("b")), files.request(read("c"))]);

        expect(confirm).toHaveBeenCalledTimes(1);
        expect(core.folderFiles).not.toHaveBeenCalled();

        answer(true);
        await together;

        expect(confirm).toHaveBeenCalledTimes(1);
        expect(core.folderFiles).toHaveBeenCalledTimes(3);
    });

    it("asks again for a request of a new pairing that joined a question opened under the old one", async () => {
        let answer: (allowed: boolean) => void = () => {};

        confirm.mockImplementationOnce(
            async () =>
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the desktop's TypeScript lib has no `Promise.withResolvers` yet
                await new Promise<boolean>((resolve) => {
                    answer = resolve;
                }),
        );

        const old = files.request(read("a"));

        expect(confirm).toHaveBeenCalledTimes(1);

        epoch += 1;

        const fresh = files.request(read("b"));

        answer(true);
        await Promise.all([old, fresh]);

        // The yes given under the old pairing served the old request only.
        expect(confirm).toHaveBeenCalledTimes(2);
    });

    it("refuses every request for the folder after a Cancel, until the app restarts", async () => {
        confirm.mockResolvedValueOnce(false);

        await expect(files.request(read())).rejects.toThrow(DECLINED);
        await expect(files.request(read())).rejects.toThrow(DECLINED);
        expect(confirm).toHaveBeenCalledTimes(1);
        expect(core.folderFiles).not.toHaveBeenCalled();

        // Another run (a new object, as after a restart) asks again.
        await make().request(read());
        expect(confirm).toHaveBeenCalledTimes(2);
    });

    it("shows no question for a ticket the core refuses, and reads nothing", async () => {
        core.folderFilesCheck.mockImplementation(() => {
            throw new Error("the ticket has expired");
        });

        await expect(files.request(read())).rejects.toThrow("expired");
        expect(confirm).not.toHaveBeenCalled();
        expect(core.folderFiles).not.toHaveBeenCalled();
    });
});

describe("the rate limit in front of the core", () => {
    it("refuses a burst past the limit with fixed words, and lets requests through again once the window has passed", async () => {
        await Promise.all(Array.from({ length: MAX_PER_WINDOW }, async () => await files.request(read())));

        await expect(files.request(read())).rejects.toThrow(TOO_MANY);
        expect(core.folderFiles).toHaveBeenCalledTimes(MAX_PER_WINDOW);
        // The refusal is on the audit too: a burst is what the person would look for there.
        expect(audit.at(-1)).toMatchObject({ outcome: TOO_MANY });

        clock += WINDOW_MS + 1;
        await expect(files.request(read())).resolves.toBeDefined();
    });
});

describe("the local audit and the last-viewed time", () => {
    it("records the relative path, the size and the outcome of each request, a refusal and a failure too", async () => {
        await files.request(read("src/a.ts"));

        core.folderFiles.mockResolvedValueOnce({ meta: JSON.stringify({ entries: [{}, {}, {}], next: null, truncated: false }) });
        await files.request({ op: "list", rel: "src", ticket: TICKET });

        core.folderFiles.mockResolvedValueOnce({ meta: JSON.stringify({ paths: ["src/a.ts"], truncated: false }) });
        await files.request({ op: "search", query: "a.ts", ticket: TICKET });

        core.folderFiles.mockResolvedValueOnce({ meta: JSON.stringify({ kind: "refused", reason: "secret", size: 0 }) });
        await files.request(read(".env"));

        core.folderFiles.mockRejectedValueOnce(new Error("the session or the switch changed while the file was read"));
        await expect(files.request(read("x"))).rejects.toThrow("changed");

        expect(audit).toStrictEqual([
            { at: clock, op: "read", outcome: "ok", rel: "src/a.ts", size: 2 },
            { at: clock, op: "list", outcome: "ok", rel: "src", size: 3 },
            { at: clock, op: "search", outcome: "ok", rel: "a.ts", size: 1 },
            { at: clock, op: "read", outcome: "secret", rel: ".env", size: 0 },
            { at: clock, op: "read", outcome: "the session or the switch changed while the file was read", rel: "x", size: 0 },
        ]);
    });

    it("tells the window when each folder was last shown, and not for a refusal", async () => {
        expect(files.last()).toStrictEqual({});

        core.folderFiles.mockResolvedValueOnce({ meta: JSON.stringify({ kind: "refused", reason: "secret", size: 0 }) });
        await files.request(read(".env"));
        expect(files.last()).toStrictEqual({});

        clock += 5000;
        await files.request(read());
        expect(files.last()).toStrictEqual({ f1: clock });
    });
});

describe("the audit file", () => {
    let directory: string;

    beforeEach(() => {
        directory = mkdtempSync(path.join(tmpdir(), "neore-files-audit-"));
    });

    afterEach(() => {
        rmSync(directory, { force: true, recursive: true });
    });

    it("appends one JSON line per request and keeps the file private", () => {
        const file = path.join(directory, "files-view.log");

        writeAuditLine(file, () => {}, { at: 1, op: "read", outcome: "ok", rel: "a/b.ts", size: 3 });
        writeAuditLine(file, () => {}, { at: 2, op: "list", outcome: "ok", rel: "", size: 1 });

        expect(readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as AuditLine)).toStrictEqual([
            { at: 1, op: "read", outcome: "ok", rel: "a/b.ts", size: 3 },
            { at: 2, op: "list", outcome: "ok", rel: "", size: 1 },
        ]);
    });

    it("moves a file past its size aside once, and says nothing of the path when it cannot write", () => {
        const file = path.join(directory, "files-view.log");

        writeFileSync(file, "x".repeat(MAX_AUDIT_BYTES + 1));
        writeAuditLine(file, () => {}, { at: 1, op: "read", outcome: "ok", rel: "a", size: 1 });
        expect(readFileSync(`${file}.1`, "utf8")).toHaveLength(MAX_AUDIT_BYTES + 1);
        expect(readFileSync(file, "utf8")).toContain('"rel":"a"');

        const messages: string[] = [];

        writeAuditLine(
            path.join(directory, "missing", "files-view.log"),
            (message) => {
                messages.push(message);
            },
            { at: 1, op: "read", outcome: "ok", rel: "secret/path", size: 1 },
        );
        expect(messages).toHaveLength(1);
        expect(messages[0]).not.toContain("secret/path");
        expect(messages[0]).not.toContain(directory);
    });
});
