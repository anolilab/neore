import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { RunOptions } from "./testing/pty";
import { KEY, TerminalRun, Workbench } from "./testing/pty";

const CTRL_C = "\u{3}";
const CTRL_D = "\u{4}";
const CTRL_N = "\u{E}";
const CTRL_X = "\u{18}";
const CTRL_Y = "\u{19}";
const CTRL_Z = "\u{1A}";
const ESCAPE = "\u{1B}";
const DOWN = "\u{1B}[B";
const PAGE_UP = "\u{1B}[5~";
/** The margins only the program writes, and its own rows below the transcript. */
const OWN_ROW = /^(?:$|[>|:~*] |[>|:~*]$|-- |model )/u;

// eslint-disable-next-line no-control-regex, sonarjs/no-control-regex -- the sequence itself is looked for
const CLIPBOARD = /\u{1B}\]52;c;([^\u{7}]*)\u{7}/u;
// eslint-disable-next-line no-control-regex, sonarjs/no-control-regex -- what must not be there
const UNSEEN = /[\u{1B}\u{202E}\u{200B}]/u;
// eslint-disable-next-line no-control-regex -- any colour or weight, which is every style but the reset
const ANY_STYLE = /\u{1B}\[[1-9][\d;]*m/u;

const LINE_CLIENT_ROW = /^(?:$|\| |\|\+|> ?(?:padded)?$)/u;
const RUNNING = /runs (\d+)\./u;

// The program's signals, pseudo-terminals and shells here are POSIX ones.
describe.skipIf(process.platform === "win32")("neore code on a terminal", () => {
    let bench: Workbench;
    const runs: TerminalRun[] = [];

    const open = async (options: RunOptions = {}): Promise<TerminalRun> => {
        const run = new TerminalRun(bench, options);

        runs.push(run);

        if (options.shell === undefined && options.args === undefined) {
            await run.sees("Ready");
        }

        return run;
    };
    /** The terminal is as it was before, the program is gone and so is its agent. */
    const expectRestored = async (run: TerminalRun, code: number): Promise<void> => {
        expect(await run.ended()).toEqual({ code, signal: 0 });
        expect(run.isFullScreen).toBe(false);
        expect(run.modes).toEqual({ isPasteMarked: false, isWrapping: true });
        expect(bench.liveAgents()).toEqual([]);
    };

    beforeAll(async () => {
        bench = new Workbench();
        await bench.bundle();
    });

    afterEach(() => {
        for (const run of runs) {
            run.end();
        }

        runs.length = 0;

        rmSync(bench.config, { force: true, recursive: true });
    });

    afterAll(() => {
        bench.remove();
    });

    describe("a session", () => {
        it("shows a turn, keeps its messages, and gives the terminal back", async () => {
            const run = await open();

            expect(run.isFullScreen).toBe(true);
            run.type("rich\r");
            await run.sees("context 25%");

            for (const words of ["| - first bold item", ":   +let b = 2;", ": [done] Run: seq 20", "|   -old"]) {
                expect(run.screen).toContain(words);
            }

            // Up brings the message back; what is typed is in the message and not sent.
            run.type("\u{1B}[A");
            await run.until(() => run.rows.at(-2) === "> rich");
            run.type(CTRL_C);
            await run.until(() => run.rows.at(-2) === ">");
            run.type(CTRL_D);
            await expectRestored(run, 0);
            expect(run.screen).toContain("This session is saved.");

            const again = await open();

            again.type("\u{1B}[A");
            await again.until(() => again.rows.at(-2) === "> rich");
        });

        it("never writes a key to the screen or a file, and keeps its files private", async () => {
            const run = await open();

            run.type("leak\r");
            await run.sees("[secret removed]");
            run.type(`use ${KEY} please\r`);
            // The scripted agent does not answer this one.
            await run.sees("Working");
            run.type(CTRL_C + CTRL_C);
            await run.ended();

            const files = readdirSync(bench.config, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());

            expect(new Set(files.map((file) => file.name))).toEqual(new Set(["code-history.jsonl", "code-sessions.jsonl"]));

            for (const file of files) {
                const path = join(file.parentPath, file.name);

                expect(statSync(path).mode & 0o777).toBe(0o600);
                expect(readFileSync(path, "utf8")).not.toContain(KEY);
            }
        });

        it("cancels a turn and stays, and gives back the message that waited", async () => {
            const run = await open();

            run.type("slow\r");
            await run.sees("working hard");
            run.type("hello\r");
            await run.sees("queued hello");
            run.type(CTRL_C);
            await run.sees("* Cancelled.");
            await run.until(() => run.rows.at(-2) === "> hello");
            run.type("\r");
            await run.sees("| world");
            expect(run.screen).not.toContain("queued");
        });

        it("sends the message that waited when the turn ends", async () => {
            const run = await open();

            run.type("permission\r");
            await run.sees("Ctrl-Y  allow this once");
            run.type(CTRL_N);
            await run.sees("outcome=selected:reject");
            run.type("slow\r");
            await run.sees("working hard");
            // Taken back with Up, and queued again.
            run.type("glue\r");
            await run.sees("queued glue");
            run.type("\u{1B}[A");
            await run.until(() => run.rows.at(-2) === "> glue");
            expect(run.screen).not.toContain("queued");
        });

        it("opens a saved session of this folder, and forgets one the agent no longer has", async () => {
            const run = await open();

            run.type("hello\r");
            await run.sees("| world");
            run.type("/new\r");
            await run.sees("A new session");
            run.type("/sessions\r");
            await run.sees("| hello");
            run.type("\r");
            await run.sees("| world");
            run.type(CTRL_D);
            await run.ended();

            const again = await open();

            again.type("/sessions\r");
            await again.sees("| hello");
            again.type("\r");
            await again.sees("~ no saved session has that id");
            again.type("/sessions\r");
            await again.sees("No saved session of this folder.");
            expect(again.screen).toContain("Sessions of this folder");
        });

        it("changes the model, and lists and stops a background process", async () => {
            const run = await open();

            run.type("/model\r");
            await run.sees("Choose the model");
            expect(run.screen).toContain("> (in use) | Fake One");
            run.type(DOWN);
            run.type("\r");
            await run.sees("model Fake Two");
            run.type("/mode plan\r");
            await run.sees("mode Plan");
            run.type("/processes\r");
            await run.sees("(p1 running 65 s) | pnpm dev fake");
            expect(run.screen).not.toContain("not an id");
            run.type(CTRL_X);
            await run.sees("(p1 stopped 65 s)");
            run.type(ESCAPE);
            await run.until(() => !run.screen.includes("Background processes"));
        });

        it("copies the last answer through the terminal, and only the answer", async () => {
            const run = await open();

            run.type("attack\r");
            await run.sees("end of attack");
            run.type("/copy\r");
            await run.sees("Sent to your terminal's clipboard");

            const copied = Buffer.from(CLIPBOARD.exec(run.raw)?.[1] ?? "", "base64").toString("utf8");

            expect(copied).toContain("PERMISSION NEEDED");
            expect(copied).not.toMatch(UNSEEN);
        });

        it("keeps a paste that stalls one message: its line breaks send nothing", async () => {
            const run = await open();

            run.type("\u{1B}[200~first\r");
            await run.sees("The paste has not ended yet");
            run.type("second\rthird\r");
            await run.sees("  third");
            expect(run.screen).not.toContain("Working");
            run.type("\u{1B}[201~");
            await run.sees("Ready");
            // Not ended yet by the terminal, a paste is ended by the person: then Ctrl-C is a key again.
            run.type("\u{1B}[200~x");
            await run.sees("The paste has not ended yet");
            run.type(CTRL_C);
            await run.sees("Ready");
            run.type(CTRL_C);
            await run.until(() => run.rows.at(-2) === ">");
            expect(run.exit).toBeUndefined();
        });

        it("takes a paste as one message, and does not mistake a path for a command", async () => {
            const run = await open();

            run.type("\u{1B}[200~one\ntwo\n\u{1B}[201~");
            await run.until(() => run.rows.at(-3) === "  two");
            run.type(CTRL_C);
            run.type("/usr/bin is broken\r");
            await run.sees("Not a command");
            expect(run.rows.at(-2)).toBe("> /usr/bin is broken");
        });

        it("reads back and lays everything out anew at 40 columns", async () => {
            const run = await open();

            run.type("lines\r");
            await run.sees("| line 60");
            run.type(PAGE_UP);
            await run.sees("more below, Ctrl-End");
            run.resize(40, 12);
            await run.until(() => run.rows.length === 12 && (run.rows.at(-1) ?? "").startsWith("model Fake One"));
            run.type("\u{1B}[1;5F");
            await run.sees("| line 60");

            for (const row of run.rows) {
                expect(row).toMatch(OWN_ROW);
                expect(row.length).toBeLessThanOrEqual(40);
            }
        });

        it("uses no colour with NO_COLOR", async () => {
            const run = await open({ env: { NO_COLOR: "1" } });

            run.type("rich\r");
            await run.sees("context 25%");
            expect(run.raw).not.toMatch(ANY_STYLE);
        });
    });

    describe("a permission request", () => {
        it("cannot be forged: an answer that copies it stays behind its margin, and its keys do nothing", async () => {
            const run = await open();

            run.type("attack\r");
            await run.sees("end of attack");
            run.type(CTRL_Y);
            run.type("x");
            await run.until(() => run.rows.at(-2) === "> x");

            for (const row of run.rows) {
                expect(row).toMatch(OWN_ROW);
            }

            expect(run.screen).toContain("| PERMISSION NEEDED");
            expect(run.screen).toContain("| * You allowed it once.");
            expect(run.screen).not.toContain("words nobody wrote");
            expect(run.raw).not.toContain("owned");
            expect(run.isFullScreen).toBe(true);
        });

        it("ignores an allow that was typed before the request was on the screen, however slow the line", async () => {
            const run = await open();

            run.type("permission\r");
            run.holdAnswers();
            await run.sees("PERMISSION NEEDED");
            run.type(CTRL_Y);
            run.type(CTRL_Y);
            // The next key proves that the two before it were read; the request is still open.
            run.type("\u{C}");
            await run.sees("Waiting for your terminal");
            expect(run.screen).toContain("PERMISSION NEEDED");
            run.releaseAnswers();
            await run.sees("Ctrl-Y  allow this once");
            run.type(CTRL_Y);
            await run.sees("outcome=selected:allow");
            expect(run.screen).toContain("* You allowed it once.");
        });

        it("must be read to its end, page by page", async () => {
            const run = await open();

            run.type("permission-long\r");
            await run.sees("To allow, read on");
            expect(run.screen).not.toContain("rm -rf /");
            run.type(CTRL_Y);

            for (const last of ["33", "49", "65", "66"]) {
                run.type(" ");
                await run.sees(`-${last} of 66`);
            }

            await run.sees("Ctrl-Y  allow this once");
            expect(run.screen).toContain("|  61 rm -rf /");
            run.type(CTRL_Y);
            await run.sees("outcome=selected:allow");
        });

        it("shows what is hidden in it, survives a resize, and is declined with a key", async () => {
            const run = await open();

            run.type("permission-hidden\r");
            await run.sees("ls <U+202E>;fr- mr<U+200B><U+000D><U+001B>[2K");
            run.resize(40, 14);
            await run.until(() => run.rows.length === 14 && run.screen.includes("rows 1-7 of"));
            // Too small for anything: it says so and waits, also with characters that would not fit on a row of it.
            run.resize(12, 24);
            await run.sees("too small");
            run.resize(80, 24);
            await run.sees("Ctrl-Y  allow this once");
            run.type(CTRL_N);
            await run.sees("outcome=selected:reject");
            expect(run.screen).toContain("* You declined it.");
        });

        it("shows a command that hides behind letters which join it", async () => {
            const run = await open();

            run.type("permission-joined\r");
            await run.sees("; echo HID");
            expect(run.screen).toContain("Careful: 25 hidden or unusual characters");
        });

        it("is laid out for the window that is there, not for the size the system says", async () => {
            const run = await open({ columns: 100, real: { columns: 70, rows: 25 }, rows: 30 });
            const theirs = (): string => {
                const rows = run.rows.filter((row) => row.startsWith("|"));

                return rows.map((row) => row.slice(6)).join("");
            };

            run.type("permission-joined\r");
            await run.sees("Ctrl-Y  allow this once");
            expect(theirs()).toContain(`echo ok ${"<U+0D4E>".repeat(25)}; echo HIDDEN-SECOND-COMMAND`);
            run.type(CTRL_N);
            await run.sees("outcome=selected:reject");
            // Smaller still, and nobody was told: the terminal's own answer says so.
            run.shrinkUntold(50, 24);
            run.type("permission-joined\r");
            await run.until(() => run.screen.includes("Ctrl-Y  allow this once") && run.rows[2] === "-".repeat(50));
            expect(theirs()).toContain(`echo ok ${"<U+0D4E>".repeat(25)}; echo HIDDEN-SECOND-COMMAND`);
        });

        it("does not take an allow that comes right after pasted text, in a read of its own", async () => {
            const run = await open();

            run.type("permission\r");
            await run.sees("Ctrl-Y  allow this once");
            run.type("pasted");
            // The view says so once it has read the text: only then does the key follow.
            await run.sees("A moment, then you can answer");
            run.type(CTRL_Y);
            await run.sees("Ctrl-Y  allow this once");
            expect(run.screen).toContain("PERMISSION NEEDED");
            run.type(CTRL_Y);
            await run.sees("outcome=selected:allow");
        });

        it("is declined without asking when it is too long to be shown whole", async () => {
            const run = await open();

            run.type("huge\r");
            await run.sees("outcome=selected:reject");
            expect(run.screen).toContain("* Declined without asking: the request is 21");
            expect(run.raw).not.toContain("PERMISSION NEEDED");
        });

        it("closes with the turn: a cancel, an end with two of them open, and an agent that dies", async () => {
            const run = await open();

            run.type("permission\r");
            await run.sees("Ctrl-Y  allow this once");
            run.type(CTRL_C);
            await run.sees("* Cancelled.");
            run.type("permission-twice\r");
            // Both are withdrawn: the ordinary screen is back, not the second one.
            await run.sees("| asked twice");
            await run.sees("-- Ready");
            run.type("permission-exits\r");
            await run.sees("The agent has stopped");
            expect(run.screen).not.toContain("PERMISSION");
            expect(run.screen).toContain("* The agent stopped (exit code 3).");
            run.type(CTRL_D);
            await expectRestored(run, 1);
        });
    });

    describe("leaving", () => {
        it("takes two Ctrl-C when nothing runs", async () => {
            const run = await open();

            run.type(CTRL_C);
            await run.sees("Press Ctrl-C again to leave");
            expect(run.isFullScreen).toBe(true);
            run.type(CTRL_C);
            await expectRestored(run, 0);
        });

        it("stops the agent in the middle of a turn with the second Ctrl-C, by force when it will not go", async () => {
            const run = await open();

            run.type("stubborn\r");
            await run.sees("stuck");
            run.type(CTRL_C);
            await run.sees("Cancelling");
            run.type(CTRL_C);
            await run.sees("Stopping the agent");
            // The terminal is an ordinary one again: this Ctrl-C is a signal.
            run.type(CTRL_C);
            await expectRestored(run, 130);
            expect(run.screen).toContain("Ctrl-C ends it at once.");
        });

        it.each([
            ["SIGTERM", 143],
            ["SIGHUP", 129],
            ["SIGQUIT", 128 + constants.signals.SIGQUIT],
            ["SIGUSR2", 128 + constants.signals.SIGUSR2],
        ] as const)("gives the terminal back on %s in the middle of a turn", async (signal, code) => {
            const run = await open();

            run.type("slow\r");
            await run.sees("working hard");
            process.kill(run.pid, signal);
            await expectRestored(run, code);
        });

        it.each(["SIGTERM", "SIGHUP"] as const)("ends an agent that will not go when %s comes a second time", async (signal) => {
            const run = await open();

            run.type("stubborn\r");
            await run.sees("stuck");
            process.kill(run.pid, signal);
            // The terminal is an ordinary one while the agent is waited for, and the signal is still heard.
            await run.until(() => !run.isFullScreen);
            process.kill(run.pid, signal);
            await expectRestored(run, signal === "SIGTERM" ? 143 : 129);
        });

        it("still has the agent end its command when it fails", async () => {
            const run = await open({ env: { NODE_OPTIONS: `--import=${bench.faulty}` } });

            run.type("command\r");
            await run.sees("| runs ");

            const command = Number(RUNNING.exec(run.screen)?.[1]);

            process.kill(run.pid, "SIGXCPU");
            await expectRestored(run, 1);
            expect(run.screen).toContain("Error: planted");
            expect(() => process.kill(command, 0)).toThrow("ESRCH");
        });

        it("ends an agent that will not go by force when it fails", async () => {
            const run = await open({ env: { NODE_OPTIONS: `--import=${bench.faulty}` } });

            run.type("stubborn\r");
            await run.sees("stuck");
            process.kill(run.pid, "SIGXCPU");
            await run.sees("Error: planted");
            // A second failure changes nothing: the agent still has its time. A signal does not wait for it.
            process.kill(run.pid, "SIGXCPU");
            await run.sees("Stopping the agent");
            process.kill(run.pid, "SIGTERM");
            await expectRestored(run, 1);
            expect(run.screen.split("Error: planted")).toHaveLength(2);
        });

        it("ends with its agent when the terminal goes away", async () => {
            const run = await open();

            run.type("slow\r");
            await run.sees("working hard");
            run.hangUp();
            await run.ended();
            expect(bench.liveAgents()).toEqual([]);
        });

        it("gives the terminal back before an error nobody caught is printed", async () => {
            const run = await open({ env: { NODE_OPTIONS: `--import=${bench.faulty}` } });

            process.kill(run.pid, "SIGXCPU");
            expect(await run.ended()).toEqual({ code: 1, signal: 0 });
            expect(run.isFullScreen).toBe(false);
            expect(run.modes).toEqual({ isPasteMarked: false, isWrapping: true });
            expect(run.screen).toContain("Error: planted");
        });

        it("says on the ordinary screen why the agent did not start", async () => {
            const run = await open({ agent: "/usr/bin/false", args: [] });

            await expectRestored(run, 1);
            expect(run.screen).toContain("error: The agent stopped (exit code 1).");
        });

        it("is suspended with Ctrl-Z and comes back with fg, with nothing lost", async () => {
            const run = await open({ shell: 'set -m; eval "$NEORE"; echo "left with $?"; read -r; fg; echo "ended with $?"' });

            await run.sees("Ready");
            run.type("hello\r");
            await run.sees("| world");
            run.type("half a mess");
            await run.until(() => run.rows.at(-2) === "> half a mess");
            run.type(CTRL_Z);
            // 128 and the number of the stop signal, which is not the same everywhere.
            await run.sees("left with 14");
            expect(run.isFullScreen).toBe(false);
            expect(run.modes.isWrapping).toBe(true);
            run.type("\r");
            await run.until(() => run.isFullScreen && run.rows.at(-2) === "> half a mess");
            expect(run.screen).toContain("| world");
            run.type("age");
            await run.until(() => run.rows.at(-2) === "> half a message");
            run.type(CTRL_C + CTRL_D);
            await run.sees("ended with 0");
            expect(run.isFullScreen).toBe(false);
        });
    });

    describe("the line client", () => {
        it.each([
            ["--plain", { args: ["--plain"] }],
            ["a dumb terminal", { args: [], env: { TERM: "dumb" } }],
        ])("is used with %s", async (_name, options) => {
            const run = await open(options);

            await run.sees(">");
            run.type("hello\r");
            await run.sees("| world");
            expect(run.raw).not.toContain("\u{1B}[?1049h");
            run.type(CTRL_D);
            expect(await run.ended()).toEqual({ code: 0, signal: 0 });
        });

        it("begins every row of the agent's with its gutter, also where the terminal would wrap it", async () => {
            const run = await open({ args: ["--plain"], columns: 50 });

            await run.sees(">");
            run.type("padded\r");
            await run.sees("Allow once? [y/N]");
            await run.until(() => run.rows.includes(">"));

            for (const row of run.rows) {
                expect(row).toMatch(LINE_CLIENT_ROW);
            }

            run.type("long\r");
            await run.sees("rm -rf src");
            await run.sees("Allow once? [y/N]");
            expect(
                run.rows
                    .filter((row) => row !== "")
                    .slice(0, -1)
                    .every((row) => row.startsWith("|")),
            ).toBe(true);
        });

        it("is used for a prompt argument", async () => {
            const run = await open({ args: ["hello"] });

            expect(await run.ended()).toEqual({ code: 0, signal: 0 });
            expect(run.raw).not.toContain("\u{1B}[?1049h");
            expect(run.screen).toContain("| world");
        });
    });
});
