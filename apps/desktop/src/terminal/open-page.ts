/**
 * Pages a terminal asks for: a link the person clicks in it, and a program that wants a browser (`npm run dev -- --open`, a command line's sign-in).
 *
 * A program finds its browser in `BROWSER`. A local shell gets one here: a small script that hands the address to the terminal it runs in, as an escape
 * sequence of our own, and the window asks the person before anything opens. Nothing listens, and nothing is stored. Whatever can print to the terminal can
 * send the same sequence, so it is a question and never an order.
 */
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import { OSC_OPEN_PAGE, TERMINAL_PROGRAM } from "./page-request";

/**
 * Runs as a shell script, and as a Node script for the tools that start a `BROWSER` ending in `.js` themselves and hand every other value to macOS as the
 * name of an app. For Node, the lines beginning with `":"` are a string and a comment.
 *
 * Outside our own terminal (another app started from this shell, `tmux`, a job without a terminal) the address goes where it would have gone without us.
 */
const SCRIPT = String.raw`#!/bin/sh
":" //# ; real() { unset BROWSER; if [ -x /usr/bin/open ] && [ "$(uname)" = Darwin ]; then exec /usr/bin/open "$@"; fi; exec xdg-open "$@"; }
":" //# ; [ "$#" -eq 1 ] && [ "$TERM_PROGRAM" = "${TERMINAL_PROGRAM}" ] && [ -z "$TMUX$STY" ] || real "$@"
":" //# ; case "$1" in *[[:cntrl:]]*) real "$@" ;; http://*|https://*) ;; *) real "$@" ;; esac
":" //# ; { printf '\033]${String(OSC_OPEN_PAGE)};open;%s\007' "$1" > /dev/tty; } 2>/dev/null || real "$@"
":" //# ; exit 0
require("node:child_process").spawnSync("/bin/sh", [__filename, ...process.argv.slice(2)], { stdio: "inherit" });
`;

/** What tools take a `BROWSER` apart at. */
const SPLIT_AT = /[\s:]/u;

export interface BrowserScript {
    dispose: () => void;
    /** The script's path, for `BROWSER`; undefined where there is none (Windows, a folder that cannot be written). */
    path: () => string | undefined;
}

/**
 * Where the script lies: a folder that is the person's own. On macOS the temporary folder is. Elsewhere it is shared, and emptied after some days: another
 * user could then put a program of theirs where the open shells still look for ours.
 */
const ownFolder = (): string => (process.platform === "darwin" ? tmpdir() : path.join(homedir(), ".cache"));

const FOLDER = ".neore-browser-";
const LEFT_OVER_MS = 3 * 24 * 60 * 60_000;

/** Deletes the folders of an app that ended without doing so. One that runs for longer makes its own again. */
const clearLeftOver = (root: string): void => {
    for (const name of readdirSync(root)) {
        const folder = path.join(root, name);

        if (name.startsWith(FOLDER) && lstatSync(folder).mtimeMs < Date.now() - LEFT_OVER_MS) {
            rmSync(folder, { force: true, recursive: true });
        }
    }
};

/** Whether the script is there and the person's: not a link, and nobody else's. */
const isOurs = (file: string): boolean => {
    try {
        const found = lstatSync(file);

        return found.isFile() && found.uid === process.getuid?.();
    } catch {
        return false;
    }
};

/**
 * The script in a folder of its own that only the person can read, made when the first shell needs it. The system may empty the folder it is in while the
 * app runs, so each shell looks again. The path must hold no space: tools split `BROWSER` at them, and the app's own data folder has one on macOS.
 */
export const createBrowserScript = (root: string = ownFolder(), platform: NodeJS.Platform = process.platform): BrowserScript => {
    let folder: string | undefined;

    return {
        dispose: () => {
            if (folder === undefined) {
                return;
            }

            rmSync(folder, { force: true, recursive: true });
            folder = undefined;
        },
        path: () => {
            if (platform === "win32" || SPLIT_AT.test(root)) {
                return undefined;
            }

            try {
                if (folder === undefined || !isOurs(path.join(folder, "browser.js"))) {
                    mkdirSync(root, { mode: 0o700, recursive: true });
                    clearLeftOver(root);
                    folder = mkdtempSync(path.join(root, FOLDER));
                    writeFileSync(path.join(folder, "browser.js"), SCRIPT);
                    chmodSync(path.join(folder, "browser.js"), 0o500);
                }

                return path.join(folder, "browser.js");
            } catch {
                // Without it a program opens the system browser, as in any terminal.
                return undefined;
            }
        },
    };
};
