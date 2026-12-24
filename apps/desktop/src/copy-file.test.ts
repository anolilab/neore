/**
 * "Copy file": which URLs are fetched, which names reach the disk, what lands on the clipboard per platform, and what stays in the
 * folder afterwards. The server is a fake `fetch`; the files are real ones in a scratch folder.
 */
/* eslint-disable unicorn/prefer-https -- which plain-http URLs are refused is what is tested */
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FileCopierDependencies } from "./copy-file.js";
import { clipboardFilePayload, copyableFileUrl, createCopyFileHandler, createFileCopier, GNOME_COPIED_FILES, markAsDownloaded, safeFileName, supportsFileCopy } from "./copy-file.js";

const SITE = new URL("https://app.example/");
const BACKEND = new URL("https://api.example/");
const LOCAL = new URL("http://localhost:8788/");
const ORIGINS = [SITE, BACKEND, LOCAL];
const FILE_URL = "https://api.example/agent-files/abc/report?exp=1&sig=secret";

describe("copyableFileUrl", () => {
    it.each([FILE_URL, "https://app.example/file.pdf", "http://localhost:8788/key?sig=1"])("accepts %s", (url) => {
        expect(copyableFileUrl(ORIGINS, url)?.href).toBe(url);
    });

    it.each([
        "https://elsewhere.example/file.pdf",
        "https://api.example.evil.test/file.pdf",
        "http://api.example/file.pdf",
        "https://api.example:8443/file.pdf",
        "https://someone@api.example/file.pdf",
        "blob:https://app.example/1234",
        "data:text/plain,hello",
        "file:///etc/passwd",
        "not a url",
        "",
        undefined,
        42,
    ])("refuses %s", (url) => {
        expect(copyableFileUrl(ORIGINS, url)).toBeUndefined();
    });

    it("refuses plain http off this machine, even on an allowed origin", () => {
        expect(copyableFileUrl([new URL("http://intranet.example/")], "http://intranet.example/a")).toBeUndefined();
    });
});

describe("safeFileName", () => {
    it.each([
        ["report.pdf", "report.pdf"],
        ["Über die Brücke 📎.txt", "Über die Brücke 📎.txt"],
        ["../../etc/passwd", "_.._etc_passwd"],
        [String.raw`..\..\boot.ini`, "_.._boot.ini"],
        ["..", "file"],
        [".env", "env"],
        ["a<b>c:d\"e|f?g*h.txt", "a_b_c_d_e_f_g_h.txt"],
        ["line\nbreak\u{0}.txt", "line_break_.txt"],
        ["invoice\u{202E}fdp.exe", "invoice_fdp.exe"],
        ["CON", "_CON"],
        ["nul.txt", "_nul.txt"],
        ["console.log", "console.log"],
        ["trailing. . ", "trailing"],
        ["", "file"],
    ])("turns %j into %j", (raw, expected) => {
        expect(safeFileName(raw, null)).toBe(expected);
    });

    it("takes a missing extension from the response type, and keeps one the name has", () => {
        expect(safeFileName("chart", "image/png; charset=binary")).toBe("chart.png");
        expect(safeFileName(undefined, "application/pdf")).toBe("file.pdf");
        expect(safeFileName("chart.svg", "image/png")).toBe("chart.svg");
        expect(safeFileName("chart", "constructor")).toBe("chart");
    });

    it("cuts a long name by bytes and keeps its extension", () => {
        const name = safeFileName(`${"ü".repeat(400)}.pdf`, null);

        expect(Buffer.byteLength(name)).toBeLessThanOrEqual(200);
        expect(name.endsWith("ü.pdf")).toBe(true);
    });
});

describe("clipboardFilePayload", () => {
    const fileUrl = "file:///tmp/copy-1/a%20b.txt";

    it.each(["darwin", "win32"] as const)("is the URI list alone on %s", (platform) => {
        expect(clipboardFilePayload(platform, fileUrl)).toStrictEqual({ "text/uri-list": fileUrl });
    });

    it("adds the GNOME copied-files format on linux", () => {
        expect(clipboardFilePayload("linux", fileUrl)).toStrictEqual({ [GNOME_COPIED_FILES]: `copy\n${fileUrl}`, "text/uri-list": fileUrl });
    });

    it("is offered on the three desktop platforms only", () => {
        expect(["darwin", "linux", "win32", "freebsd"].map((platform) => supportsFileCopy(platform as NodeJS.Platform))).toStrictEqual([true, true, true, false]);
    });
});

