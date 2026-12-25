import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * Neore never reads, stores or relays a coding agent's login: the agent keeps it in its own store, and a
 * cloud run uses the person's own API key. Anthropic's terms bar a third party from collecting, storing or
 * intermediating Claude account credentials; Google's bar using Antigravity OAuth tokens outside its runtime
 * (provider-sign-in.md, decisions 1 and 5). This pins the names of those credential stores and endpoints out of
 * every non-test source file, so a change that reaches for one fails here and not in a review.
 */

const REPO_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const SCANNED_ROOTS = [
    "apps/desktop/src",
    "apps/mobile/src",
    "apps/web/src",
    "backend/lunora",
    "packages/ai/src",
    "packages/client-runtime/src",
    "packages/device-core/src",
    "packages/device-core-node/src",
    "services",
];
const SKIPPED_DIRECTORIES = new Set([".git", "_generated", "dist", "locales", "node_modules", "target"]);
const SCANNED_FILE = /\.(?:mjs|rs|tsx?)$/u;
const TEST_FILE = /\.test\.|\.spec\.|\/tests?\/|\/testing\/|\/fixtures\//u;

const FORBIDDEN: ReadonlyArray<[RegExp, string]> = [
    [/\.credentials\.json/u, "Claude Code's credential file"],
    [/Claude Code-credentials/u, "Claude Code's keychain item"],
    [/CLAUDE_CODE_OAUTH_TOKEN/u, "a Claude subscription token variable"],
    [/\.codex[/\\]auth\.json/u, "Codex's cached login file"],
    [/chatgpt\.com\/backend-api/u, "the ChatGPT plan's private API"],
    [/cloudcode-pa\./u, "Google's Antigravity / Gemini CLI backend"],
    [/\/cai\/oauth\//u, "Claude's own sign-in endpoint"],
];

const sourceFiles = (directory: string): string[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = join(directory, entry.name);

        if (entry.isDirectory()) {
            return SKIPPED_DIRECTORIES.has(entry.name) ? [] : sourceFiles(path);
        }

        return SCANNED_FILE.test(entry.name) && !TEST_FILE.test(path) ? [path] : [];
    });

describe("agent logins", () => {
    it("are never read, stored or relayed by a non-test source file", () => {
        const found: string[] = [];
        const files = SCANNED_ROOTS.flatMap((root) => sourceFiles(join(REPO_ROOT, root)));

        for (const file of files) {
            const text = readFileSync(file, "utf8");

            for (const [pattern, what] of FORBIDDEN) {
                if (pattern.test(text)) {
                    found.push(`${relative(REPO_ROOT, file)}: ${what}`);
                }
            }
        }

        expect(found).toEqual([]);
    });
});

/**
 * The sign-in link is the agent's word, and a login is finished by the person in their own browser or terminal
 * (provider-sign-in.md, decision 5). These pin the shape of that flow in source, so a change that makes Neore read a login
 * code, write to a login, or carry the link somewhere else fails here.
 */
