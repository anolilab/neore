// @vitest-environment jsdom

/** What the first page of a small window keeps of the agents (`.at-home .setup` in `device.css` leaves out the rest), drawn by the real code on the real page. */
import { readFileSync } from "node:fs";
import path from "node:path";

import { beforeAll, describe, expect, it, vi } from "vitest";

const html = readFileSync(path.join(import.meta.dirname, "device.html"), "utf8");

const AGENT = { args: ["agent.mjs"], command: "node", envNames: [], firstParty: false, install: null, key: "claude", label: "Claude Code", program: null };
const SESSION = { agentKey: "claude", agentLabel: "Claude Code", folder: "/work/shop", id: "s1", queued: 0, status: "busy" };

const answers: Record<string, unknown> = {
    acpPermissions: [],
    acpQuestions: [],
    acpReports: {},
    acpSessions: [SESSION],
    acpSignInAttempts: [{ agentKey: "claude", link: { host: "claude.example", url: "https://claude.example/login" }, state: "waiting" }],
    acpView: { agents: [AGENT], consents: [{ agentKey: "claude", folderId: "f1", folderLabel: "shop", folderPath: "/work/shop" }], envNames: [] },
    acpWorktreeCleanup: { dev: false, kept: [], unlinked: [] },
    checkpointsInterrupted: {},
    checkpointsTooLarge: {},
    hostFilesLast: {},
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

    it("says which agent runs, where, and how it stands", () => {
        const [row] = document.querySelectorAll<HTMLElement>("#acp-sessions li");

        expect(row?.dataset.status).toBe("busy");
        expect(row?.querySelector("strong")?.textContent).toBe("Claude Code");
        expect(row?.querySelector("small")?.textContent).toBe("Working… · /work/shop");
        expect(document.querySelector("#nav-agents-note")?.textContent).toBe("1 running");
    });
});
