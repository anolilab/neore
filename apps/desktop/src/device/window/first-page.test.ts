// @vitest-environment jsdom

/** What the first page of a small window keeps of the agents (`.at-home .setup` in `device.css` leaves out the rest), drawn by the real code on the real page. */
import { readFileSync } from "node:fs";
import path from "node:path";

import { beforeAll, describe, expect, it, vi } from "vitest";

const html = readFileSync(path.join(import.meta.dirname, "device.html"), "utf8");

const AGENT = { args: ["agent.mjs"], command: "node", envNames: [], firstParty: false, install: null, key: "claude", label: "Claude Code", program: null };
const SESSION = { agentKey: "claude", agentLabel: "Claude Code", folder: "/work/shop", id: "s1", queued: 0, status: "busy" };

/** As the core words them (`request_rules.rs#Unavailable::of`). */
const COMMANDS = "This agent runs commands outside Neore's sandbox, so each one waits for you.";
const PULL_REQUEST = "Neore cannot tell yet which run such a call belongs to, so each one waits for you.";

const answers: Record<string, unknown> = {
    acpPermissions: [],
    acpQuestions: [],
    acpReports: { claude: {} },
    acpSessions: [SESSION],
    acpSignInAttempts: [{ agentKey: "claude", link: { host: "claude.example", url: "https://claude.example/login" }, state: "waiting" }],
    acpView: { agents: [AGENT], consents: [{ agentKey: "claude", folderId: "f1", folderLabel: "shop", folderPath: "/work/shop", startsUnattended: "s1" }], envNames: [] },
    acpWorktreeCleanup: { dev: false, kept: [], unlinked: [] },
    checkpointsInterrupted: {},
    checkpointsTooLarge: {},
    hostFilesLast: {},
    unattendedRules: { changeFiles: null, readPullRequest: PULL_REQUEST, runCommands: COMMANDS },
};

const buttons = (list: string, isSetup: boolean): (string | null)[] =>
    [...document.querySelectorAll(`#${list} button`)].filter((button) => (button.closest(".setup") !== null) === isSetup).map((button) => button.textContent);

describe("the first page of a small window", () => {
    beforeAll(async () => {
        document.body.innerHTML = html.slice(html.indexOf("<body>") + "<body>".length, html.indexOf("</body>"));
        vi.stubGlobal("matchMedia", () => {
            return { addEventListener: vi.fn(), matches: false };
        });
        vi.stubGlobal(
            "neoreDevice",
            new Proxy({}, { get: (_target, name) => (String(name).startsWith("on") ? vi.fn() : async () => answers[String(name)]) }),
        );

        const { initAcp } = await import("./acp-page");

        await initAcp();
        await vi.waitFor(() => expect(document.querySelectorAll("#acp-sessions button")).toHaveLength(1));
    });

    it("opens what runs, starts an agent and finishes a sign-in; setting an agent up is a page further", () => {
        expect(buttons("acp-sessions", false)).toEqual(["Open"]);
        expect(buttons("acp-agents", false)).toEqual(expect.arrayContaining(["Start", "Open in browser", "Copy link"]));
        expect(buttons("acp-agents", true)).toEqual(["Check version", "Check sign-in", "Approve a folder…", "Remove", "Stop approving"]);
    });

    it("keeps the switch for runs without the person, its rules and what waits off the first page, one after the other below the folder", () => {
        const rows = [...document.querySelectorAll<HTMLElement>("#acp-agents li")].map(({ textContent }) => textContent.trim());
        const boxes = [...document.querySelectorAll<HTMLInputElement>("#acp-agents input")];

        expect(boxes.map((box) => box.closest("label")?.textContent.trim())).toEqual([
            "May be started without me",
            "Change files without asking",
            "Also by webhooks, with text others wrote",
        ]);
        expect(boxes.every((box) => box.closest(".setup") !== null)).toBe(true);
        expect(rows.slice(-3)).toEqual([
            "Change files without askingSwitch on Worktrees for this folder first: a rule answers only in a worktree of its own.",
            "Always waits for you: running commands, reading the linked pull request.",
            "Also by webhooks, with text others wroteNo rule answers in such a run.",
        ]);
        expect([...document.querySelectorAll("#acp-unattended-why li")].map(({ textContent }) => textContent)).toEqual([
            `Running commands (Claude Code): ${COMMANDS}`,
            `Reading the linked pull request (Claude Code): ${PULL_REQUEST}`,
        ]);
    });

    it("says which agent runs, where, and how it stands", () => {
        const [row] = document.querySelectorAll<HTMLElement>("#acp-sessions li");

        expect(row?.dataset.status).toBe("busy");
        expect(row?.querySelector("strong")?.textContent).toBe("Claude Code");
        expect(row?.querySelector("small")?.textContent).toBe("Working… · /work/shop");
        expect(document.querySelector("#nav-agents-note")?.textContent).toBe("1 running");
    });
});