const desktopFile = (name: string): string => readFileSync(join(REPO_ROOT, "apps/desktop/src", name), "utf8");
const SIGN_IN_FILES = ["acp/sign-in.ts", "acp/sign-in-attempt.ts", "acp/sign-in-link.ts", "acp/remote-auth.ts", "acp/remote-sign-in.ts"];
/** Writing to an agent's input, to a file, or to a log. */
const WRITES = [/\.stdin\b/u, /\bwriteFile(?:Sync)?\b/u, /\bappendFile(?:Sync)?\b/u, /\bcreateWriteStream\b/u, /\bconsole\./u, /\blog\(/u, /\.write\(/u];
const ELICITATION = /elicitation/iu;
const GIVES_A_HANDLER = /\brequest: /u;
const OPENS_AN_AGENT = /withAgent\(/u;
const OPEN_LINK_CALL = /openLink\(/gu;
const OPENS_AN_ADDRESS = /\bopenLink\b|\bopenExternal\b|\bshell\.open/u;
const OPEN_SIGNATURE = /acpSignInOpen: \(agentKey: string\) =>/u;
const START_SIGNATURE = /acpSignInStart: \(agentKey: string, methodId: string\) =>/u;
/** Reading what a terminal prints, or typing into one. */
const TERMINAL_IO = [/\bonData\b/u, /TERMINAL_(?:CHANNEL|EVENT)/u, /\bstartSession\b/u, /terminal\/session/u, /\bwriteInput\b/u];
const LOGIN_TERMINAL = /export interface LoginTerminal \{([^}]*)\}/u;
const MEMBER = /^[ \t]*(\w+):/gmu;
const ON_DATA = /\bonData:/gu;
const AUTH_TERMINAL = /\bauthTerminal\b/u;
const OPEN_LOGIN = /\bopenLogin\b/u;

const allSources = (): string[] => SCANNED_ROOTS.flatMap((root) => sourceFiles(join(REPO_ROOT, root)));

describe("the agent sign-in flow", () => {
    it("never writes to an agent's input, to a file, or to a log, in the files that hold the link", () => {
        const found = SIGN_IN_FILES.flatMap((name) => WRITES.filter((pattern) => pattern.test(desktopFile(name))).map((pattern) => `${name}: ${String(pattern)}`));

        expect(found).toStrictEqual([]);
    });

    it("is the only code that handles a link elicitation; a form question is the session's and `question.ts`, which open and write nothing", () => {
        const found = allSources()
            .filter((file) => ELICITATION.test(readFileSync(file, "utf8")))
            .map((file) => relative(REPO_ROOT, file));

        expect(found).toStrictEqual([
            "apps/desktop/src/acp/manager.ts",
            "apps/desktop/src/acp/protocol.ts",
            "apps/desktop/src/acp/question.ts",
            "apps/desktop/src/acp/session.ts",
            "apps/desktop/src/acp/sign-in.ts",
        ]);

        // A form's answer goes to the core and the agent; neither file opens an address, and the mapping writes to no file, log or agent input.
        for (const name of ["acp/question.ts", "acp/session.ts"]) {
            expect(desktopFile(name)).not.toMatch(OPENS_AN_ADDRESS);
        }

        expect(WRITES.filter((pattern) => pattern.test(desktopFile("acp/question.ts")))).toStrictEqual([]);
    });

    it("gives a request handler to a connection that opens an agent only from the sign-in code", () => {
        // `withAgent` hands a request handler only to a caller that names one; sessions and the importer name none.
        const callers = allSources()
            .filter((file) => !file.endsWith("acp/manager.ts"))
            .filter((file) => GIVES_A_HANDLER.test(readFileSync(file, "utf8")) && OPENS_AN_AGENT.test(readFileSync(file, "utf8")))
            .map((file) => relative(REPO_ROOT, file));

        expect(callers).toStrictEqual(["apps/desktop/src/acp/sign-in.ts"]);
    });

    it("opens a link only from the person's click, and only the one it holds", () => {
        const text = desktopFile("acp/sign-in.ts");
        const call = text.indexOf("openLink(");

        // One call, inside `open`, which the window's Open button reaches by naming an agent.
        expect(text.match(OPEN_LINK_CALL)).toHaveLength(1);
        expect(call).toBeGreaterThan(text.indexOf("public open("));
        expect(call).toBeLessThan(text.indexOf("public async signOut("));

        // The window can name an agent and a method id, never an address.
        expect(desktopFile("device/window/api.ts")).toMatch(OPEN_SIGNATURE);
        expect(desktopFile("device/window/api.ts")).toMatch(START_SIGNATURE);
    });
});

/**
 * An agent's own login command runs in the app's terminal window, which is the person's: Neore learns when it ended and can close it,
 * and nothing else. Its output never reaches Neore's code and nothing is written to its input, so a login code the person pastes goes
 * from their keyboard to the agent's own prompt.
 */
describe("the agent's login command in a terminal", () => {
    it("gives the sign-in code no way to read the terminal's output or write to its input", () => {
        const found = SIGN_IN_FILES.flatMap((name) => TERMINAL_IO.filter((pattern) => pattern.test(desktopFile(name))).map((pattern) => `${name}: ${String(pattern)}`));

        expect(found).toStrictEqual([]);

        // The handle the terminal gives back has two members: when it ended, and a way to end it.
        const handle = LOGIN_TERMINAL.exec(desktopFile("terminal/index.ts"))?.[1] ?? "";

        expect(Array.from(handle.matchAll(MEMBER), (member) => String(member[1])).toSorted((left, right) => left.localeCompare(right))).toStrictEqual(["close", "ended"]);
    });

    it("sends what the terminal prints to its own window and nowhere else", () => {
        expect(desktopFile("terminal/index.ts").match(ON_DATA)).toHaveLength(1);
    });

    it("offers `auth.terminal` and opens a login terminal only from the sign-in code", () => {
        const named = (pattern: RegExp): string[] =>
            allSources()
                .filter((file) => pattern.test(readFileSync(file, "utf8")))
                .map((file) => relative(REPO_ROOT, file));

        expect(named(AUTH_TERMINAL)).toStrictEqual(["apps/desktop/src/acp/manager.ts", "apps/desktop/src/acp/protocol.ts", "apps/desktop/src/acp/sign-in.ts"]);
        expect(named(OPEN_LOGIN)).toStrictEqual(["apps/desktop/src/device/index.ts", "apps/desktop/src/terminal/index.ts"]);
    });
});

const AUTH_CALL_NAME = /acp_auth/u;
const AUTH_CASE = /case "authStart":[\s\S]*?case "cancel":/u;
const REMOTE_START = /\.start\([^)]*\{ remote: true \}/u;
const REMOTE_GATE = /attempt\.remote && \(method\.kind !== "agent" \|\| !isRemoteMethod\(.*\n\s*throw attempt\.refuseRemote\(\)/u;

/**
 * Another device's sign-in calls carry a state, a link the person opens on that device and the agent's capped words beside it, and fixed
 * reason words (`acp/remote-auth.ts`, `device-core/src/acp_auth.rs`). Nothing here reads a login, opens a link on this computer, or keeps the
 * link on disk: the answer is held in memory until the core signs it.
 */
describe("the sign-in calls of another device", () => {
    it("opens nothing, reads no terminal and writes nothing in the code that answers them", () => {
        const text = desktopFile("acp/remote-auth.ts");

        expect(text).not.toMatch(OPENS_AN_ADDRESS);
        expect(TERMINAL_IO.filter((pattern) => pattern.test(text))).toStrictEqual([]);
        expect(desktopFile("acp/remote-sign-in.ts")).not.toMatch(OPENS_AN_ADDRESS);
    });

    it("never keeps the answer in the command log: it is signed from memory, never written as a receipt's detail", () => {
        const commands = desktopFile("acp/commands.ts");

        expect(commands).not.toMatch(AUTH_CALL_NAME);
        // The whole case, up to the next one: an answer that asked the log to keep it would write the sign-in link to disk.
        expect(AUTH_CASE.exec(desktopFile("device/index.ts"))?.[0]).not.toContain("keep");
    });

    it("starts a sign-in for another device only through the remote flag, which the table of methods judges", () => {
        const remoteStarts = allSources()
            .filter((file) => REMOTE_START.test(readFileSync(file, "utf8")) && !file.endsWith(".test.ts"))
            .map((file) => relative(REPO_ROOT, file));

        expect(remoteStarts).toStrictEqual(["apps/desktop/src/acp/remote-auth.ts"]);
        expect(desktopFile("acp/sign-in.ts")).toMatch(REMOTE_GATE);
    });
});