describe("markAsDownloaded", () => {
    const given = () => {
        return { now: () => 0x66 * 1000, run: vi.fn(async () => undefined), writeFile: vi.fn(async () => {}) };
    };

    it("writes the zone stream on Windows and the quarantine attribute on macOS, and nothing on Linux", async () => {
        const windows = given();
        const mac = given();
        const linux = given();

        await markAsDownloaded(String.raw`C:\copy\a.exe`, { ...windows, platform: "win32" });
        await markAsDownloaded("/copy/a.app", { ...mac, platform: "darwin" });
        await markAsDownloaded("/copy/a", { ...linux, platform: "linux" });

        expect(windows.writeFile).toHaveBeenCalledExactlyOnceWith(String.raw`C:\copy\a.exe:Zone.Identifier`, "[ZoneTransfer]\r\nZoneId=3\r\n");
        expect(mac.run).toHaveBeenCalledExactlyOnceWith("/usr/bin/xattr", ["-w", "com.apple.quarantine", "0081;66;Neore;", "/copy/a.app"]);
        expect([windows.run, mac.writeFile, linux.run, linux.writeFile].map((spy) => spy.mock.calls.length)).toStrictEqual([0, 0, 0, 0]);
    });
});

describe("createFileCopier", () => {
    let root: string;
    let directory: string;

    beforeEach(async () => {
        root = await mkdtemp(path.join(os.tmpdir(), "neore-copy-file-"));
        directory = path.join(root, "copied-files");
    });

    afterEach(async () => {
        await rm(root, { force: true, recursive: true });
    });

    const setup = (overrides: Partial<FileCopierDependencies> = {}) => {
        const written: Record<string, string>[] = [];
        const dependencies = {
            directory,
            fetch: vi.fn(async (_url: string, _init: RequestInit) => new Response("hello", { headers: { "content-type": "text/plain" } })),
            log: vi.fn(),
            markDownloaded: vi.fn(async () => {}),
            origins: () => ORIGINS,
            platform: "darwin" as NodeJS.Platform,
            writeClipboard: vi.fn(async (payload: Record<string, string>) => {
                written.push(payload);
            }),
            ...overrides,
        };

        return { copier: createFileCopier(dependencies), dependencies, written };
    };

    const copiedPath = (payload: Record<string, string> | undefined): string => fileURLToPath(payload?.["text/uri-list"] ?? "");
    const folders = async (): Promise<string[]> => {
        try {
            return await readdir(directory);
        } catch {
            return [];
        }
    };
    const stalled = (): Response => new Response(new ReadableStream({ start: (stream) => stream.enqueue(new Uint8Array([1])) }));

    it("downloads without cookies or redirects and puts the file itself on the clipboard", async () => {
        const { copier, dependencies, written } = setup();

        await expect(copier.copy({ name: "../notes", url: FILE_URL })).resolves.toBe("copied");

        const file = copiedPath(written[0]);

        expect(dependencies.fetch).toHaveBeenCalledWith(FILE_URL, expect.objectContaining({ credentials: "omit", redirect: "error" }));
        expect(path.dirname(path.dirname(file))).toBe(directory);
        expect(path.basename(file)).toBe("_notes.txt");
        await expect(readFile(file, "utf8")).resolves.toBe("hello");
        expect(dependencies.markDownloaded).toHaveBeenCalledWith(file);
    });

    it("keeps only the file the clipboard names, and nothing after clear", async () => {
        const { copier, written } = setup();

        await copier.copy({ name: "a.txt", url: FILE_URL });
        await copier.copy({ name: "b.txt", url: FILE_URL });

        const second = copiedPath(written[1]);

        await expect(folders()).resolves.toStrictEqual([path.relative(directory, path.dirname(second))]);

        copier.clear();

        await expect(folders()).resolves.toStrictEqual([]);
    });

    it("never fetches a URL of another origin", async () => {
        const { copier, dependencies } = setup();

        await expect(copier.copy({ name: "a.txt", url: "https://elsewhere.example/a" })).resolves.toBe("failed");
        await expect(copier.copy(undefined)).resolves.toBe("failed");
        expect(dependencies.fetch).not.toHaveBeenCalled();
        expect(dependencies.writeClipboard).not.toHaveBeenCalled();
    });

    it("fails on an error answer and a redirect, and logs no URL", async () => {
        const refused = setup({ fetch: vi.fn(async () => new Response("no", { status: 403 })) });
        const redirected = setup({
            fetch: vi.fn(async () => {
                throw new TypeError(`redirected while fetching ${FILE_URL}`);
            }),
        });

        await expect(refused.copier.copy({ name: "a", url: FILE_URL })).resolves.toBe("failed");
        await expect(redirected.copier.copy({ name: "a", url: FILE_URL })).resolves.toBe("failed");
        expect(redirected.dependencies.log).toHaveBeenCalledWith("could not copy a file: redirected while fetching <url>");
        expect(refused.dependencies.writeClipboard).not.toHaveBeenCalled();
    });

    it("refuses a file that announces a size over the cap, without reading it", async () => {
        const pull = vi.fn((stream: ReadableStreamDefaultController<Uint8Array>) => {
            stream.enqueue(new Uint8Array(5));
            stream.close();
        });
        // A zero high-water mark: `pull` runs only when somebody reads.
        const response = new Response(new ReadableStream({ pull }, { highWaterMark: 0 }), { headers: { "content-length": "5" } });
        const { copier, dependencies } = setup({ fetch: vi.fn(async () => response), maxBytes: 4 });

        await expect(copier.copy({ name: "a.txt", url: FILE_URL })).resolves.toBe("too-large");
        expect(pull).not.toHaveBeenCalled();
        expect(dependencies.writeClipboard).not.toHaveBeenCalled();
        await expect(folders()).resolves.toStrictEqual([]);
    });

    it("stops a file that turns out larger than the cap, and leaves nothing", async () => {
        const { copier, dependencies } = setup({ fetch: vi.fn(async () => new Response("hello")), maxBytes: 4 });

        await expect(copier.copy({ name: "a.txt", url: FILE_URL })).resolves.toBe("too-large");
        expect(dependencies.writeClipboard).not.toHaveBeenCalled();
        await expect(folders()).resolves.toStrictEqual([]);
    });

    it("ends a download that stalls past the deadline and leaves nothing", async () => {
        const { copier, dependencies } = setup({ deadlineMs: 20, fetch: vi.fn(async () => stalled()) });

        await expect(copier.copy({ name: "a.bin", url: FILE_URL })).resolves.toBe("failed");
        expect(dependencies.writeClipboard).not.toHaveBeenCalled();
        expect(dependencies.log).toHaveBeenCalledWith("could not copy a file: the download took too long");
        await expect(folders()).resolves.toStrictEqual([]);
    });

    it("lets a newer copy end the older download", async () => {
        const fetch = vi.fn(async () => new Response("second")).mockImplementationOnce(async () => stalled());
        const { copier, written } = setup({ fetch });
        const first = copier.copy({ name: "first.txt", url: FILE_URL });
        const second = copier.copy({ name: "second.txt", url: FILE_URL });

        await expect(Promise.all([first, second])).resolves.toStrictEqual(["superseded", "copied"]);

        const names = written.map((payload) => path.basename(copiedPath(payload)));

        expect(names).toStrictEqual(["second.txt"]);
        await expect(folders()).resolves.toHaveLength(1);
    });

    it("says it failed when the clipboard refuses the file", async () => {
        const { copier } = setup({
            writeClipboard: vi.fn(async () => {
                throw new Error("clipboard busy");
            }),
        });

        await expect(copier.copy({ name: "a.txt", url: FILE_URL })).resolves.toBe("failed");
        await expect(folders()).resolves.toStrictEqual([]);
    });
});

describe("createCopyFileHandler", () => {
    it("refuses an untrusted sender before anything is fetched", async () => {
        const copy = vi.fn(async () => "copied" as const);
        const handler = createCopyFileHandler({ copy, isTrusted: (event) => event.senderFrame?.url === SITE.href });

        await expect(handler({ senderFrame: { url: "https://elsewhere.example/" } }, {})).rejects.toThrow("untrusted sender");
        expect(copy).not.toHaveBeenCalled();
        await expect(handler({ senderFrame: { url: SITE.href } }, { url: FILE_URL })).resolves.toBe("copied");
    });
});
