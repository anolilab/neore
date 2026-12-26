import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { BrowserScript } from "./open-page";
import { createBrowserScript } from "./open-page";
import { parsePageRequest, TERMINAL_PROGRAM } from "./page-request";

let root = "";
let script: BrowserScript;

/** Runs the script the way a tool does. `real` stands for the system's opener and notes what it was given. */
const run = (args: string[], over: { command?: string[]; env?: Record<string, string>; tty?: boolean } = {}): { real: string; tty: string } => {
    const file = script.path() ?? "";
    const tty = path.join(root, "tty");
    const real = path.join(root, "real");
    const opener = path.join(root, "xdg-open");
    const copy = path.join(root, "copy.js");

    writeFileSync(tty, "");
    writeFileSync(real, "");
    writeFileSync(opener, `#!/bin/sh\nprintf '%s' "$*[$BROWSER]" > ${real}\n`);
    chmodSync(opener, 0o755);
    // The terminal and the system's opener are files here; everything else is the script as it is written.
    writeFileSync(copy, readFileSync(file, "utf8").replace("/dev/tty", () => (over.tty === false ? "/nowhere/tty" : tty)).replaceAll("/usr/bin/open", () => opener));
    chmodSync(copy, 0o755);
    execFileSync(over.command?.[0] ?? copy, [...(over.command === undefined ? [] : [copy]), ...args], {
        env: { BROWSER: copy, PATH: `${root}:${process.env.PATH ?? ""}`, TERM_PROGRAM: TERMINAL_PROGRAM, ...over.env },
        stdio: "ignore",
    });

    return { real: readFileSync(real, "utf8"), tty: readFileSync(tty, "utf8") };
};

// eslint-disable-next-line no-control-regex -- an escape sequence is made of them
const SEQUENCE = /^\u{1B}\]7733;(.*)\u{7}$/su;

const asked = (tty: string): string | undefined => {
    const [, data] = SEQUENCE.exec(tty) ?? [];

    return data === undefined ? undefined : parsePageRequest(data)?.href;
};

beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "neore-open-page-"));
    script = createBrowserScript(root);
});

afterEach(() => {
    rmSync(root, { force: true, recursive: true });
});

describe.skipIf(process.platform === "win32")("the browser a program finds in our terminal", () => {
    it("hands the page to the terminal, for a tool that runs it and for one that starts it with Node", () => {
        expect(asked(run(["http://localhost:5173/?a=1&b=%20"]).tty)).toBe("http://localhost:5173/?a=1&b=%20");
        expect(asked(run(["https://example.com/login"], { command: [process.execPath] }).tty)).toBe("https://example.com/login");
        expect(run(["http://localhost:5173/"]).real).toBe("");
    });

    it.each([
        ["what is no page", ["report.pdf"], {}],
        ["more than one thing", ["https://a.example/", "https://b.example/"], {}],
        ["an address with a control character", ["https://a.example/\u{7}x"], {}],
        ["another terminal started from this one", ["https://a.example/"], { env: { TERM_PROGRAM: "other" } }],
        ["a multiplexer, which would swallow the sequence", ["https://a.example/"], { env: { TMUX: "yes" } }],
        ["a job without a terminal", ["https://a.example/"], { tty: false }],
    ])("leaves to the system %s, without coming back here", (_name, args, over) => {
        const { real, tty } = run(args, over);

        expect(tty).toBe("");
        expect(real).toBe(`${args.join(" ")}[]`);
    });

    it("is the person's alone, made again when the system emptied its folder, and gone with the app", () => {
        const first = script.path() ?? "";

        // eslint-disable-next-line no-bitwise -- the permission bits
        expect(statSync(path.dirname(first)).mode & 0o777).toBe(0o700);
        expect(script.path()).toBe(first);
        rmSync(path.dirname(first), { recursive: true });

        const second = script.path() ?? "";

        expect(existsSync(second)).toBe(true);
        // Something else in its place is not run.
        rmSync(second);
        symlinkSync("/bin/sh", second);

        const third = script.path() ?? "";

        expect(third).not.toBe(second);
        script.dispose();
        expect(existsSync(third)).toBe(false);
    });
});

describe.skipIf(process.platform === "win32")("what a crash leaves behind", () => {
    it("is deleted once it is old, and nothing else is", () => {
        const old = path.join(root, ".neore-browser-old");
        const fresh = path.join(root, ".neore-browser-new");
        const other = path.join(root, "other");
        const longAgo = new Date(Date.now() - 4 * 24 * 60 * 60_000);

        for (const folder of [old, fresh, other]) {
            mkdirSync(folder);
        }

        utimesSync(old, longAgo, longAgo);
        utimesSync(other, longAgo, longAgo);
        script.path();
        expect([existsSync(old), existsSync(fresh), existsSync(other)]).toEqual([false, true, true]);
    });
});

describe("where there is no such browser", () => {
    it("offers none on Windows, in a folder whose name tools would split, and in one that cannot be written", () => {
        expect(createBrowserScript(root, "win32").path()).toBeUndefined();
        expect(createBrowserScript("/Library/Application Support", "darwin").path()).toBeUndefined();

        // Below a file no system can make a folder. Windows does make one at the top of the drive.
        const file = path.join(root, "a-file");

        writeFileSync(file, "");
        expect(createBrowserScript(path.join(file, "cache"), "linux").path()).toBeUndefined();
    });
});
